import { Arg, Ctx, ID, Int, Query, Resolver, Root, Subscription } from 'type-graphql'
import type { AuditEvent, Prisma, PrismaClient } from '@prisma/client'
import {
  ALL_AUDIT_ACTIONS,
  AUDIT_ACTIONS,
  auditService,
  type AuditContextHelper,
  type AuditEventRecord
} from '@main/audit'
import {
  buildAuditWhere,
  resolveAuditScope,
  type AuditScopeResolution
} from '@main/audit/queryBuilder'
import { Can } from '@main/permissions'
import type { Scope } from '@main/permissions/registry'
import {
  InfinibayContext,
  requireUser,
  type AuthenticationMetadata,
  type SafeUser
} from '@utils/context'
import { AuthenticationError, ForbiddenError } from '@utils/errors'
import { clampTake } from '@utils/pagination'
import { pubsub, TOPICS } from '@utils/pubsub'
import {
  AuditChainVerificationType,
  AuditCursorInput,
  AuditEventConnection,
  AuditEventFilterInput,
  AuditEventType
} from '../types/AuditTypes'
import { verifyAuditChain } from '@main/audit/verifyAuditChain'

const DEFAULT_AUDIT_LIMIT = 50
const MAX_AUDIT_LIMIT = 200
const SUBSCRIPTION_SCOPE_TTL_MS = 30_000
const MAX_SUBSCRIPTION_SCOPE_CACHE_SIZE = 1000

interface SubscriptionScopeResult extends AuditScopeResolution {
  revoked: boolean
}

interface CachedSubscriptionScope {
  res: AuditScopeResolution
  deleted: boolean
  tokenInvalidatedAt: Date | null
  expiresAt: number
}

const subscriptionScopeCache = new Map<string, CachedSubscriptionScope>()

function toScopeResult (
  entry: CachedSubscriptionScope,
  authIssuedAt: Date | null
): SubscriptionScopeResult {
  if (entry.deleted) {
    return { scope: null, departmentIds: [], revoked: true }
  }
  if (
    entry.tokenInvalidatedAt &&
    authIssuedAt &&
    entry.tokenInvalidatedAt.getTime() > authIssuedAt.getTime()
  ) {
    return { scope: null, departmentIds: [], revoked: true }
  }
  return { ...entry.res, revoked: false }
}

function setCachedSubscriptionScope (
  userId: string,
  entry: CachedSubscriptionScope,
  now: number
): void {
  subscriptionScopeCache.set(userId, entry)
  if (subscriptionScopeCache.size > MAX_SUBSCRIPTION_SCOPE_CACHE_SIZE) {
    for (const [key, value] of subscriptionScopeCache) {
      if (value.expiresAt <= now) {
        subscriptionScopeCache.delete(key)
      }
    }
    if (subscriptionScopeCache.size > MAX_SUBSCRIPTION_SCOPE_CACHE_SIZE) {
      const oldestKey = subscriptionScopeCache.keys().next().value
      if (oldestKey !== undefined) {
        subscriptionScopeCache.delete(oldestKey)
      }
    }
  }
}

async function getCachedAuditScope (
  prisma: PrismaClient,
  userId: string,
  authIssuedAt: Date | null,
  bypassCache = false
): Promise<SubscriptionScopeResult> {
  const now = Date.now()
  if (!bypassCache) {
    const cached = subscriptionScopeCache.get(userId)
    if (cached && cached.expiresAt > now) {
      return toScopeResult(cached, authIssuedAt)
    }
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { deleted: true, tokenInvalidatedAt: true }
  })

  if (!dbUser || dbUser.deleted) {
    setCachedSubscriptionScope(userId, {
      res: { scope: null, departmentIds: [] },
      deleted: true,
      tokenInvalidatedAt: null,
      expiresAt: now + SUBSCRIPTION_SCOPE_TTL_MS
    }, now)
    return { scope: null, departmentIds: [], revoked: true }
  }

  const tokenInvalidatedAt = dbUser.tokenInvalidatedAt
  if (tokenInvalidatedAt && authIssuedAt && tokenInvalidatedAt.getTime() > authIssuedAt.getTime()) {
    subscriptionScopeCache.delete(userId)
    return { scope: null, departmentIds: [], revoked: true }
  }

  const res = await resolveAuditScope(prisma, userId, 'audit:view')
  const entry: CachedSubscriptionScope = {
    res,
    deleted: false,
    tokenInvalidatedAt,
    expiresAt: now + SUBSCRIPTION_SCOPE_TTL_MS
  }
  setCachedSubscriptionScope(userId, entry, now)
  return toScopeResult(entry, authIssuedAt)
}

