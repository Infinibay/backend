import { v7 as uuidv7 } from 'uuid'
import type { Prisma, PrismaClient } from '@prisma/client'
import logger from '@main/logger'
import { pubsub } from '@utils/pubsub'
import { deriveSeverity, getCategoryFromAction, getDefaultMode } from './catalog'
import { formatActorName, getAuditContext, markAuditRecorded } from './context'
import { buildAuditDiff } from './diff'
import {
  safeJsonStringify,
  sanitizeAuditError,
  sanitizeAuditObject,
  sanitizeString
} from './sanitizer'
import {
  AUDIT_EVENT_CREATED_TOPIC,
  type AuditActorTypeValue,
  type AuditActorUser,
  type AuditContextHelper,
  type AuditEventRecord,
  type AuditRecordInput,
  type AuditSink,
  type AuditStatusValue
} from './types'

interface AuditEventDelegate {
  create (args: { data: Record<string, unknown> }): Promise<AuditEventRecord>
  createMany (args: {
    data: Array<Record<string, unknown>>
    skipDuplicates?: boolean
  }): Promise<{ count: number }>
  createManyAndReturn?: (args: {
    data: Array<Record<string, unknown>>
    skipDuplicates?: boolean
  }) => Promise<AuditEventRecord[]>
}

type PrismaLikeClient = PrismaClient | Prisma.TransactionClient

interface AuditPrismaClient {
  auditEvent: AuditEventDelegate
  $executeRawUnsafe?: (query: string, ...values: unknown[]) => Promise<number>
  $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>
}

interface PreparedAuditEvent {
  data: Record<string, unknown>
  record: AuditEventRecord
}

export interface AuditServiceOptions {
  prisma?: PrismaClient
  maxQueueSize?: number
  batchSize?: number
  flushIntervalMs?: number
  retryDelaysMs?: number[]
}

export interface AuditHelperContextLike {
  user?: AuditActorUser | null
  requestId?: string
  auditRecorded?: boolean
  req?: {
    ip?: string
    headers?: Record<string, string | string[] | undefined>
  }
}

const DEFAULT_MAX_QUEUE_SIZE = 2000
const DEFAULT_BATCH_SIZE = 50
const DEFAULT_FLUSH_INTERVAL_MS = 250
const DEFAULT_RETRY_DELAYS_MS = [100, 300, 900]
const DISABLE_HASH_CHAIN_SQL = 'SET LOCAL infinibay.audit_hash_chain_disabled = \'true\''

function asAuditClient (client: PrismaLikeClient): AuditPrismaClient {
  return client as unknown as AuditPrismaClient
}

function isHashChainDisabled (): boolean {
  return process.env.AUDIT_HASH_CHAIN_ENABLED === 'false'
}

function truncate (value: string | null | undefined, maxLen: number): string | null {
  if (value === null || value === undefined) return null
  if (value.length <= maxLen) return value
  return value.slice(0, maxLen)
}

