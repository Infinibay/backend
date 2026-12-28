import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Prisma, PrismaClient } from '@prisma/client'

export interface VerifyAuditChainOptions {
  batchSize?: number
  anchorHash?: string | null
  archiveDir?: string
}

export interface VerifyAuditChainResult {
  ok: boolean
  checkedRows: number
  firstSeq: string | null
  lastSeq: string | null
  firstBrokenSeq: string | null
  reason?: string
}

interface AuditChainRow {
  seqText: string
  tsIso: string
  actorType: string
  actorId: string | null
  actorEmail: string | null
  action: string
  resourceType: string | null
  resourceId: string | null
  departmentId: string | null
  status: string
  summary: string
  changesText: string | null
  metadataText: string | null
  prevHash: string | null
  eventHash: string | null
}

function findArchiveAnchor (archiveDir: string, targetPrevHash: string): { matched: boolean, latestHash: string | null } {
  let entries: string[]
  try {
    entries = fs.readdirSync(archiveDir)
  } catch {
    return { matched: false, latestHash: null }
  }

  const manifests = entries
    .filter(name => /^audit-archive-.*\.manifest\.json$/.test(name))
    .sort((a, b) => b.localeCompare(a))

  let latestHash: string | null = null
  for (const filename of manifests) {
    try {
      const raw = fs.readFileSync(path.join(archiveDir, filename), 'utf8')
      const parsed = JSON.parse(raw) as { lastHash?: unknown }
      if (typeof parsed.lastHash === 'string' && parsed.lastHash.length > 0) {
        if (latestHash === null) latestHash = parsed.lastHash
        if (parsed.lastHash === targetPrevHash) return { matched: true, latestHash: parsed.lastHash }
      }
    } catch {
      // Ignore unreadable manifests
    }
  }
  return { matched: false, latestHash }
}

function computeCanonicalHash (row: AuditChainRow): string {
  const canonical = [
    row.seqText,
    row.tsIso,
    row.actorType,
    row.actorId ?? '',
    row.actorEmail ?? '',
    row.action,
    row.resourceType ?? '',
    row.resourceId ?? '',
    row.departmentId ?? '',
    row.status,
    row.summary ?? '',
    row.changesText ?? '',
    row.metadataText ?? '',
    row.prevHash ?? 'GENESIS'
  ].join('|')
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export async function verifyAuditChain (
  prisma: PrismaClient,
  options?: VerifyAuditChainOptions
): Promise<VerifyAuditChainResult> {
  const batchSize =
    options?.batchSize && Number.isFinite(options.batchSize) && options.batchSize > 0
      ? Math.floor(options.batchSize)
      : 5000
  const archiveDir =
    options?.archiveDir ?? process.env.AUDIT_ARCHIVE_DIR ?? '/opt/infinibay/audit-archives'

  let checkedRows = 0
  let firstSeq: string | null = null
  let lastSeq: string | null = null
  let expectedPrev: string | null = null
  let initialized = false

  while (true) {
    const whereClause: Prisma.Sql =
      lastSeq === null
        ? Prisma.empty
        : Prisma.sql`WHERE "seq" > CAST(${lastSeq} AS BIGINT)`

    const rows: AuditChainRow[] = await prisma.$queryRaw<AuditChainRow[]>(Prisma.sql`
      SELECT
        "seq"::text AS "seqText",
        to_char("timestamp" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "tsIso",
        "actorType"::text AS "actorType",
        "actorId",
        "actorEmail",
        "action",
        "resourceType",
        "resourceId",
        "departmentId",
        "status"::text AS "status",
        "summary",
        "changes"::text AS "changesText",
        "metadata"::text AS "metadataText",
        "prevHash",
        "eventHash"
      FROM "audit_events"
      ${whereClause}
      ORDER BY "seq" ASC
      LIMIT ${batchSize}
    `)

    if (rows.length === 0) break

    for (const row of rows) {
      if (!initialized) {
        initialized = true
        firstSeq = row.seqText
        if (options?.anchorHash !== undefined) {
          expectedPrev = options.anchorHash
        } else if (row.prevHash === null) {
          expectedPrev = null
        } else {
          const anchor = findArchiveAnchor(archiveDir, row.prevHash)
          if (anchor.matched) {
            expectedPrev = row.prevHash
          } else {
            return {
              ok: false,
              checkedRows,
              firstSeq,
              lastSeq: row.seqText,
              firstBrokenSeq: row.seqText,
              reason: anchor.latestHash !== null
                ? `First row prevHash (${row.prevHash}) does not match any archive manifest (latest: ${anchor.latestHash})`
                : `First row has non-null prevHash (${row.prevHash}) and no matching archive manifest was found in ${archiveDir}`
            }
          }
        }
      }

      if (row.prevHash !== expectedPrev) {
        return {
          ok: false,
          checkedRows,
          firstSeq,
          lastSeq: row.seqText,
          firstBrokenSeq: row.seqText,
          reason: `prevHash mismatch at seq ${row.seqText}: expected ${expectedPrev ?? 'GENESIS (null)'}, got ${row.prevHash ?? 'null'}`
        }
      }

      if (row.eventHash === null) {
        return {
          ok: false,
          checkedRows,
          firstSeq,
          lastSeq: row.seqText,
          firstBrokenSeq: row.seqText,
          reason: `Missing eventHash at seq ${row.seqText}`
        }
      }

      const computedHash = computeCanonicalHash(row)
      if (row.eventHash !== computedHash) {
        return {
          ok: false,
          checkedRows,
          firstSeq,
          lastSeq: row.seqText,
          firstBrokenSeq: row.seqText,
          reason: `eventHash mismatch at seq ${row.seqText}: expected ${computedHash}, got ${row.eventHash}`
        }
      }

      checkedRows += 1
      lastSeq = row.seqText
      expectedPrev = row.eventHash
    }

    if (rows.length < batchSize) break
  }

  return {
    ok: true,
    checkedRows,
    firstSeq,
    lastSeq,
    firstBrokenSeq: null
  }
}