function matchesAuditScope (
  payload: AuditEventRecord,
  userId: string,
  scope: Scope | null,
  departmentIds: string[]
): boolean {
  if (!scope) return false
  if (scope === 'DEPARTMENT') {
    return Boolean(payload.departmentId && departmentIds.includes(payload.departmentId))
  }
  if (scope === 'OWN') {
    return payload.actorId === userId
  }
  return true
}

function matchesAuditFilter (
  payload: AuditEventRecord,
  filter: AuditEventFilterInput
): boolean {
  if (filter.categories && filter.categories.length > 0 && !filter.categories.includes(payload.category)) {
    return false
  }
  if (filter.category && payload.category !== filter.category) {
    return false
  }
  if (filter.actions && filter.actions.length > 0 && !filter.actions.includes(payload.action)) {
    return false
  }
  if (filter.action && payload.action !== filter.action) {
    return false
  }
  if (filter.statuses && filter.statuses.length > 0 && !filter.statuses.includes(payload.status)) {
    return false
  }
  if (filter.status && payload.status !== filter.status) {
    return false
  }
  if (filter.severity && payload.severity !== filter.severity) {
    return false
  }
  if (filter.requestId && payload.requestId !== filter.requestId) {
    return false
  }
  if (filter.from || filter.to) {
    const ts = payload.timestamp instanceof Date ? payload.timestamp : new Date(payload.timestamp)
    if (filter.from && ts < filter.from) return false
    if (filter.to && ts > filter.to) return false
  }
  if (filter.departmentId && payload.departmentId !== filter.departmentId) {
    return false
  }
  if (filter.actorId && payload.actorId !== filter.actorId) {
    return false
  }
  const actorEmail = filter.actorEmail?.trim().toLowerCase()
  if (actorEmail && !(payload.actorEmail ?? '').toLowerCase().includes(actorEmail)) {
    return false
  }
  if (filter.resourceType && payload.resourceType !== filter.resourceType) {
    return false
  }
  if (filter.resourceId && payload.resourceId !== filter.resourceId) {
    return false
  }
  const search = filter.search?.trim().toLowerCase()
  if (search) {
    const matched = [payload.summary, payload.resourceName, payload.actorEmail, payload.action]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .some((v) => v.toLowerCase().includes(search))
    if (!matched) return false
  }
  return true
}

type AuditRowLike = AuditEvent | AuditEventRecord

interface SubscriptionContextLike {
  user?: SafeUser | null
  prisma?: PrismaClient
  audit?: AuditContextHelper
  auth?: AuthenticationMetadata
}

function toAuditEventType (row: AuditRowLike): AuditEventType {
  return {
    id: row.id,
    seq: row.seq !== null && row.seq !== undefined ? String(row.seq) : '0',
    timestamp: row.timestamp instanceof Date ? row.timestamp : new Date(row.timestamp),
    actorType: row.actorType,
    actorId: row.actorId ?? null,
    actorEmail: row.actorEmail ?? null,
    actorName: row.actorName ?? null,
    actorRole: row.actorRole ?? null,
    ipAddress: row.ipAddress ?? null,
    userAgent: row.userAgent ?? null,
    requestId: row.requestId ?? null,
    action: row.action,
    category: row.category,
    resourceType: row.resourceType ?? null,
    resourceId: row.resourceId ?? null,
    resourceName: row.resourceName ?? null,
    departmentId: row.departmentId ?? null,
    departmentName: row.departmentName ?? null,
    status: row.status,
    severity: row.severity,
    summary: row.summary,
    errorMessage: row.errorMessage ?? null,
    changes: (row.changes as Record<string, unknown> | null) ?? null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    prevHash: row.prevHash ?? null,
    eventHash: row.eventHash ?? null
  }
}