function sleep (ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

function isPlainRecord (value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeChanges (
  changes: AuditRecordInput['changes']
): Record<string, unknown> | undefined {
  if (!changes || !isPlainRecord(changes)) return undefined

  const keys = Object.keys(changes)
  const isBeforeAfterPair =
    !Object.prototype.hasOwnProperty.call(changes, 'changedFields') &&
    keys.length > 0 &&
    keys.every((k) => k === 'before' || k === 'after')

  if (isBeforeAfterPair) {
    const before = isPlainRecord(changes.before) ? changes.before : null
    const after = isPlainRecord(changes.after) ? changes.after : null
    const diff = buildAuditDiff(before, after)
    return diff ? (diff as unknown as Record<string, unknown>) : undefined
  }

  return sanitizeAuditObject(changes)
}

function prepareEvent (input: AuditRecordInput): PreparedAuditEvent {
  const als = getAuditContext()
  const id = uuidv7()
  const timestamp = input.timestamp ?? new Date()
  const action = truncate(input.action, 128) ?? 'unknown'
  const category = truncate(input.category ?? getCategoryFromAction(action), 64) ?? 'system'
  const status: AuditStatusValue = input.status ?? 'SUCCESS'
  const severity = input.severity ?? deriveSeverity(action, status)

  const actorId = input.actorId !== undefined ? input.actorId : (als?.actorId ?? null)
  const actorEmail = truncate(
    input.actorEmail !== undefined ? input.actorEmail : (als?.actorEmail ?? null),
    320
  )
  const actorName = truncate(
    input.actorName !== undefined ? input.actorName : (als?.actorName ?? null),
    200
  )
  const actorRole = truncate(
    input.actorRole !== undefined ? input.actorRole : (als?.actorRole ?? null),
    64
  )

  let actorType: AuditActorTypeValue
  if (input.actorType) {
    actorType = input.actorType
  } else if (als?.actorType) {
    actorType = als.actorType
  } else if (actorId || actorEmail) {
    actorType = 'USER'
  } else {
    actorType = 'SYSTEM'
  }

  const ipAddress = truncate(
    input.ipAddress !== undefined ? input.ipAddress : (als?.ipAddress ?? null),
    45
  )
  const userAgent = truncate(
    input.userAgent !== undefined ? input.userAgent : (als?.userAgent ?? null),
    512
  )
  const requestId = truncate(
    input.requestId !== undefined ? input.requestId : (als?.requestId ?? null),
    64
  )

  const resourceType = truncate(input.resourceType ?? null, 64)
  const resourceId = truncate(input.resourceId ?? null, 128)
  const resourceName = truncate(input.resourceName ?? null, 255)
  const departmentId = input.departmentId ?? null
  const departmentName = truncate(input.departmentName ?? null, 255)

  const defaultSummary = resourceName ? `${action} (${resourceName})` : action
  const rawSummary = input.summary?.trim() || defaultSummary
  const summary = truncate(sanitizeString(rawSummary, 500), 500) ?? action

  const rawError = input.errorMessage ?? input.error
  const errorMessage = truncate(sanitizeAuditError(rawError) ?? null, 1000)

  const changes = normalizeChanges(input.changes)
  const metadata = sanitizeAuditObject(input.metadata)

  const data: Record<string, unknown> = {
    id,
    timestamp,
    actorType,
    actorId,
    actorEmail,
    actorName,
    actorRole,
    ipAddress,
    userAgent,
    requestId,
    action,
    category,
    resourceType,
    resourceId,
    resourceName,
    departmentId,
    departmentName,
    status,
    severity,
    summary,
    errorMessage
  }

  if (changes !== undefined) data.changes = changes
  if (metadata !== undefined) data.metadata = metadata

  const record: AuditEventRecord = {
    id,
    seq: null,
    timestamp,
    actorType,
    actorId,
    actorEmail,
    actorName,
    actorRole,
    ipAddress,
    userAgent,
    requestId,
    action,
    category,
    resourceType,
    resourceId,
    resourceName,
    departmentId,
    departmentName,
    status,
    severity,
    summary,
    errorMessage,
    changes: changes ?? null,
    metadata: metadata ?? null,
    prevHash: null,
    eventHash: null
  }

  return { data, record }
}

export class AuditService {
  private prismaClient?: PrismaClient
  private readonly maxQueueSize: number
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private readonly retryDelaysMs: number[]
  private readonly queue: PreparedAuditEvent[] = []
  private readonly sinks: AuditSink[] = []
  private flushTimer: NodeJS.Timeout | null = null
  private activeFlush: Promise<void> | null = null
  private closed = false

  constructor (options: AuditServiceOptions = {}) {
    this.prismaClient = options.prisma
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  }

  setPrisma (client: PrismaClient): void {
    this.prismaClient = client
  }

  registerSink (sink: AuditSink): void {
    this.sinks.push(sink)
  }

  private getPrisma (): PrismaClient {
    if (!this.prismaClient) {
      // Lazy require avoids pulling in the database singleton eagerly (e.g. in unit tests).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const dbModule = require('@utils/database') as { default: PrismaClient }
      this.prismaClient = dbModule.default
    }
    return this.prismaClient
  }

  async record (input: AuditRecordInput): Promise<AuditEventRecord> {
    const prepared = prepareEvent(input)
    const mode = input.tx ? 'sync' : (input.mode ?? getDefaultMode(input.action))

    if (mode === 'sync') {
      const persisted = await this.writeSync(prepared, input.tx)
      if (!input.action.startsWith('graphql.') && !input.tx) {
        markAuditRecorded()
      }
      return persisted
    }

    if (this.closed) {
      this.logFallback(prepared.record, 'AuditService is closed')
      return prepared.record
    }

    while (this.queue.length >= this.maxQueueSize) {
      const evicted = this.queue.shift()
      if (evicted) {
        this.logFallback(evicted.record, 'Audit queue overflow')
      }
    }

    this.queue.push(prepared)
    this.ensureTimer()

    if (!input.action.startsWith('graphql.') && !input.tx) {
      markAuditRecorded()
    }

    if (!this.activeFlush && this.queue.length >= this.batchSize) {
      void this.flush()
    }

    return prepared.record
  }

  private async writeSync (
    prepared: PreparedAuditEvent,
    tx?: Prisma.TransactionClient
  ): Promise<AuditEventRecord> {
    const disableChain = isHashChainDisabled()
    let persisted: AuditEventRecord

    if (tx) {
      const client = asAuditClient(tx)
      if (disableChain && client.$executeRawUnsafe) {
        await client.$executeRawUnsafe(DISABLE_HASH_CHAIN_SQL)
      }
      persisted = await client.auditEvent.create({ data: prepared.data })
    } else {
      const base = asAuditClient(this.getPrisma())
      if (disableChain && base.$transaction) {
        persisted = await base.$transaction(async (innerTx) => {
          const inner = asAuditClient(innerTx)
          if (inner.$executeRawUnsafe) {
            await inner.$executeRawUnsafe(DISABLE_HASH_CHAIN_SQL)
          }
          return inner.auditEvent.create({ data: prepared.data })
        })
      } else {
        persisted = await base.auditEvent.create({ data: prepared.data })
      }
    }

    if (!tx) {
      this.publishAndDispatch([persisted])
    }
    return persisted
  }

  private ensureTimer (): void {
    if (this.flushTimer || this.closed) return
    this.flushTimer = setInterval(() => {
      if (this.queue.length > 0) {
        void this.flush()
      }
    }, this.flushIntervalMs)
    this.flushTimer.unref()
  }

  private stopTimer (): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
  }

  async flush (): Promise<void> {
    while (this.activeFlush) {
      await this.activeFlush
    }
    if (this.queue.length === 0) return

    const run = this.drainQueue()
    this.activeFlush = run
    try {
      await run
    } finally {
      if (this.activeFlush === run) {
        this.activeFlush = null
      }
    }
  }

  private async drainQueue (): Promise<void> {
    while (this.queue.length > 0) {
      const chunk = this.queue.splice(0, this.batchSize)
      await this.flushChunkWithRetry(chunk)
    }
  }

  private async flushChunkWithRetry (chunk: PreparedAuditEvent[]): Promise<void> {
    const rows = chunk.map((item) => item.data)
    const disableChain = isHashChainDisabled()
    let lastError: unknown

    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      try {
        const base = asAuditClient(this.getPrisma())
        const insertChunk = async (client: AuditPrismaClient): Promise<AuditEventRecord[]> => {
          if (typeof client.auditEvent.createManyAndReturn === 'function') {
            return client.auditEvent.createManyAndReturn({ data: rows, skipDuplicates: true })
          }
          await client.auditEvent.createMany({ data: rows, skipDuplicates: true })
          return chunk.map((item) => item.record)
        }

        let persistedRecords: AuditEventRecord[]
        if (disableChain && base.$transaction) {
          persistedRecords = await base.$transaction(async (innerTx) => {
            const inner = asAuditClient(innerTx)
            if (inner.$executeRawUnsafe) {
              await inner.$executeRawUnsafe(DISABLE_HASH_CHAIN_SQL)
            }
            return insertChunk(inner)
          })
        } else {
          persistedRecords = await insertChunk(base)
        }

        if (persistedRecords.length > 0) {
          this.publishAndDispatch(persistedRecords)
        }
        return
      } catch (err) {
        lastError = err
        if (attempt < this.retryDelaysMs.length) {
          await sleep(this.retryDelaysMs[attempt])
        }
      }
    }

    const reason = sanitizeAuditError(lastError) ?? 'unknown error'
    for (const item of chunk) {
      this.logFallback(item.record, reason)
    }
  }

  private publishAndDispatch (records: AuditEventRecord[]): void {
    for (const record of records) {
      try {
        pubsub.publish(AUDIT_EVENT_CREATED_TOPIC, record)
      } catch (err) {
        logger.error(
          `[audit] Failed to publish audit event ${record.id}: ${sanitizeAuditError(err) ?? 'unknown error'}`,
          { module: 'audit' }
        )
      }
    }

    if (this.sinks.length === 0) return

    for (const sink of this.sinks) {
      void sink.send(records).catch((err) => {
        logger.error(
          `[audit] Sink "${sink.name}" failed: ${sanitizeAuditError(err) ?? 'unknown error'}`,
          { module: 'audit' }
        )
      })
    }
  }

  private logFallback (record: AuditEventRecord, reason: string): void {
    logger.error(
      `[audit] Fallback log (${reason}): ${safeJsonStringify(record)}`,
      { module: 'audit' }
    )
  }

  async flushAndClose (): Promise<void> {
    this.closed = true
    this.stopTimer()
    await this.flush()
  }
}

