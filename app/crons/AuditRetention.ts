import crypto from 'crypto'
import { once } from 'events'
import fs from 'fs'
import path from 'path'
import { PassThrough } from 'stream'
import { pipeline } from 'stream/promises'
import zlib from 'zlib'
import logger from '@main/logger'
import { AUDIT_ACTIONS, getAuditService } from '@main/audit'
import { AuditEvent, PrismaClient } from '@prisma/client'
import { CronJob } from 'cron'

const debug = logger.child({ module: 'AuditRetentionJob' })

const DEFAULT_RETENTION_DAYS = 365
const MIN_RETENTION_DAYS = 30
const DEFAULT_ARCHIVE_DIR = '/opt/infinibay/audit-archives'
const ARCHIVE_BATCH_SIZE = 5000
const PURGE_BATCH_SIZE = 10000
const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface AuditRetentionOptions {
  retentionDays?: number
  archiveDir?: string
  archiveEnabled?: boolean
  cutoffDate?: Date
}

export interface AuditArchiveManifest {
  version: 1
  archiveFile: string
  rowCount: number
  firstSeq: string | null
  lastSeq: string | null
  firstHash: string | null
  lastHash: string | null
  cutoffIso: string
  createdAtIso: string
  sha256: string
}

export interface AuditRetentionResult {
  archivedCount: number
  deletedCount: number
  archiveFile?: string
  manifestFile?: string
  sha256?: string
  cutoffIso?: string
  skipped?: boolean
}

function pad2 (value: number): string {
  return String(value).padStart(2, '0')
}

function formatDateUtc (date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

function formatTimeUtc (date: Date): string {
  return `${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}`
}

function parsePositiveInt (raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseBooleanEnv (raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  return fallback
}

async function fileExists (filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK)
    return true
  } catch {
    return false
  }
}

async function resolveArchiveBaseName (archiveDir: string, now: Date): Promise<string> {
  const datePart = formatDateUtc(now)
  const initial = `audit-archive-${datePart}`
  if (!(await fileExists(path.join(archiveDir, `${initial}.ndjson.gz`)))) {
    return initial
  }

  const withTime = `${initial}-${formatTimeUtc(now)}`
  if (!(await fileExists(path.join(archiveDir, `${withTime}.ndjson.gz`)))) {
    return withTime
  }

  const ms = String(now.getUTCMilliseconds()).padStart(3, '0')
  let counter = 0
  while (counter < 1000) {
    const suffix = counter === 0 ? `${ms}` : `${ms}-${counter}`
    const candidate = `${withTime}-${suffix}`
    if (!(await fileExists(path.join(archiveDir, `${candidate}.ndjson.gz`)))) {
      return candidate
    }
    counter += 1
  }

  return `${withTime}-${crypto.randomBytes(4).toString('hex')}`
}

function serializeAuditRow (row: AuditEvent): string {
  const payload = {
    ...row,
    seq: row.seq.toString(),
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp)
  }
  return JSON.stringify(payload, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value
  )
}

/**
 * Daily retention & archiving cron job for `audit_events`.
 *
 * Runs at 03:15 UTC:
 * 1. Streams rows older than `cutoff` (ordered by `seq ASC`) into a gzipped NDJSON archive
 *    while computing its SHA-256 digest.
 * 2. Writes a matching `.manifest.json` anchor file (for `verify-audit-chain.ts`) and chmods
 *    both files to `0440`.
 * 3. Deletes purged rows in batches of 10,000 inside transactions that enable the
 *    transaction-local `infinibay.audit_purge_allowed` setting.
 * 4. Records an `audit.archive_completed` meta-audit event.
 */
export class AuditRetentionJob {
  private readonly job: CronJob
  private readonly prisma: PrismaClient
  private isRunning = false