@Resolver()
export class AuditResolver {
  @Query(() => AuditEventConnection, {
    description: 'Cursor-paginated audit events with server-side filters and RBAC scoping.'
  })
  @Can('audit:view')
  async auditEvents (
    @Ctx() ctx: InfinibayContext,
    @Arg('filter', () => AuditEventFilterInput, { nullable: true }) filter?: AuditEventFilterInput | null,
    @Arg('cursor', () => AuditCursorInput, { nullable: true }) cursor?: AuditCursorInput | null,
    @Arg('limit', () => Int, { nullable: true, defaultValue: DEFAULT_AUDIT_LIMIT }) limit: number = DEFAULT_AUDIT_LIMIT
  ): Promise<AuditEventConnection> {
    const user = requireUser(ctx)
    const take = Math.min(clampTake(limit) ?? DEFAULT_AUDIT_LIMIT, MAX_AUDIT_LIMIT)
    const grants = ctx.permissionGrants ? await ctx.permissionGrants() : undefined
    const { where, empty } = await buildAuditWhere(ctx.prisma, user.id, filter, 'audit:view', grants)

    if (empty) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        totalCount: 0
      }
    }

    let pageWhere: Prisma.AuditEventWhereInput = where
    if (cursor) {
      const cursorWhere: Prisma.AuditEventWhereInput = {
        OR: [
          { timestamp: { lt: cursor.timestamp } },
          { timestamp: cursor.timestamp, id: { lt: cursor.id } }
        ]
      }
      pageWhere = Object.keys(where).length > 0 ? { AND: [where, cursorWhere] } : cursorWhere
    }

    const [rows, totalCount] = await Promise.all([
      ctx.prisma.auditEvent.findMany({
        where: pageWhere,
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
        take: take + 1
      }),
      cursor ? Promise.resolve(null) : ctx.prisma.auditEvent.count({ where })
    ])

    const hasMore = rows.length > take
    const pageRows = hasMore ? rows.slice(0, take) : rows
    const lastRow = pageRows[pageRows.length - 1]

    return {
      items: pageRows.map(toAuditEventType),
      nextCursor: hasMore && lastRow ? { timestamp: lastRow.timestamp, id: lastRow.id } : null,
      hasMore,
      totalCount
    }
  }

  @Query(() => AuditEventType, {
    nullable: true,
    description: 'Full details of a single audit event (enforces RBAC scope).'
  })
  @Can('audit:view')
  async auditEvent (
    @Ctx() ctx: InfinibayContext,
    @Arg('id', () => ID) id: string
  ): Promise<AuditEventType | null> {
    const user = requireUser(ctx)
    const grants = ctx.permissionGrants ? await ctx.permissionGrants() : undefined
    const { where, empty } = await buildAuditWhere(ctx.prisma, user.id, undefined, 'audit:view', grants)

    if (empty) return null

    const row = await ctx.prisma.auditEvent.findFirst({
      where: Object.keys(where).length > 0 ? { AND: [{ id }, where] } : { id }
    })

    return row ? toAuditEventType(row) : null
  }

  @Query(() => [String], {
    description: 'Canonical list of audit actions available for UI filter pickers.'
  })
  @Can('audit:view')
  auditActionCatalog (): string[] {
    return ALL_AUDIT_ACTIONS
  }

  @Query(() => AuditChainVerificationType, {
    description: 'Verify SHA-256 hash-chain integrity across persisted audit events.'
  })
  @Can('audit:view')
  async verifyAuditChain (@Ctx() ctx: InfinibayContext): Promise<AuditChainVerificationType> {
    requireUser(ctx)
    const result = await verifyAuditChain(ctx.prisma)
    return {
      ok: result.ok,
      checkedRows: result.checkedRows,
      firstSeq: result.firstSeq,
      lastSeq: result.lastSeq,
      firstBrokenSeq: result.firstBrokenSeq,
      reason: result.reason ?? null
    }
  }

  @Subscription(() => AuditEventType, {
    description: 'Live stream of newly persisted audit events filtered by subscriber RBAC scope.',
    subscribe: async ({
      args,
      context
    }: {
      args: { filter?: AuditEventFilterInput | null }
      context: SubscriptionContextLike
    }): Promise<AsyncIterable<AuditEventRecord>> => {
      const user = context?.user
      const prisma = context?.prisma
      if (!user || !prisma || user.deleted) {
        throw new AuthenticationError('Authentication required')
      }

      const authIssuedAt = context.auth?.timestamp ?? new Date()
      const initialScope = await getCachedAuditScope(prisma, user.id, authIssuedAt, true)
      if (initialScope.revoked) {
        throw new AuthenticationError('Authentication required')
      }
      if (!initialScope.scope) {
        const record = context.audit
          ? context.audit.record.bind(context.audit)
          : auditService.record.bind(auditService)
        await record({
          action: AUDIT_ACTIONS.AUTH_ACCESS_DENIED,
          status: 'DENIED',
          mode: 'sync',
          actorType: 'USER',
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          resourceType: 'audit_subscription',
          summary: 'Denied subscription to auditEventCreated: missing audit:view permission',
          errorMessage: 'Missing audit:view permission'
        }).catch(() => {})
        throw new ForbiddenError('Missing audit:view permission')
      }

      const source = pubsub.subscribe(TOPICS.AUDIT_EVENT_CREATED)
      const iter = source[Symbol.asyncIterator]()
      const filter = args.filter
      const db: PrismaClient = prisma
      const userId = user.id

      let closed = false
      const close = async (): Promise<IteratorResult<AuditEventRecord>> => {
        if (!closed) {
          closed = true
          try {
            await iter.return?.()
          } catch {
            // ignore close errors
          }
        }
        return { value: undefined as unknown as AuditEventRecord, done: true }
      }

      const wrapper: AsyncIterableIterator<AuditEventRecord> = {
        [Symbol.asyncIterator] () { return this },
        async next () {
          while (!closed) {
            const step = await iter.next()
            if (closed || step.done) {
              return { value: undefined as unknown as AuditEventRecord, done: true }
            }
            const raw = step.value as AuditEventRecord | null | undefined
            if (!raw) {
              continue
            }
            if (!context?.user || context.user.deleted) {
              return close()
            }
            const scopeRes = await getCachedAuditScope(db, userId, authIssuedAt)
            if (closed || scopeRes.revoked || !scopeRes.scope) {
              return close()
            }
            if (!matchesAuditScope(raw, userId, scopeRes.scope, scopeRes.departmentIds)) {
              continue
            }
            if (filter && !matchesAuditFilter(raw, filter)) {
              continue
            }
            return { value: raw, done: false }
          }
          return { value: undefined as unknown as AuditEventRecord, done: true }
        },
        async return () {
          return close()
        },
        async throw (err?: unknown) {
          closed = true
          if (iter.throw) {
            return iter.throw(err) as Promise<IteratorResult<AuditEventRecord>>
          }
          return { value: undefined as unknown as AuditEventRecord, done: true }
        }
      }

      return wrapper
    }
  })
  auditEventCreated (
    @Arg('filter', () => AuditEventFilterInput, { nullable: true }) _filter?: AuditEventFilterInput | null,
    @Root() payload?: AuditEventRecord
  ): AuditEventType {
    if (!payload) {
      throw new Error('Audit event payload not available')
    }
    return toAuditEventType(payload)
  }
}
