import type { Prisma } from '@prisma/client'

export const AUDIT_EVENT_CREATED_TOPIC = 'AUDIT_EVENT_CREATED' as const

export type AuditActorTypeValue = 'USER' | 'SYSTEM' | 'AGENT' | 'API_KEY'
export type AuditStatusValue = 'SUCCESS' | 'FAILURE' | 'DENIED'
export type AuditSeverityValue = 'INFO' | 'WARNING' | 'ERROR'
export type AuditWriteMode = 'sync' | 'batch'

export interface AuditDiff {
  before: Record<string, unknown>
  after: Record<string, unknown>
  changedFields: string[]
}

export interface AuditEventRecord {
  id: string
  seq: bigint | null
  timestamp: Date
  actorType: AuditActorTypeValue
  actorId: string | null
  actorEmail: string | null
  actorName: string | null
  actorRole: string | null
  ipAddress: string | null
  userAgent: string | null
  requestId: string | null
  action: string
  category: string
  resourceType: string | null
  resourceId: string | null
  resourceName: string | null
  departmentId: string | null
  departmentName: string | null
  status: AuditStatusValue
  severity: AuditSeverityValue
  summary: string
  errorMessage: string | null
  changes: unknown
  metadata: unknown
  prevHash: string | null
  eventHash: string | null
}

export interface AuditChangesInput {
  before?: Record<string, unknown> | null
  after?: Record<string, unknown> | null
}

export interface AuditRecordInput {
  action: string
  category?: string
  summary?: string
  status?: AuditStatusValue
  severity?: AuditSeverityValue
  mode?: AuditWriteMode
  timestamp?: Date

  actorType?: AuditActorTypeValue
  actorId?: string | null
  actorEmail?: string | null
  actorName?: string | null
  actorRole?: string | null

  ipAddress?: string | null
  userAgent?: string | null
  requestId?: string | null

  resourceType?: string | null
  resourceId?: string | null
  resourceName?: string | null

  departmentId?: string | null
  departmentName?: string | null

  errorMessage?: string | null
  error?: unknown
  changes?: AuditDiff | AuditChangesInput | Record<string, unknown> | null
  metadata?: Record<string, unknown> | null

  tx?: Prisma.TransactionClient
}

export interface AuditRequestContext {
  requestId: string
  ipAddress?: string | null
  userAgent?: string | null
  actorType?: AuditActorTypeValue
  actorId?: string | null
  actorEmail?: string | null
  actorName?: string | null
  actorRole?: string | null
}

export interface AuditActorUser {
  id: string
  email?: string | null
  firstName?: string | null
  lastName?: string | null
  role?: string | null
}

export interface AuditContextHelper {
  record (input: AuditRecordInput): Promise<AuditEventRecord>
}

export interface AuditSink {
  readonly name: string
  send (events: AuditEventRecord[]): Promise<void>
}
