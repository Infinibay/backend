import type { AuditSeverityValue, AuditStatusValue, AuditWriteMode } from './types'

export const AUDIT_ACTIONS = {
  // auth
  AUTH_LOGIN: 'auth.login',
  AUTH_LOGIN_FAILED: 'auth.login_failed',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_TOKEN_REFRESH: 'auth.token_refresh',
  AUTH_PASSWORD_CHANGED: 'auth.password_changed',
  AUTH_SESSIONS_REVOKED: 'auth.sessions_revoked',
  AUTH_ACCESS_DENIED: 'auth.access_denied',

  // desktop
  DESKTOP_CREATED: 'desktop.created',
  DESKTOP_UPDATED: 'desktop.updated',
  DESKTOP_DELETED: 'desktop.deleted',
  DESKTOP_POWER_ON: 'desktop.power_on',
  DESKTOP_POWER_OFF: 'desktop.power_off',
  DESKTOP_FORCE_OFF: 'desktop.force_off',
  DESKTOP_REBOOTED: 'desktop.rebooted',
  DESKTOP_SUSPENDED: 'desktop.suspended',
  DESKTOP_RESUMED: 'desktop.resumed',
  DESKTOP_CLONED: 'desktop.cloned',
  DESKTOP_ASSIGNED: 'desktop.assigned',
  DESKTOP_MOVED: 'desktop.moved',
  DESKTOP_MIGRATED: 'desktop.migrated',
  DESKTOP_DOMAIN_JOINED: 'desktop.domain_joined',

  // snapshot
  SNAPSHOT_CREATED: 'snapshot.created',
  SNAPSHOT_RESTORED: 'snapshot.restored',
  SNAPSHOT_DELETED: 'snapshot.deleted',

  // blueprint
  BLUEPRINT_CREATED: 'blueprint.created',
  BLUEPRINT_UPDATED: 'blueprint.updated',
  BLUEPRINT_DELETED: 'blueprint.deleted',
  GOLDEN_IMAGE_CREATED: 'golden_image.created',
  GOLDEN_IMAGE_PUBLISHED: 'golden_image.published',
  GOLDEN_IMAGE_DEPRECATED: 'golden_image.deprecated',
  GOLDEN_IMAGE_DELETED: 'golden_image.deleted',
  ISO_UPLOADED: 'iso.uploaded',
  ISO_DELETED: 'iso.deleted',
  APPLICATION_CREATED: 'application.created',
  APPLICATION_UPDATED: 'application.updated',
  APPLICATION_DELETED: 'application.deleted',

  // department
  DEPARTMENT_CREATED: 'department.created',
  DEPARTMENT_UPDATED: 'department.updated',
  DEPARTMENT_DELETED: 'department.deleted',
  DEPARTMENT_MEMBER_ADDED: 'department.member_added',
  DEPARTMENT_MEMBER_ROLE_CHANGED: 'department.member_role_changed',
  DEPARTMENT_MEMBER_REMOVED: 'department.member_removed',

  // policy
  ROLE_CREATED: 'role.created',
  ROLE_UPDATED: 'role.updated',
  ROLE_DELETED: 'role.deleted',
  ROLE_ASSIGNED: 'role.assigned',
  ROLE_PERMISSION_CHANGED: 'role.permission_changed',
  ROLE_RESET_TO_PRESET: 'role.reset_to_preset',
  PERMISSION_OVERRIDE_SET: 'permission.override_set',
  PERMISSION_OVERRIDE_REMOVED: 'permission.override_removed',

  // user
  USER_CREATED: 'user.created',
  USER_UPDATED: 'user.updated',
  USER_DELETED: 'user.deleted',
  USER_RESTORED: 'user.restored',

  // identity
  IDP_CREATED: 'idp.created',
  IDP_UPDATED: 'idp.updated',
  IDP_DELETED: 'idp.deleted',
  IDP_TESTED: 'idp.tested',
  IDP_SYNC_STARTED: 'idp.sync_started',
  IDP_SYNC_COMPLETED: 'idp.sync_completed',
  IDP_SYNC_FAILED: 'idp.sync_failed',

  // infinigpu
  INFINIGPU_SESSION_STARTED: 'infinigpu.session_started',
  INFINIGPU_SESSION_ENDED: 'infinigpu.session_ended',
  INFINIGPU_CONSOLE_OPENED: 'infinigpu.console_opened',
  INFINIGPU_GPU_ASSIGNED: 'infinigpu.gpu_assigned',
  INFINIGPU_GPU_RELEASED: 'infinigpu.gpu_released',

  // fixit
  FIXIT_REMEDIATION_STARTED: 'fixit.remediation_started',
  FIXIT_REMEDIATION_SUCCEEDED: 'fixit.remediation_succeeded',
  FIXIT_REMEDIATION_FAILED: 'fixit.remediation_failed',
  FIXIT_REMEDIATION_CANCELLED: 'fixit.remediation_cancelled',
  RECOMMENDATION_RESOLVED: 'recommendation.resolved',
  RECOMMENDATION_DISMISSED: 'recommendation.dismissed',

  // script
  SCRIPT_CREATED: 'script.created',
  SCRIPT_UPDATED: 'script.updated',
  SCRIPT_DELETED: 'script.deleted',
  SCRIPT_APPROVED: 'script.approved',
  SCRIPT_REJECTED: 'script.rejected',
  SCRIPT_EXECUTED: 'script.executed',
  SCRIPT_SCHEDULED: 'script.scheduled',
  SCRIPT_SCHEDULE_CANCELLED: 'script.schedule_cancelled',

  // firewall
  FIREWALL_RULE_CREATED: 'firewall.rule_created',
  FIREWALL_RULE_UPDATED: 'firewall.rule_updated',
  FIREWALL_RULE_DELETED: 'firewall.rule_deleted',
  FIREWALL_APPLIED: 'firewall.applied',

  // backup
  BACKUP_CREATED: 'backup.created',
  BACKUP_DELETED: 'backup.deleted',
  BACKUP_RESTORE_STARTED: 'backup.restore_started',
  BACKUP_RESTORE_COMPLETED: 'backup.restore_completed',
  BACKUP_RESTORE_FAILED: 'backup.restore_failed',
  BACKUP_SCHEDULE_CREATED: 'backup.schedule_created',
  BACKUP_SCHEDULE_UPDATED: 'backup.schedule_updated',
  BACKUP_SCHEDULE_DELETED: 'backup.schedule_deleted',

  // settings
  SETTINGS_UPDATED: 'settings.updated',
  FEATURE_FLAG_CHANGED: 'feature_flag.changed',
  PLUGIN_UPDATED: 'plugin.updated',
  PLUGIN_REMOVED: 'plugin.removed',

  // infrastructure
  NODE_REGISTERED: 'node.registered',
  NODE_UPDATED: 'node.updated',
  NODE_REMOVED: 'node.removed',
  NETWORK_CREATED: 'network.created',
  NETWORK_UPDATED: 'network.updated',
  NETWORK_DELETED: 'network.deleted',
  POOL_CREATED: 'pool.created',
  POOL_UPDATED: 'pool.updated',
  POOL_DELETED: 'pool.deleted',
  POOL_SCALED: 'pool.scaled',
  POOL_DRAINED: 'pool.drained',

  // audit
  AUDIT_EXPORTED: 'audit.exported',
  AUDIT_RETENTION_UPDATED: 'audit.retention_updated',
  AUDIT_ARCHIVE_COMPLETED: 'audit.archive_completed',
  AUDIT_CHAIN_VERIFIED: 'audit.chain_verified',
  AUDIT_CHAIN_VERIFICATION_FAILED: 'audit.chain_verification_failed'
} as const

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS]

