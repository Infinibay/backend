import logger from '@main/logger'
import express, { Express, Request, Response, NextFunction } from 'express'
import path from 'path'
import bodyParser from 'body-parser'
import cors, { CorsOptions } from 'cors'
import timeout from 'connect-timeout'
import { Server } from 'node:http'
import { v7 as uuidv7 } from 'uuid'
import { isValidRequestId, parseTrustProxy, runWithAuditContext } from '@main/audit'
import prisma from '@utils/database'
import { GpuPoolManager } from '@services/gpu/GpuPoolManager'
import { getInfiniGpuSessionManager } from '@services/console/InfiniGpuSessionManager'
import {
  appendInstallLog,
  getInstallLogs,
  parseIncomingInstallPayload,
  verifyInstallLogToken
} from '@services/installLogs/InstallLogService'
import { verifyRequestAuth } from '@utils/jwtAuth'
import vmShareRouter from '../routes/vmShare'
import { attachConsoleStreamServer } from '../routes/consoleStream'

// Constants
const ONE_HOUR_MS = 60 * 60 * 1000
// Global JSON/urlencoded body cap. Large ISO uploads stream to disk via multer
// (routes/isoUpload.ts) and never traverse body-parser, so this stays small to
// keep the memory-exhaustion surface bounded. Overridable via MAX_BODY_SIZE.
const BODY_LIMIT = process.env.MAX_BODY_SIZE || '25mb'

/**
 * Build the CORS origin/credentials policy from ALLOWED_ORIGINS, shared by the
 * global middleware and the /graphql mount so both enforce the same allowlist.
 * Security: never emit `origin: '*'` together with `credentials: true`, and in
 * production fail closed (deny cross-origin) when no allowlist is configured —
 * but never throw at boot.
 */
export const buildCorsOptions = (): CorsOptions => {
  const allowed = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  if (allowed.length > 0) {
    return { origin: allowed, credentials: true }
  }

  if (process.env.NODE_ENV === 'production') {
    logger.warn('⚠️ ALLOWED_ORIGINS is not set in production — denying all cross-origin requests. Set ALLOWED_ORIGINS to a comma-separated allowlist to enable browser clients.')
    return { origin: false, credentials: false }
  }

  // Non-production: reflect any origin for local dev tooling, but WITHOUT
  // credentials so we never ship the '*'+credentials combination.
  return { origin: true, credentials: false }
}

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const n = parseInt(raw ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * Returns true if an Express request targets a GraphQL `login` or `refreshToken`
 * mutation (single or batched payload). Must run after `bodyParser.json()`.
 */
export const isAuthGraphqlOperation = (body: unknown): boolean => {
  if (!body || typeof body !== 'object') {
    return false
  }
  const items = Array.isArray(body) ? body : [body]
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const opName = (item as { operationName?: unknown }).operationName
    if (typeof opName === 'string' && /^(login|refreshToken)$/i.test(opName.trim())) {
      return true
    }
    const query = (item as { query?: unknown }).query
    if (typeof query === 'string' && /\bmutation\b[\s\S]*\b(login|refreshToken)\s*(?:\(|\{)/i.test(query)) {
      return true
    }
  }
  return false
}

/**
 * Minimal in-house per-IP fixed-window rate limiter. Enabled by default in
 * production (opt-out via RATE_LIMIT_ENABLED === '0'), opt-in in development
 * (RATE_LIMIT_ENABLED === '1'), and ALWAYS disabled in tests. Generous,
 * env-tunable limits (default 300 req/min) avoid throttling normal SPA/GraphQL
 * usage. WebSocket upgrades never traverse Express middleware, so GraphQL
 * subscriptions are unaffected. This is a coarse flood/brute-force blunt
 * instrument, not a substitute for per-account lockout in the login resolver.
 */
const createRateLimiter = (): ((req: Request, res: Response, next: NextFunction) => void) => {
  const windowMs = parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000)
  const maxReq = parsePositiveInt(process.env.RATE_LIMIT_MAX, 300)
  const buckets = new Map<string, { count: number, resetAt: number }>()

  // Evict expired buckets so the map cannot grow unbounded under IP churn.
  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const [ip, b] of buckets) if (b.resetAt <= now) buckets.delete(ip)
  }, windowMs)
  sweeper.unref?.()

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown'
    const now = Date.now()
    let bucket = buckets.get(ip)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs }
      buckets.set(ip, bucket)
    }
    bucket.count++
    if (bucket.count > maxReq) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)))
      res.status(429).json({ error: 'Too many requests' })
      return
    }
    next()
  }
}

/**
 * Stricter per-IP fixed-window rate limiter specifically for GraphQL `login`
 * and `refreshToken` mutations (default 20 requests per 15 minutes per IP,
 * tunable via AUTH_RATE_LIMIT_MAX and AUTH_RATE_LIMIT_WINDOW_MS).
 */