  constructor (prisma: PrismaClient) {
    this.prisma = prisma
    this.job = new CronJob(
      '15 3 * * *',
      () => {
        this.run().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          debug.error(`AuditRetentionJob failed: ${message}`)
          logger.error('AuditRetentionJob error:', error)
        })
      },
      null,
      false,
      'UTC'
    )
  }

  start (): void {
    if (!this.job.isActive) {
      debug.debug('Starting AuditRetentionJob cron (03:15 UTC daily)')
      this.job.start()
    }
  }

  stop (): void {
    if (this.job.isActive) {
      debug.debug('Stopping AuditRetentionJob cron')
      this.job.stop()
    }
  }

  async run (overrideOptions?: AuditRetentionOptions): Promise<AuditRetentionResult> {
    if (this.isRunning) {
      debug.warn('AuditRetentionJob already running, skipping this cycle')
      return { archivedCount: 0, deletedCount: 0, skipped: true }
    }

    this.isRunning = true
    try {
      const now = new Date()
      const { cutoff, archiveEnabled, archiveDir } = await this.resolveConfig(now, overrideOptions)
      const cutoffIso = cutoff.toISOString()

      const maxEligibleSeq = await this.resolveMaxEligibleSeq(cutoff)
      if (maxEligibleSeq === null || maxEligibleSeq <= BigInt(0)) {
        debug.debug(`No contiguous audit event prefix older than ${cutoffIso}; skipping archive and purge`)
        return { archivedCount: 0, deletedCount: 0 }
      }

      let archivedCount = 0
      let archiveFile: string | undefined
      let manifestFile: string | undefined
      let sha256: string | undefined
      let purgeUpperSeq = maxEligibleSeq

      if (archiveEnabled) {
        const archiveResult = await this.archiveExpiredRows(maxEligibleSeq, cutoffIso, archiveDir, now)
        if (!archiveResult) {
          debug.debug(`No audit events older than ${cutoffIso}; skipping archive and purge`)
          return { archivedCount: 0, deletedCount: 0 }
        }
        archivedCount = archiveResult.rowCount
        archiveFile = archiveResult.archiveFile
        manifestFile = archiveResult.manifestFile
        sha256 = archiveResult.sha256
        purgeUpperSeq = archiveResult.lastSeq
      }

      const deletedCount = await this.purgeExpiredRows(purgeUpperSeq)

      if (archivedCount === 0 && deletedCount === 0) {
        debug.debug(`No audit events older than ${cutoffIso} to purge`)
        return { archivedCount: 0, deletedCount: 0 }
      }

      const summary = archiveFile
        ? `Archived ${archivedCount} and purged ${deletedCount} audit event(s) older than ${cutoffIso} (${archiveFile})`
        : `Purged ${deletedCount} audit event(s) older than ${cutoffIso} (archiving disabled)`

      try {
        await getAuditService().record({
          action: AUDIT_ACTIONS.AUDIT_ARCHIVE_COMPLETED,
          actorType: 'SYSTEM',
          status: 'SUCCESS',
          resourceType: 'audit',
          summary,
          metadata: {
            rowCount: archivedCount,
            deletedCount,
            archiveFile: archiveFile ?? null,
            sha256: sha256 ?? null,
            cutoffIso
          },
          mode: 'sync'
        })
      } catch (metaError: unknown) {
        const message = metaError instanceof Error ? metaError.message : String(metaError)
        logger.error(`Failed to record audit.archive_completed meta-event: ${message}`, metaError)
      }

      logger.info(`AuditRetentionJob completed: ${summary}`)

      return {
        archivedCount,
        deletedCount,
        ...(archiveFile !== undefined && { archiveFile }),
        ...(manifestFile !== undefined && { manifestFile }),
        ...(sha256 !== undefined && { sha256 }),
        cutoffIso
      }
    } finally {
      this.isRunning = false
    }
  }

  private async resolveConfig (
    now: Date,
    overrideOptions?: AuditRetentionOptions
  ): Promise<{ cutoff: Date, archiveEnabled: boolean, archiveDir: string }> {
    const needsSettings =
      (overrideOptions?.cutoffDate === undefined && overrideOptions?.retentionDays === undefined) ||
      overrideOptions?.archiveEnabled === undefined

    const settings = needsSettings
      ? await this.prisma.appSettings.findFirst({
        select: {
          auditRetentionDays: true,
          auditArchiveEnabled: true
        }
      })
      : null

    let cutoff: Date
    if (overrideOptions?.cutoffDate !== undefined) {
      cutoff = new Date(overrideOptions.cutoffDate.getTime())
    } else if (overrideOptions?.retentionDays !== undefined) {
      const days = Math.max(0, overrideOptions.retentionDays)
      cutoff = new Date(now.getTime() - days * MS_PER_DAY)
    } else {
      const envDays = parsePositiveInt(process.env.AUDIT_RETENTION_DAYS, DEFAULT_RETENTION_DAYS)
      const configuredDays = settings?.auditRetentionDays ?? envDays
      const retentionDays = Math.max(MIN_RETENTION_DAYS, configuredDays)
      cutoff = new Date(now.getTime() - retentionDays * MS_PER_DAY)
    }

    const archiveEnabled =
      overrideOptions?.archiveEnabled ??
      settings?.auditArchiveEnabled ??
      parseBooleanEnv(process.env.AUDIT_ARCHIVE_ENABLED, true)

    const envArchiveDir = process.env.AUDIT_ARCHIVE_DIR?.trim()
    const archiveDir =
      overrideOptions?.archiveDir ??
      (envArchiveDir && envArchiveDir.length > 0 ? envArchiveDir : DEFAULT_ARCHIVE_DIR)

    return { cutoff, archiveEnabled, archiveDir }
  }

  private async resolveMaxEligibleSeq (cutoff: Date): Promise<bigint | null> {
    const rows = await this.prisma.$queryRaw<Array<{ minRetainedSeq: string | null, maxSeq: string | null }>>`
      SELECT
        MIN("seq") FILTER (WHERE "timestamp" >= ${cutoff})::text AS "minRetainedSeq",
        MAX("seq")::text AS "maxSeq"
      FROM "audit_events"
    `
    const row = rows[0]
    if (row?.minRetainedSeq != null) {
      const candidate = BigInt(row.minRetainedSeq) - BigInt(1)
      return candidate > BigInt(0) ? candidate : null
    }
    if (row?.maxSeq != null) {
      const candidate = BigInt(row.maxSeq)
      return candidate > BigInt(0) ? candidate : null
    }
    return null
  }

  private async fetchBatch (maxEligibleSeq: bigint, lastSeq: bigint | undefined): Promise<AuditEvent[]> {
    return this.prisma.auditEvent.findMany({
      where: lastSeq !== undefined
        ? { seq: { gt: lastSeq, lte: maxEligibleSeq } }
        : { seq: { lte: maxEligibleSeq } },
      orderBy: { seq: 'asc' },
      take: ARCHIVE_BATCH_SIZE
    })
  }

  private async archiveExpiredRows (
    maxEligibleSeq: bigint,
    cutoffIso: string,
    archiveDir: string,
    now: Date
  ): Promise<{ rowCount: number, lastSeq: bigint, archiveFile: string, manifestFile: string, sha256: string } | null> {
    let batch = await this.fetchBatch(maxEligibleSeq, undefined)
    if (batch.length === 0) {
      return null
    }

    await fs.promises.mkdir(archiveDir, { recursive: true })

    const baseName = await resolveArchiveBaseName(archiveDir, now)
    const archiveFile = `${baseName}.ndjson.gz`
    const manifestFile = `${baseName}.manifest.json`
    const archivePath = path.join(archiveDir, archiveFile)
    const manifestPath = path.join(archiveDir, manifestFile)

    const hash = crypto.createHash('sha256')
    const hasher = new PassThrough()
    hasher.on('data', (chunk: Buffer) => {
      hash.update(chunk)
    })

    const gzip = zlib.createGzip()
    const out = fs.createWriteStream(archivePath, { flags: 'wx' })

    let streamError: unknown = null
    const pipelinePromise = pipeline(gzip, hasher, out).catch((err: unknown) => {
      streamError = err
    })

    let rowCount = 0
    let firstSeq: string | null = null
    let lastSeq: string | null = null
    let firstHash: string | null = null
    let lastHash: string | null = null
    let cursorSeq: bigint | undefined

    try {
      while (batch.length > 0) {
        if (streamError) {
          throw streamError
        }

        const lines: string[] = []
        for (const row of batch) {
          const seqStr = row.seq.toString()
          if (firstSeq === null) {
            firstSeq = seqStr
            firstHash = row.eventHash
          }
          lastSeq = seqStr
          lastHash = row.eventHash
          rowCount += 1
          lines.push(serializeAuditRow(row))
        }

        const chunk = `${lines.join('\n')}\n`
        if (!gzip.write(chunk, 'utf8')) {
          await once(gzip, 'drain')
        }

        cursorSeq = batch[batch.length - 1].seq
        if (batch.length < ARCHIVE_BATCH_SIZE) {
          break
        }

        batch = await this.fetchBatch(maxEligibleSeq, cursorSeq)
      }

      gzip.end()
      await pipelinePromise

      if (streamError) {
        throw streamError
      }
    } catch (error) {
      gzip.destroy()
      await pipelinePromise
      await fs.promises.unlink(archivePath).catch(() => {})
      throw error
    }

    const sha256 = hash.digest('hex')
    const manifest: AuditArchiveManifest = {
      version: 1,
      archiveFile,
      rowCount,
      firstSeq,
      lastSeq,
      firstHash,
      lastHash,
      cutoffIso,
      createdAtIso: new Date().toISOString(),
      sha256
    }

    const manifestTmpPath = `${manifestPath}.tmp`
    try {
      await fs.promises.writeFile(manifestTmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      await fs.promises.rename(manifestTmpPath, manifestPath)
    } catch (error) {
      await fs.promises.unlink(manifestTmpPath).catch(() => {})
      await fs.promises.unlink(archivePath).catch(() => {})
      throw error
    }
    await fs.promises.chmod(archivePath, 0o440).catch(() => {})
    await fs.promises.chmod(manifestPath, 0o440).catch(() => {})

    return { rowCount, lastSeq: cursorSeq ?? maxEligibleSeq, archiveFile, manifestFile, sha256 }
  }

  private async purgeExpiredRows (maxSeq: bigint): Promise<number> {
    let deletedCount = 0
    const maxSeqStr = maxSeq.toString()

    while (true) {
      const deleted = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('infinibay.audit_purge_allowed', 'true', true)`
        const count = await tx.$executeRaw`
          DELETE FROM "audit_events"
          WHERE "id" IN (
            SELECT "id" FROM "audit_events"
            WHERE "seq" <= CAST(${maxSeqStr} AS BIGINT)
            ORDER BY "seq" ASC
            LIMIT 10000
          )
        `
        return Number(count)
      })

      deletedCount += deleted
      if (deleted < PURGE_BATCH_SIZE) {
        break
      }
    }

    return deletedCount
  }
}

export default AuditRetentionJob
