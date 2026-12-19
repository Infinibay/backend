import { Request, Response, Router } from 'express'
import { AuditEvent, AuditSeverity, AuditStatus, Prisma, PrismaClient } from '@prisma/client'
import logger from '@main/logger'
import { AUDIT_ACTIONS, formatActorName, getAuditContext, getAuditService, sanitizeAuditError } from '@main/audit'
import { AuditEventFilter, buildAuditWhere } from '@main/audit/queryBuilder'
import { PermissionService } from '@main/permissions'
import defaultPrisma from '@utils/database'
import { verifyRequestAuth } from '@utils/jwtAuth'

const debug = logger.child({ module: 'audit-export-route' })

const EXPORT_BATCH_SIZE = 1000
const DEFAULT_MAX_ROWS = 250000
const MAX_RANGE_DAYS = 366
const MAX_RANGE_MS = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000

const FORMULA_PREFIX_RE = /^[\s\t\r\n]*[=+\-@\t\r]/
const CSV_NEEDS_QUOTE_RE = /[",\n\r]/

const VALID_STATUSES = new Set<string>(['SUCCESS', 'FAILURE', 'DENIED'])
const VALID_SEVERITIES = new Set<string>(['INFO', 'WARNING', 'ERROR'])

const CSV_HEADER =
  'id,seq,timestamp,actorType,actorId,actorEmail,actorName,actorRole,ipAddress,userAgent,requestId,action,category,resourceType,resourceId,resourceName,departmentId,departmentName,status,severity,summary,errorMessage,changes,metadata,prevHash,eventHash\n'

interface ExportCursor {
  timestamp: Date
  id: string
}

/**
 * Escapes a single CSV cell value with CSV Formula Injection protection.
 *
 * - `null` / `undefined` → `''`
 * - `Date` → ISO string, `bigint` → decimal string, objects → JSON (BigInt-safe)
 * - Values starting with `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed with `'`
 * - Values containing `,`, `"`, `\n`, or `\r` are wrapped in `"` with internal `"` doubled
 */
export function escapeCsvCell (value: unknown): string {
  if (value === null || value === undefined) {
    return ''
  }

  let str: string
  if (typeof value === 'string') {
    str = value
  } else if (typeof value === 'bigint') {
    str = value.toString()
  } else if (value instanceof Date) {
    str = value.toISOString()
  } else if (typeof value === 'object') {
    str = JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'bigint' ? item.toString() : item
    )
  } else {
    str = String(value)
  }

  if (FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`
  }

  if (CSV_NEEDS_QUOTE_RE.test(str)) {
    str = `"${str.replace(/"/g, '""')}"`
  }

  return str
}

function pad2 (value: number): string {
  return String(value).padStart(2, '0')
}

function formatExportTimestamp (date: Date): string {
  const y = date.getUTCFullYear()
  const m = pad2(date.getUTCMonth() + 1)
  const d = pad2(date.getUTCDate())
  const hh = pad2(date.getUTCHours())
  const mm = pad2(date.getUTCMinutes())
  const ss = pad2(date.getUTCSeconds())
  return `${y}${m}${d}-${hh}${mm}${ss}`
}

function getSingleQueryParam (raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return getSingleQueryParam(raw[0])
  }
  return undefined
}

function getMultiQueryParam (raw: unknown): string[] {
  const rawItems = Array.isArray(raw) ? raw : (raw !== undefined ? [raw] : [])
  const result: string[] = []
  for (const item of rawItems) {
    if (typeof item !== 'string') continue
    for (const part of item.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length > 0) {
        result.push(trimmed)
      }
    }
  }
  return [...new Set(result)]
}

function headerToString (raw: string | string[] | undefined): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return headerToString(raw[0])
  }
  return null
}

function formatCsvRow (row: AuditEvent): string {
  const cells: unknown[] = [
    row.id,
    row.seq.toString(),
    row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp),
    row.actorType,
    row.actorId,
    row.actorEmail,
    row.actorName,
    row.actorRole,
    row.ipAddress,
    row.userAgent,
    row.requestId,
    row.action,
    row.category,
    row.resourceType,
    row.resourceId,
    row.resourceName,
    row.departmentId,
    row.departmentName,
    row.status,
    row.severity,
    row.summary,
    row.errorMessage,
    row.changes,
    row.metadata,
    row.prevHash,
    row.eventHash
  ]
  return `${cells.map(escapeCsvCell).join(',')}\n`
}