let singleton: AuditService | null = null

export function getAuditService (): AuditService {
  if (!singleton) {
    singleton = new AuditService()
  }
  return singleton
}

export const auditService = getAuditService()

export function createAuditContextHelper (
  ctx: AuditHelperContextLike,
  service: AuditService = auditService
): AuditContextHelper {
  return {
    async record (input: AuditRecordInput): Promise<AuditEventRecord> {
      const als = getAuditContext()
      const user = ctx.user
      const rawUa = ctx.req?.headers?.['user-agent']
      const headerUa = Array.isArray(rawUa) ? rawUa[0] : rawUa

      const merged: AuditRecordInput = {
        ...input,
        actorType: input.actorType ?? (user ? 'USER' : als?.actorType),
        actorId: input.actorId !== undefined ? input.actorId : (user?.id ?? als?.actorId ?? null),
        actorEmail: input.actorEmail !== undefined ? input.actorEmail : (user?.email ?? als?.actorEmail ?? null),
        actorName: input.actorName !== undefined
          ? input.actorName
          : (user ? formatActorName(user) : (als?.actorName ?? null)),
        actorRole: input.actorRole !== undefined ? input.actorRole : (user?.role ?? als?.actorRole ?? null),
        ipAddress: input.ipAddress !== undefined ? input.ipAddress : (ctx.req?.ip ?? als?.ipAddress ?? null),
        userAgent: input.userAgent !== undefined ? input.userAgent : (headerUa ?? als?.userAgent ?? null),
        requestId: input.requestId !== undefined ? input.requestId : (ctx.requestId ?? als?.requestId ?? null)
      }

      const res = await service.record(merged)
      if (!input.tx) {
        ctx.auditRecorded = true
        markAuditRecorded()
      }
      return res
    }
  }
}