export const ALL_AUDIT_ACTIONS: string[] = Object.keys(AUDIT_ACTIONS).map(
  (k) => AUDIT_ACTIONS[k as keyof typeof AUDIT_ACTIONS]
)

export const AUDIT_CATEGORIES: string[] = [
  'auth',
  'desktop',
  'snapshot',
  'blueprint',
  'department',
  'policy',
  'user',
  'identity',
  'infinigpu',
  'fixit',
  'script',
  'firewall',
  'backup',
  'settings',
  'infrastructure',
  'audit'
]

const PREFIX_TO_CATEGORY: Record<string, string> = {
  role: 'policy',
  permission: 'policy',
  golden_image: 'blueprint',
  iso: 'blueprint',
  application: 'blueprint',
  idp: 'identity',
  recommendation: 'fixit',
  feature_flag: 'settings',
  plugin: 'settings',
  node: 'infrastructure',
  network: 'infrastructure',
  pool: 'infrastructure'
}

export function getCategoryFromAction (action: string): string {
  const dotIdx = action.indexOf('.')
  const prefix = dotIdx === -1 ? action : action.slice(0, dotIdx)
  return PREFIX_TO_CATEGORY[prefix] ?? (prefix || 'system')
}

const SYNC_CATEGORIES = new Set<string>([
  'auth',
  'department',
  'policy',
  'user',
  'identity',
  'firewall',
  'settings',
  'audit'
])

