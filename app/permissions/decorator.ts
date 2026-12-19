/**
 * `@Can('vm:edit')` — the single authorization chokepoint, replacing
 * `@Authorized(...)` + `assertCanAccessResource` + `assertCanManageVM`.
 *
 * Runs as a TypeGraphQL method middleware BEFORE the resolver:
 *  - ensures the request is authenticated,
 *  - verifies the user holds the permission,
 *  - for scoped permissions with an instance id, loads the instance and checks
 *    the granted scope (OWN/DEPARTMENT/ANY) covers it.
 *
 * Global verbs (create/settings) and scoped LIST queries pass with possession
 * only; list resolvers then narrow rows with `ctx.scopedWhere(...)`.
 *
 *   @Can('vm:create')                                   // global
 *   @Can('vm:edit', { id: (a) => a.id })                // instance, default 'vm' loader
 *   @Can('snapshot:create', { id: (a) => a.machineId, scopeVia: 'vm' })
 *   @Can('vm:view')                                     // list → use ctx.scopedWhere in body
 */
import { UseMiddleware, MiddlewareFn } from 'type-graphql'
import { InfinibayContext, requireUser } from '@utils/context'
import { AuthenticationError, ForbiddenError } from '@utils/errors'
import { formatActorName, getAuditService } from '@main/audit'
import { attachPermissionHelpers } from './helpers'
import { LOADERS } from './scope'
import { resourceOf, isScopedPermission, Scope } from './registry'

const DENIED_ERROR_CODES = new Set(['FORBIDDEN', 'UNAUTHENTICATED', 'UNAUTHORIZED'])

function isDeniedError (err: unknown): boolean {
  if (err instanceof ForbiddenError || err instanceof AuthenticationError) return true
  if (err && typeof err === 'object' && 'extensions' in err) {
    const code = (err as { extensions?: { code?: unknown } }).extensions?.code
    return typeof code === 'string' && DENIED_ERROR_CODES.has(code)
  }
  return false
}

export interface CanOptions {
  /** Extract the instance id from resolver args (omit for global/create/list ops). */
  id?: (args: Record<string, any>) => string | null | undefined
  /** Loader name to resolve the instance (defaults to the permission's resource). */
  scopeVia?: string
  /**
   * Scope floor for the possession-only path (no instance). Use `minScope: 'ANY'`
   * on fleet-wide ops gated by a scoped verb so an `@OWN`/`@DEPARTMENT` grant is
   * not enough — only a holder of the verb at the required scope may run them.
   */
  minScope?: Scope
}

export function Can (permission: string, opts: CanOptions = {}) {
  const middleware: MiddlewareFn<InfinibayContext> = async ({ context, args, info }, next) => {
    try {
      const user = requireUser(context)
      attachPermissionHelpers(context)
      const grants = await context.permissionGrants!()
      const svc = context.permissions!

      let checked = false
      if (isScopedPermission(permission) && opts.id) {
        const id = opts.id(args as Record<string, any>)
        if (id) {
          const loaderName = opts.scopeVia ?? resourceOf(permission) ?? ''
          const loader = LOADERS[loaderName]
          const instance = loader ? await loader(context.prisma, id) : null
          if (!instance && opts.minScope !== 'ANY') {
            throw new ForbiddenError(`Not authorized: requires ${permission}`)
          }
          await svc.assert(user.id, permission, instance, grants, opts.minScope)
          checked = true
        }
      }

      if (!checked) {
        // Global verb, create, list query, or fleet-wide op: possession (+ optional scope floor).
        await svc.assert(user.id, permission, null, grants, opts.minScope)
      }
    } catch (err) {
      if (isDeniedError(err)) {
        const isMutation = info?.operation?.operation === 'mutation'
        const isSensitiveAudit = permission === 'audit:view' || permission === 'audit:export'
        if (isMutation || isSensitiveAudit) {
          context.auditRecorded = true
          const user = context.user
          const rawUa = context.req?.headers?.['user-agent']
          const userAgent = Array.isArray(rawUa) ? rawUa[0] : (rawUa ?? null)
          let targetId: string | null = null
          try {
            targetId = opts.id ? (opts.id(args as Record<string, unknown>) ?? null) : null
          } catch {
            targetId = null
          }
          await getAuditService().record({
            action: 'auth.access_denied',
            category: 'auth',
            status: 'DENIED',
            summary: `Access denied for ${permission}`,
            actorType: user ? 'USER' : 'SYSTEM',
            actorId: user?.id ?? null,
            actorEmail: user?.email ?? null,
            actorName: user ? formatActorName(user) : null,
            actorRole: user?.role ?? null,
            ipAddress: context.req?.ip ?? null,
            userAgent,
            requestId: context.requestId ?? null,
            resourceType: resourceOf(permission),
            resourceId: targetId,
            error: err,
            metadata: {
              requiredPermission: permission,
              targetId
            },
            mode: 'sync'
          }).catch(() => {})
        }
      }
      throw err
    }

    return next()
  }
  return UseMiddleware(middleware)
}
