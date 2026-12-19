import type { AuditSeverity, AuditStatus, Prisma, PrismaClient } from '@prisma/client'
import { PermissionService, type GrantMap } from '@main/permissions/PermissionService'
import type { Scope } from '@main/permissions/registry'
import { getUserAccessibleDepartments } from '@utils/authChecker'

export type AuditPermission = 'audit:view' | 'audit:export'

export interface AuditScopeResolution {
  scope: Scope | null
  departmentIds: string[]
}

export interface AuditEventFilter {
  from?: Date | null
  to?: Date | null
  actorId?: string | null
  actorEmail?: string | null
  action?: string | null
  actions?: string[] | null
  category?: string | null
  categories?: string[] | null
  resourceType?: string | null
  resourceId?: string | null
  departmentId?: string | null
  status?: AuditStatus | null
  statuses?: AuditStatus[] | null
  severity?: AuditSeverity | null
  requestId?: string | null
  search?: string | null
}

export interface BuiltAuditWhere {
  where: Prisma.AuditEventWhereInput
  empty: boolean
  scope: Scope | null
}

export async function resolveAuditScope (
  prisma: PrismaClient,
  userId: string,
  permission: AuditPermission,
  grants?: GrantMap
): Promise<AuditScopeResolution> {
  const effective = grants ?? await new PermissionService(prisma).effectiveGrants(userId)
  const scope = effective.get(permission) ?? null

  if (scope === 'ANY' || scope === 'OWN') {
    return { scope, departmentIds: [] }
  }

  if (scope === 'DEPARTMENT') {
    const departmentIds = await getUserAccessibleDepartments(prisma, userId)
    return { scope, departmentIds }
  }

  return { scope: null, departmentIds: [] }
}

export async function buildAuditWhere (
  prisma: PrismaClient,
  userId: string,
  filter: AuditEventFilter | null | undefined,
  permission: AuditPermission,
  grants?: GrantMap
): Promise<BuiltAuditWhere> {
  const { scope, departmentIds } = await resolveAuditScope(prisma, userId, permission, grants)

  if (!scope) {
    return { where: {}, empty: true, scope: null }
  }

  const conditions: Prisma.AuditEventWhereInput[] = []

  // Strict scope isolation
  if (scope === 'DEPARTMENT') {
    if (departmentIds.length === 0) {
      return { where: {}, empty: true, scope }
    }
    if (filter?.departmentId) {
      if (!departmentIds.includes(filter.departmentId)) {
        return { where: {}, empty: true, scope }
      }
      conditions.push({ departmentId: filter.departmentId })
    } else {
      // Never expose global events (departmentId IS NULL) to DEPARTMENT-scoped users
      conditions.push({ departmentId: { in: departmentIds } })
    }
  } else if (scope === 'OWN') {
    conditions.push({ actorId: userId })
    if (filter?.departmentId) {
      conditions.push({ departmentId: filter.departmentId })
    }
  } else {
    // ANY scope
    if (filter?.departmentId) {
      conditions.push({ departmentId: filter.departmentId })
    }
  }

  if (filter) {
    if (filter.from || filter.to) {
      const ts: Prisma.DateTimeFilter = {}
      if (filter.from) ts.gte = filter.from
      if (filter.to) ts.lte = filter.to
      conditions.push({ timestamp: ts })
    }

    if (filter.actorId) {
      conditions.push({ actorId: filter.actorId })
    }

    const actorEmail = filter.actorEmail?.trim()
    if (actorEmail) {
      conditions.push({ actorEmail: { contains: actorEmail, mode: 'insensitive' } })
    }

    if (filter.action) {
      conditions.push({ action: filter.action })
    }

    if (filter.actions && filter.actions.length > 0) {
      conditions.push({ action: { in: filter.actions } })
    }

    if (filter.category) {
      conditions.push({ category: filter.category })
    }

    if (filter.categories && filter.categories.length > 0) {
      conditions.push({ category: { in: filter.categories } })
    }

    if (filter.resourceType) {
      conditions.push({ resourceType: filter.resourceType })
    }

    if (filter.resourceId) {
      conditions.push({ resourceId: filter.resourceId })
    }

    if (filter.status) {
      conditions.push({ status: filter.status })
    }

    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push({ status: { in: filter.statuses } })
    }

    if (filter.severity) {
      conditions.push({ severity: filter.severity })
    }

    if (filter.requestId) {
      conditions.push({ requestId: filter.requestId })
    }

    const search = filter.search?.trim()
    if (search) {
      conditions.push({
        OR: [
          { summary: { contains: search, mode: 'insensitive' } },
          { resourceName: { contains: search, mode: 'insensitive' } },
          { actorEmail: { contains: search, mode: 'insensitive' } },
          { action: { contains: search, mode: 'insensitive' } }
        ]
      })
    }
  }

  const where: Prisma.AuditEventWhereInput =
    conditions.length === 0
      ? {}
      : conditions.length === 1
        ? conditions[0]
        : { AND: conditions }

  return { where, empty: false, scope }
}