const SYNC_ACTION_OVERRIDES = new Set<string>([
  AUDIT_ACTIONS.DESKTOP_DELETED,
  AUDIT_ACTIONS.DESKTOP_ASSIGNED,
  AUDIT_ACTIONS.SNAPSHOT_DELETED,
  AUDIT_ACTIONS.SNAPSHOT_RESTORED,
  AUDIT_ACTIONS.BACKUP_DELETED,
  AUDIT_ACTIONS.BACKUP_RESTORE_STARTED,
  AUDIT_ACTIONS.BACKUP_RESTORE_COMPLETED,
  AUDIT_ACTIONS.BACKUP_RESTORE_FAILED
])

const BATCH_ACTION_OVERRIDES = new Set<string>([
  AUDIT_ACTIONS.IDP_SYNC_STARTED,
  AUDIT_ACTIONS.IDP_SYNC_COMPLETED,
  AUDIT_ACTIONS.IDP_SYNC_FAILED
])

export function getDefaultMode (action: string): AuditWriteMode {
  if (BATCH_ACTION_OVERRIDES.has(action)) return 'batch'
  if (SYNC_ACTION_OVERRIDES.has(action)) return 'sync'
  const category = getCategoryFromAction(action)
  return SYNC_CATEGORIES.has(category) ? 'sync' : 'batch'
}

const WARNING_CATEGORIES = new Set<string>([
  'policy',
  'firewall',
  'settings'
])

const WARNING_VERBS = new Set<string>([
  'deleted',
  'removed',
  'force_off',
  'sessions_revoked',
  'password_changed',
  'login_failed',
  'restored',
  'restore_started',
  'restore_failed',
  'deprecated',
  'drained',
  'rejected',
  'member_removed',
  'member_role_changed',
  'rule_deleted',
  'schedule_deleted',
  'schedule_cancelled',
  'chain_verification_failed',
  'retention_updated'
])

export function deriveSeverity (
  action: string,
  status: AuditStatusValue
): AuditSeverityValue {
  if (status === 'FAILURE') return 'ERROR'
  if (status === 'DENIED') return 'WARNING'

  const category = getCategoryFromAction(action)
  if (WARNING_CATEGORIES.has(category)) return 'WARNING'

  if (category === 'identity' && !action.startsWith('idp.sync_') && action !== AUDIT_ACTIONS.IDP_TESTED) {
    return 'WARNING'
  }

  const dotIdx = action.indexOf('.')
  const verb = dotIdx === -1 ? '' : action.slice(dotIdx + 1)
  if (WARNING_VERBS.has(verb) || verb.endsWith('_deleted') || verb.endsWith('_removed')) {
    return 'WARNING'
  }

  return 'INFO'
}
