import type { ApolloServerPlugin, BaseContext } from '@apollo/server'
import {
  Kind,
  type DocumentNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode
} from 'graphql'
import logger from '@main/logger'
import {
  auditService,
  type AuditHelperContextLike,
  type AuditService
} from './AuditService'
import { formatActorName, getAuditContext } from './context'
import { sanitizeAuditError, sanitizeAuditObject } from './sanitizer'
import type { AuditStatusValue } from './types'

export const AUDIT_IGNORED_MUTATIONS = new Set<string>()

const DENIED_ERROR_CODES = new Set<string>([
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'UNAUTHORIZED'
])

function buildFragmentMap (document?: DocumentNode): Map<string, FragmentDefinitionNode> {
  const map = new Map<string, FragmentDefinitionNode>()
  if (!document) return map
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      map.set(def.name.value, def)
    }
  }
  return map
}

interface RootFieldSelection {
  fieldName: string
  responseKey: string
}

function extractRootFieldNames (
  operation: OperationDefinitionNode,
  document?: DocumentNode
): RootFieldSelection[] {
  const fragments = buildFragmentMap(document)
  const visitedFragments = new Set<string>()
  const seenKeys = new Set<string>()
  const fields: RootFieldSelection[] = []

  const visit = (selectionSet: SelectionSetNode): void => {
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        const fieldName = selection.name.value
        const responseKey = selection.alias?.value ?? fieldName
        if (!fieldName.startsWith('__') && !seenKeys.has(responseKey)) {
          seenKeys.add(responseKey)
          fields.push({ fieldName, responseKey })
        }
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        visit(selection.selectionSet)
      } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
        const fragName = selection.name.value
        if (visitedFragments.has(fragName)) continue
        visitedFragments.add(fragName)
        const fragment = fragments.get(fragName)
        if (fragment) {
          visit(fragment.selectionSet)
        }
      }
    }
  }

  visit(operation.selectionSet)
  return fields
}

export function createAuditPlugin (
  service: AuditService = auditService
): ApolloServerPlugin<BaseContext> {
  return {
    async requestDidStart () {
      return {
        async willSendResponse (requestContext) {
          try {
            const { operation, request, response } = requestContext
            if (!operation || operation.operation !== 'mutation') {
              return
            }

            const ctx = requestContext.contextValue as unknown as AuditHelperContextLike | undefined
            const als = getAuditContext()
            if (ctx?.auditRecorded === true || als?.recorded === true) {
              return
            }

            const rootFields = extractRootFieldNames(operation, requestContext.document)
            const activeFields = rootFields.filter(({ fieldName }) => !AUDIT_IGNORED_MUTATIONS.has(fieldName))
            if (activeFields.length === 0) {
              return
            }

            let status: AuditStatusValue = 'SUCCESS'
            let errorMessage: string | undefined
            let hasErrors = false
            let singleData: Record<string, unknown> | null = null

            if (response.body.kind === 'single') {
              const errors = response.body.singleResult.errors
              if (errors && errors.length > 0) {
                hasErrors = true
                const isDenied = errors.some((err) => {
                  const code = err.extensions?.code
                  return typeof code === 'string' && DENIED_ERROR_CODES.has(code)
                })
                status = isDenied ? 'DENIED' : 'FAILURE'
                errorMessage = sanitizeAuditError(errors[0]?.message)
              } else if (
                response.body.singleResult.data &&
                typeof response.body.singleResult.data === 'object'
              ) {
                singleData = response.body.singleResult.data as Record<string, unknown>
              }
            }

            const sanitizedVariables = request.variables
              ? sanitizeAuditObject(request.variables as Record<string, unknown>)
              : undefined

            const user = ctx?.user
            const rawUa = ctx?.req?.headers?.['user-agent']
            const headerUa = Array.isArray(rawUa) ? rawUa[0] : rawUa

            for (const { fieldName, responseKey } of activeFields) {
              let fieldStatus: AuditStatusValue = status
              let fieldErrorMessage: string | undefined = errorMessage

              if (!hasErrors && singleData) {
                const fieldVal = singleData[responseKey]
                if (
                  fieldVal !== null &&
                  typeof fieldVal === 'object' &&
                  (fieldVal as Record<string, unknown>).success === false
                ) {
                  fieldStatus = 'FAILURE'
                  const rawMsg = (fieldVal as Record<string, unknown>).message
                  fieldErrorMessage = typeof rawMsg === 'string'
                    ? sanitizeAuditError(rawMsg)
                    : 'Operation returned success: false'
                }
              }

              const fieldMode = fieldStatus === 'DENIED' ? 'sync' : 'batch'
              const action = `graphql.${fieldName}`
              await service.record({
                action,
                category: 'graphql',
                status: fieldStatus,
                mode: fieldMode,
                summary: fieldStatus === 'SUCCESS'
                  ? `Executed mutation ${fieldName}`
                  : `Mutation ${fieldName} ${fieldStatus.toLowerCase()}`,
                actorType: user ? 'USER' : (als?.actorType ?? 'SYSTEM'),
                actorId: user?.id ?? als?.actorId ?? null,
                actorEmail: user?.email ?? als?.actorEmail ?? null,
                actorName: user ? formatActorName(user) : (als?.actorName ?? null),
                actorRole: user?.role ?? als?.actorRole ?? null,
                ipAddress: ctx?.req?.ip ?? als?.ipAddress ?? null,
                userAgent: headerUa ?? als?.userAgent ?? null,
                requestId: ctx?.requestId ?? als?.requestId ?? null,
                errorMessage: fieldErrorMessage ?? null,
                metadata: {
                  operationName: request.operationName ?? null,
                  variables: sanitizedVariables ?? null
                }
              })
            }
          } catch (err) {
            logger.error(
              `[audit] Apollo auditPlugin failed: ${sanitizeAuditError(err) ?? 'unknown error'}`,
              { module: 'audit' }
            )
          }
        }
      }
    }
  }
}
