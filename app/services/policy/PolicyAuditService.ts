import { Prisma, PrismaClient } from '@prisma/client'
import logger from '@main/logger'
import { AUDIT_ACTIONS, getAuditService } from '@main/audit'

const POLICY_ACTION_MAP: Record<string, string> = {
  'role.create': AUDIT_ACTIONS.ROLE_CREATED,
  'role.update': AUDIT_ACTIONS.ROLE_UPDATED,
  'role.delete': AUDIT_ACTIONS.ROLE_DELETED,
  'role_permission.set': AUDIT_ACTIONS.ROLE_PERMISSION_CHANGED,
  'role_permission.remove': AUDIT_ACTIONS.ROLE_PERMISSION_CHANGED,
  'role.reset': AUDIT_ACTIONS.ROLE_RESET_TO_PRESET,
  'user_role.assign': AUDIT_ACTIONS.ROLE_ASSIGNED,
  'user_override.set': AUDIT_ACTIONS.PERMISSION_OVERRIDE_SET,
  'user_override.clear': AUDIT_ACTIONS.PERMISSION_OVERRIDE_REMOVED,
  'department_member.set': AUDIT_ACTIONS.DEPARTMENT_MEMBER_ADDED,
  'department_member.remove': AUDIT_ACTIONS.DEPARTMENT_MEMBER_REMOVED
}

/**
 * Append-only audit trail for authorization changes (role-permission matrix
 * edits, department-membership changes). Recording must never break the
 * operation it is auditing, so failures are logged and swallowed.
 */
export interface RecordAuditInput {
  actorId?: string | null
  action: string
  targetType: string
  targetId?: string | null
  summary: string
  metadata?: Record<string, unknown>
}

export class PolicyAuditService {
  constructor (private readonly prisma: PrismaClient) {}

  async record (input: RecordAuditInput): Promise<void> {
    try {
      await this.prisma.policyAuditLog.create({
        data: {
          actorId: input.actorId ?? null,
          action: input.action,
          targetType: input.targetType,
          targetId: input.targetId ?? null,
          summary: input.summary,
          metadata: (input.metadata as Prisma.InputJsonValue) ?? Prisma.JsonNull
        }
      })

      const canonicalAction = POLICY_ACTION_MAP[input.action] ?? input.action
      await getAuditService().record({
        action: canonicalAction,
        actorId: input.actorId ?? undefined,
        resourceType: input.targetType,
        resourceId: input.targetId ?? null,
        departmentId: input.targetType === 'department' ? (input.targetId ?? null) : null,
        summary: input.summary,
        metadata: input.metadata ?? null,
        mode: 'sync'
      })
    } catch (err) {
      logger.warn(`policy audit record failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async list (limit = 100) {
    const take = Math.min(Math.max(Math.trunc(limit) || 100, 1), 500)
    return this.prisma.policyAuditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take,
      include: {
        actor: { select: { id: true, firstName: true, lastName: true, email: true } }
      }
    })
  }
}