export const createAuthRateLimiter = (): ((req: Request, res: Response, next: NextFunction) => void) => {
  const windowMs = parsePositiveInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000)
  const maxReq = parsePositiveInt(process.env.AUTH_RATE_LIMIT_MAX, 20)
  const buckets = new Map<string, { count: number, resetAt: number }>()

  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const [ip, b] of buckets) if (b.resetAt <= now) buckets.delete(ip)
  }, windowMs)
  sweeper.unref?.()

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'POST' || !isAuthGraphqlOperation(req.body)) {
      next()
      return
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown'
    const now = Date.now()
    let bucket = buckets.get(ip)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs }
      buckets.set(ip, bucket)
    }
    bucket.count++
    if (bucket.count > maxReq) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)))
      res.status(429).json({
        error: 'Too many authentication requests, try again later',
        errors: [
          {
            message: 'Too many authentication requests, try again later',
            extensions: { code: 'TOO_MANY_REQUESTS' }
          }
        ]
      })
      return
    }
    next()
  }
}

export const configureServer = (app: Express, httpServer: Server): void => {
  // Configure socket timeouts and logging
  configureSocketHandling(httpServer)

  // Attach WebCodecs console stream WebSocket relay (/api/machines/:id/stream)
  attachConsoleStreamServer(httpServer)

  // Configure express middleware
  configureMiddleware(app)
}

const configureSocketHandling = (httpServer: Server): void => {
  httpServer.on('connection', (socket) => {
    socket.setTimeout(ONE_HOUR_MS)
    logger.info(`[${new Date().toISOString()}] New connection established - Remote Address: ${socket.remoteAddress}`)

    socket.on('error', (error) => {
      logger.error(`[${new Date().toISOString()}] Socket error from ${socket.remoteAddress}:`, error)
    })

    socket.on('close', (hadError) => {
      logger.info(`[${new Date().toISOString()}] Connection closed from ${socket.remoteAddress} ${hadError ? 'due to error' : 'normally'}`)
    })

    socket.on('timeout', () => {
      logger.info(`[${new Date().toISOString()}] Connection timeout from ${socket.remoteAddress}`)
      socket.end()
    })
  })

  httpServer.on('error', (error) => {
    logger.error(`[${new Date().toISOString()}] Server error:`, error)
  })

  httpServer.on('clientError', (error, socket) => {
    logger.error(`[${new Date().toISOString()}] Client error:`, error)
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })
}

export const securityHeadersMiddleware = (req: Request, res: Response, next: NextFunction): void => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('X-XSS-Protection', '1; mode=block')

  const forwardedProto = req.headers['x-forwarded-proto']
  const isHttps = req.secure ||
    (typeof forwardedProto === 'string' && forwardedProto.split(',')[0].trim().toLowerCase() === 'https')
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }

  next()
}