function formatNdjsonRow (row: AuditEvent): string {
  const payload = {
    ...row,
    seq: row.seq.toString(),
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp)
  }
  return `${JSON.stringify(payload, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item
  )}\n`
}

function waitForDrain (res: Response): Promise<boolean> {
  return new Promise((resolve) => {
    const onDrain = (): void => {
      cleanup()
      resolve(true)
    }
    const onClose = (): void => {
      cleanup()
      resolve(false)
    }
    const cleanup = (): void => {
      res.off('drain', onDrain)
      res.off('close', onClose)
      res.off('error', onClose)
    }
    res.once('drain', onDrain)
    res.once('close', onClose)
    res.once('error', onClose)
  })
}

async function writeWithBackpressure (
  res: Response,
  chunk: string,
  isClosed: () => boolean
): Promise<boolean> {
  if (isClosed()) {
    return false
  }
  if (!res.write(chunk, 'utf8')) {
    const drained = await waitForDrain(res)
    if (!drained) {
      return false
    }
  }
  return !isClosed()
}

export function createAuditExportRouter (prismaClient?: PrismaClient): Router {
  const router = Router()
  const prisma = prismaClient ?? defaultPrisma

  router.get('/', async (req: Request, res: Response): Promise<void> => {
    const { user } = await verifyRequestAuth(req, { method: 'fallback' })
    if (!user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    const actorName = formatActorName(user)
    const ipAddress = req.ip ?? null
    const userAgent = headerToString(req.headers['user-agent'])
    const requestId = (req as Request & { requestId?: string }).requestId ?? getAuditContext()?.requestId ?? null

    let streamingStarted = false
    let format: 'csv' | 'ndjson' = 'csv'
    let rowCount = 0
    let clientClosed = false
    const filters: Record<string, unknown> = {}

    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true
      }
    })
    res.on('error', (err: Error) => {
      clientClosed = true
      debug.debug('Audit export response stream error:', err.message)
    })
    const isClientClosed = (): boolean =>
      clientClosed || res.destroyed || res.writableEnded || req.destroyed

    try {
      const permSvc = new PermissionService(prisma)
      const grants = await permSvc.effectiveGrants(user.id)
      const scope = grants.get('audit:export')

      if (!scope) {
        await getAuditService().record({
          action: AUDIT_ACTIONS.AUDIT_EXPORTED,
          actorType: 'USER',
          actorId: user.id,
          actorEmail: user.email,
          actorName,
          actorRole: user.role,
          ipAddress,
          userAgent,
          requestId,
          resourceType: 'audit',
          status: 'DENIED',
          summary: 'Denied audit log export: missing audit:export permission',
          errorMessage: 'Missing audit:export permission',
          metadata: { requiredPermission: 'audit:export' },
          mode: 'sync'
        }).catch((err: unknown) => {
          debug.error('Failed to record denied audit export event:', err)
        })

        res.status(403).json({ error: 'Missing audit:export permission' })
        return
      }

      const rawFormat = getSingleQueryParam(req.query.format)?.toLowerCase()
      if (rawFormat !== 'csv' && rawFormat !== 'ndjson') {
        res.status(400).json({ error: 'format must be csv or ndjson' })
        return
      }
      format = rawFormat

      const rawFrom = getSingleQueryParam(req.query.from)
      const rawTo = getSingleQueryParam(req.query.to)

      let from: Date | undefined
      if (rawFrom !== undefined) {
        from = new Date(rawFrom)
        if (Number.isNaN(from.getTime())) {
          res.status(400).json({ error: 'Invalid from date' })
          return
        }
      }

      let to: Date | undefined
      if (rawTo !== undefined) {
        to = new Date(rawTo)
        if (Number.isNaN(to.getTime())) {
          res.status(400).json({ error: 'Invalid to date' })
          return
        }
      }

      if (from) {
        if (to && from.getTime() > to.getTime()) {
          res.status(400).json({ error: 'from must be before or equal to to' })
          return
        }
        const effectiveTo = to ?? new Date()
        if (effectiveTo.getTime() - from.getTime() > MAX_RANGE_MS) {
          res.status(400).json({ error: `Date range cannot exceed ${MAX_RANGE_DAYS} days` })
          return
        }
      }

      const actorId = getSingleQueryParam(req.query.actorId)
      const actorEmail = getSingleQueryParam(req.query.actorEmail)
      const action = getSingleQueryParam(req.query.action)
      const actions = getMultiQueryParam(req.query.actions)
      const category = getSingleQueryParam(req.query.category)
      const categories = getMultiQueryParam(req.query.categories)
      const resourceType = getSingleQueryParam(req.query.resourceType)
      const resourceId = getSingleQueryParam(req.query.resourceId)
      const departmentId = getSingleQueryParam(req.query.departmentId)
      const rawStatus = getSingleQueryParam(req.query.status)
      const rawStatuses = getMultiQueryParam(req.query.statuses)
      const rawSeverity = getSingleQueryParam(req.query.severity)
      const requestIdFilter = getSingleQueryParam(req.query.requestId)
      const search = getSingleQueryParam(req.query.search)

      const mergedStatuses = [
        ...(rawStatus ? [rawStatus.toUpperCase()] : []),
        ...rawStatuses.map((s) => s.toUpperCase())
      ]
      const uniqueStatuses = [...new Set(mergedStatuses)]
      for (const s of uniqueStatuses) {
        if (!VALID_STATUSES.has(s)) {
          res.status(400).json({ error: `Invalid status: ${s}` })
          return
        }
      }

      let severity: AuditSeverity | undefined
      if (rawSeverity !== undefined) {
        const normalized = rawSeverity.toUpperCase()
        if (!VALID_SEVERITIES.has(normalized)) {
          res.status(400).json({ error: `Invalid severity: ${rawSeverity}` })
          return
        }
        severity = normalized as AuditSeverity
      }

      const uniqueActions = [...new Set([...(action ? [action] : []), ...actions])]
      const uniqueCategories = [...new Set([...(category ? [category] : []), ...categories])]

      const auditFilter: AuditEventFilter = {}

      if (from) {
        auditFilter.from = from
        filters.from = from.toISOString()
      }
      if (to) {
        auditFilter.to = to
        filters.to = to.toISOString()
      }
      if (actorId) {
        auditFilter.actorId = actorId
        filters.actorId = actorId
      }
      if (actorEmail) {
        auditFilter.actorEmail = actorEmail
        filters.actorEmail = actorEmail
      }
      if (uniqueActions.length === 1) {
        auditFilter.action = uniqueActions[0]
        filters.action = uniqueActions[0]
      } else if (uniqueActions.length > 1) {
        auditFilter.actions = uniqueActions
        filters.actions = uniqueActions
      }
      if (uniqueCategories.length === 1) {
        auditFilter.category = uniqueCategories[0]
        filters.category = uniqueCategories[0]
      } else if (uniqueCategories.length > 1) {
        auditFilter.categories = uniqueCategories
        filters.categories = uniqueCategories
      }
      if (resourceType) {
        auditFilter.resourceType = resourceType
        filters.resourceType = resourceType
      }
      if (resourceId) {
        auditFilter.resourceId = resourceId
        filters.resourceId = resourceId
      }
      if (uniqueStatuses.length === 1) {
        auditFilter.status = uniqueStatuses[0] as AuditStatus
        filters.status = uniqueStatuses[0]
      } else if (uniqueStatuses.length > 1) {
        auditFilter.statuses = uniqueStatuses as AuditStatus[]
        filters.statuses = uniqueStatuses
      }
      if (severity) {
        auditFilter.severity = severity
        filters.severity = severity
      }
      if (requestIdFilter) {
        auditFilter.requestId = requestIdFilter
        filters.requestId = requestIdFilter
      }
      if (search) {
        auditFilter.search = search
        filters.search = search
      }
      if (departmentId) {
        auditFilter.departmentId = departmentId
        filters.departmentId = departmentId
      }

      const { where: baseWhere, empty: forceEmpty } = await buildAuditWhere(
        prisma,
        user.id,
        auditFilter,
        'audit:export',
        grants
      )

      const parsedMaxRows = Number(process.env.AUDIT_EXPORT_MAX_ROWS)
      const maxRows =
        Number.isFinite(parsedMaxRows) && parsedMaxRows > 0
          ? Math.floor(parsedMaxRows)
          : DEFAULT_MAX_ROWS

      const ext = format === 'csv' ? 'csv' : 'ndjson'
      const contentType =
        format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8'
      const filename = `infinibay-audit-${formatExportTimestamp(new Date())}.${ext}`

      res.setHeader('Content-Type', contentType)
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cache-Control', 'no-store')
      res.status(200)
      streamingStarted = true

      let canWrite = true

      if (format === 'csv') {
        canWrite = await writeWithBackpressure(res, CSV_HEADER, isClientClosed)
      }

      if (canWrite && !forceEmpty) {
        let cursor: ExportCursor | undefined

        while (rowCount < maxRows && !isClientClosed()) {
          const take = Math.min(EXPORT_BATCH_SIZE, maxRows - rowCount)
          const where: Prisma.AuditEventWhereInput = cursor
            ? {
              AND: [
                baseWhere,
                {
                  OR: [
                    { timestamp: { lt: cursor.timestamp } },
                    { AND: [{ timestamp: cursor.timestamp }, { id: { lt: cursor.id } }] }
                  ]
                }
              ]
            }
            : baseWhere
          const rows = await prisma.auditEvent.findMany({
            where,
            orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
            take
          })

          if (rows.length === 0) {
            break
          }

          const chunk = rows
            .map((row) => (format === 'csv' ? formatCsvRow(row) : formatNdjsonRow(row)))
            .join('')

          canWrite = await writeWithBackpressure(res, chunk, isClientClosed)
          if (!canWrite) {
            break
          }

          rowCount += rows.length
          const lastRow = rows[rows.length - 1]
          cursor = { timestamp: lastRow.timestamp, id: lastRow.id }

          if (rows.length < take) {
            break
          }
        }
      }

      const aborted = !canWrite || isClientClosed()
      if (!res.writableEnded && !res.destroyed) {
        res.end()
      }

      await getAuditService().record({
        action: AUDIT_ACTIONS.AUDIT_EXPORTED,
        actorType: 'USER',
        actorId: user.id,
        actorEmail: user.email,
        actorName,
        actorRole: user.role,
        ipAddress,
        userAgent,
        requestId,
        resourceType: 'audit',
        status: aborted ? 'FAILURE' : 'SUCCESS',
        summary: aborted
          ? `Aborted audit log export after ${rowCount} event(s) as ${format.toUpperCase()}`
          : `Exported ${rowCount} audit event(s) as ${format.toUpperCase()}`,
        metadata: { format, rowCount, filters, ...(aborted ? { aborted: true } : {}) },
        mode: 'sync'
      }).catch((err: unknown) => {
        debug.error('Failed to record audit.exported event:', err)
      })
    } catch (error: unknown) {
      debug.error('Failed to export audit events:', error)
      if (streamingStarted || res.headersSent) {
        await getAuditService().record({
          action: AUDIT_ACTIONS.AUDIT_EXPORTED,
          actorType: 'USER',
          actorId: user.id,
          actorEmail: user.email,
          actorName,
          actorRole: user.role,
          ipAddress,
          userAgent,
          requestId,
          resourceType: 'audit',
          status: 'FAILURE',
          summary: `Failed audit log export after ${rowCount} event(s) as ${format.toUpperCase()}`,
          errorMessage: sanitizeAuditError(error) ?? 'Failed to export audit events',
          metadata: { format, rowCount, filters },
          mode: 'sync'
        }).catch((err: unknown) => {
          debug.error('Failed to record failed audit.exported event:', err)
        })
      }
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to export audit events' })
      } else if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    }
  })

  return router
}

export default createAuditExportRouter()