const configureMiddleware = (app: Express): void => {
  app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY))

  // Hide Express framework fingerprint and attach baseline security headers
  app.disable('x-powered-by')

  // Propagate or generate correlation ID and initialize AsyncLocalStorage audit context
  app.use((req: Request, res: Response, next: NextFunction): void => {
    const rawHeader = req.headers['x-request-id']
    const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
    const requestId = isValidRequestId(candidate) ? candidate : uuidv7()
    res.setHeader('x-request-id', requestId)
    ;(req as Request & { requestId?: string }).requestId = requestId
    runWithAuditContext(
      {
        requestId,
        ipAddress: req.ip || req.socket?.remoteAddress || null,
        userAgent: req.get('user-agent') || null
      },
      () => next()
    )
  })

  app.use(securityHeadersMiddleware)

  // Configure CORS first (origin/credentials policy centralized in buildCorsOptions)
  app.use(cors({
    ...buildCorsOptions(),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Install-Token', 'X-Request-Id'],
    exposedHeaders: ['Content-Length', 'Content-Range', 'Content-Disposition', 'X-Request-Id'],
    maxAge: ONE_HOUR_MS / 1000 // Convert to seconds for CORS
  }))

  // Per-IP rate limiting: enabled by default in production (opt-out with
  // RATE_LIMIT_ENABLED=0), opt-in in non-production (RATE_LIMIT_ENABLED=1),
  // and always disabled when NODE_ENV === 'test'.
  const isRateLimitEnabled =
    process.env.NODE_ENV !== 'test' &&
    (process.env.NODE_ENV === 'production'
      ? process.env.RATE_LIMIT_ENABLED !== '0'
      : process.env.RATE_LIMIT_ENABLED === '1')

  if (isRateLimitEnabled) {
    app.use(createRateLimiter())
    logger.info('🛡️ Per-IP rate limiting enabled')
  }

  // Configure static file serving from public directory
  const publicPath = path.resolve(process.cwd(), 'public')
  app.use(express.static(publicPath, {
    maxAge: '7d', // Cache static files for 7 days (immutable assets)
    index: false, // Prevent directory listing
    dotfiles: 'ignore' // Ignore dotfiles for security
  }))
  logger.info(`[${new Date().toISOString()}] Static file serving configured: ${publicPath}`)

  // Body parsers buffer the whole request in memory before parsing, so keep the
  // cap small; large ISO uploads use the streaming multer disk-storage router.
  app.use(bodyParser.json({ limit: BODY_LIMIT }))
  app.use(bodyParser.urlencoded({ limit: BODY_LIMIT, extended: true }))

  // Stricter per-IP rate limiting for GraphQL auth mutations (login / refreshToken).
  // Registered after bodyParser.json() so the GraphQL payload is inspectable.
  if (isRateLimitEnabled) {
    app.use('/graphql', createAuthRateLimiter())
    logger.info('🛡️ Strict per-IP auth rate limiting enabled on /graphql')
  }

  // Lightweight InfiniGPU health and ephemeral session ticket verification routes
  app.get('/infinigpu/health', async (_req: Request, res: Response) => {
    try {
      const poolManager = new GpuPoolManager(prisma)
      const telemetry = await poolManager.getGpuTelemetry()
      res.status(200).json({
        enabled: telemetry.enabled,
        driDir: telemetry.driDir,
        totalVramMb: telemetry.totalVramMb,
        totalUsableVramMb: telemetry.totalUsableVramMb,
        totalReservedMinVramMb: telemetry.totalReservedMinVramMb,
        totalBurstFreeVramMb: telemetry.totalBurstFreeVramMb,
        gpus: telemetry.gpus,
        activeSessions: getInfiniGpuSessionManager().getActiveSessionCount()
      })
    } catch (error) {
      logger.error('Failed to collect InfiniGPU health status:', error)
      res.status(500).json({ error: 'Failed to query InfiniGPU health' })
    }
  })

  app.get('/infinigpu/session/:ticket', (req: Request, res: Response) => {
    const rawTicket = req.params.ticket
    const ticket = Array.isArray(rawTicket) ? rawTicket[0] : rawTicket
    if (!ticket) {
      res.status(404).json({ error: 'Session ticket missing' })
      return
    }
    const verified = getInfiniGpuSessionManager().verifyTicket(ticket)
    if (!verified) {
      res.status(401).json({ error: 'Invalid or expired InfiniGPU session ticket' })
      return
    }
    res.status(200).json({
      machineId: verified.machineId,
      renderNode: verified.renderNode,
      protocol: verified.protocol,
      expiresAt: verified.expiresAt,
      fallbackSpiceAvailable: verified.fallbackSpiceAvailable
    })
  })

  // VM installation log ingestion (authenticated via per-VM HMAC token in header or query)
  app.post('/api/install-logs/:machineId', async (req: Request, res: Response) => {
    const rawMachineId = req.params.machineId
    const machineId = Array.isArray(rawMachineId) ? rawMachineId[0] : rawMachineId
    const headerToken = req.header('x-install-token')
    const queryToken = typeof req.query.token === 'string' ? req.query.token : ''
    const token = (headerToken || queryToken || '').trim()

    if (!machineId || !verifyInstallLogToken(machineId, token)) {
      res.status(401).json({ error: 'Invalid or expired install log token' })
      return
    }

    try {
      const parsed = parseIncomingInstallPayload(req.body, 'guest')
      await appendInstallLog({
        machineId,
        phase: parsed.phase,
        level: parsed.level,
        source: parsed.source,
        message: parsed.message
      })
      res.status(201).json({ ok: true })
    } catch (error) {
      logger.error(`Failed to ingest install log for machine ${machineId}:`, error)
      res.status(500).json({ error: 'Failed to record installation log' })
    }
  })

  // VM installation log retrieval (authenticated via Bearer JWT or HttpOnly access cookie)
  app.get('/api/install-logs/:machineId', async (req: Request, res: Response) => {
    const rawMachineId = req.params.machineId
    const machineId = Array.isArray(rawMachineId) ? rawMachineId[0] : rawMachineId
    if (!machineId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    const { user } = await verifyRequestAuth(req, { method: 'fallback' })
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    try {
      const rawLimit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 500
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 500
      const logs = await getInstallLogs(machineId, limit)
      res.status(200).json({ logs })
    } catch (error) {
      logger.error(`Failed to fetch install logs for machine ${machineId}:`, error)
      res.status(500).json({ error: 'Failed to fetch installation logs' })
    }
  })

  // Authenticated per-VM Department Shared Drive & InfiniGPU Client Share route
  app.use('/api/vm-share', vmShareRouter)

  // Add global timeout middleware
  app.use(timeout(ONE_HOUR_MS))

  // Add global error handler for timeouts
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (err.name === 'TimeoutError') {
      res.status(408).json({ error: 'Request timeout' })
    } else {
      next(err)
    }
  })
}
