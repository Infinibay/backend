import { Router, type Request, type Response } from 'express'
import logger from '@main/logger'
import prisma from '@utils/database'
import { verifyRequestAuth } from '@utils/jwtAuth'
import { PermissionService, toScopeInstance } from '@main/permissions'
import {
  DiagnosticBundleService,
  DiagnosticCanaryBlockedError,
  DiagnosticPayloadTooLargeError,
  DiagnosticRateLimitError,
  DiagnosticUploadTokenExpiredError,
  DiagnosticUploadTokenNotFoundError,
  DiagnosticValidationError,
  getDiagnosticBundleService
} from '@services/diagnostics/DiagnosticBundleService'
import { getGuestDiagScript, type GuestDiagOs } from '@services/diagnostics/guestDiagScripts'
import type { DiagnosticVmContext } from '@services/diagnostics/types'
import {
  getVirtioSocketWatcherServiceOrNull,
  type VirtioSocketWatcherService
} from '@services/VirtioSocketWatcherService'

const debug = logger.child({ module: 'diagnostics-route' })

const GUEST_DIAG_HYPERBUS_TIMEOUT_MS = 10_000

export type DiagnosticsWatcherLike = Pick<
  VirtioSocketWatcherService,
  'isVmConnected' | 'sendMaintenancePowerShellScript' | 'sendUnsafeCommand'
>

export interface DiagnosticsRouterDeps {
  watcherProvider?: () => DiagnosticsWatcherLike | null
}

function isLoopbackHostname (hostname: string): boolean {
  const h = hostname.trim().toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

function resolveRequestOrigin (req: Request, guestGatewayIp?: string | null): string {
  const safeOriginPattern = /^https?:\/\/[a-zA-Z0-9._:[\]-]+$/
  const backendPort = process.env.PORT ?? '4000'
  const guestGatewayOrigin =
    guestGatewayIp && /^[0-9.]+$/.test(guestGatewayIp.trim())
      ? `http://${guestGatewayIp.trim()}:${backendPort}`
      : null

  const normalizeOrigin = (candidate: string | undefined): string | null => {
    if (!candidate) return null
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      // Inside a guest VM, localhost/127.0.0.1 points to the VM itself — prefer the VM's bridge gateway!
      if (isLoopbackHostname(parsed.hostname) && guestGatewayOrigin) {
        return guestGatewayOrigin
      }
      const origin = parsed.origin
      if (!safeOriginPattern.test(origin)) return null
      return origin
    } catch {
      return null
    }
  }

  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined
  const fromOriginHeader = normalizeOrigin(originHeader)
  if (fromOriginHeader) return fromOriginHeader

  const fwdProtoRaw = req.headers['x-forwarded-proto']
  const proto = typeof fwdProtoRaw === 'string' && fwdProtoRaw.trim()
    ? (fwdProtoRaw.split(',')[0].trim().toLowerCase() === 'https' ? 'https' : 'http')
    : (req.secure ? 'https' : 'http')

  const fwdHostRaw = req.headers['x-forwarded-host']
  const host = typeof fwdHostRaw === 'string' && fwdHostRaw.trim()
    ? fwdHostRaw.split(',')[0].trim()
    : (typeof req.headers.host === 'string' ? req.headers.host.trim() : '')

  const fromHost = host ? normalizeOrigin(`${proto}://${host}`) : null
  if (fromHost) return fromHost

  const fallbackPort = process.env.PORT ?? '4000'
  return `http://127.0.0.1:${fallbackPort}`
}

function parseGuestDiagJsonFromOutput (
  stdout: string | undefined,
  data: unknown
): Record<string, unknown> | null {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>
    if ('checks' in obj || 'os' in obj || 'schema_version' in obj) {
      return obj
    }
  }

  const candidates: string[] = []
  if (typeof stdout === 'string' && stdout.trim()) candidates.push(stdout)
  if (typeof data === 'string' && data.trim()) candidates.push(data)

  for (const raw of candidates) {
    const trimmed = raw.trim()
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Attempt to extract the JSON object between the first '{' and last '}'
      const firstBrace = trimmed.indexOf('{')
      const lastBrace = trimmed.lastIndexOf('}')
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          const slice = trimmed.slice(firstBrace, lastBrace + 1)
          const parsed = JSON.parse(slice) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>
          }
        } catch {
          // ignore
        }
      }
    }
  }

  return null
}

function extractParam (raw: string | string[] | undefined): string {
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? ''
}

async function loadAuthorizedVm (
  req: Request,
  res: Response,
  vmId: string
): Promise<{ userId: string; vm: DiagnosticVmContext; gatewayIp: string | null } | null> {
  const { user } = await verifyRequestAuth(req, { method: 'fallback' })
  if (!user) {
    res.status(401).json({ error: 'Unauthorized' })
    return null
  }

  const permissionService = new PermissionService(prisma)
  const grants = await permissionService.effectiveGrants(user.id)

  const machine = await prisma.machine.findFirst({
    where: { id: vmId },
    include: {
      configuration: true,
      node: true,
      user: true,
      department: true
    }
  })

  if (!machine) {
    const canAnyView = await permissionService.can(user.id, 'vm:view', null, grants, 'ANY')
    const canAnyConsole = await permissionService.can(user.id, 'vm:console', null, grants, 'ANY')
    const hasAny = canAnyView || canAnyConsole
    res.status(hasAny ? 404 : 403).json({
      error: hasAny ? 'Machine not found' : 'Not authorized: requires vm:view or vm:console'
    })
    return null
  }

  const scope = toScopeInstance(machine)
  const canView = await permissionService.can(user.id, 'vm:view', scope, grants)
  const canConsole = canView ? true : await permissionService.can(user.id, 'vm:console', scope, grants)

  if (!canView && !canConsole) {
    res.status(403).json({ error: 'Not authorized: requires vm:view or vm:console' })
    return null
  }

  const ownerName = machine.user
    ? `${machine.user.firstName ?? ''} ${machine.user.lastName ?? ''}`.trim() || null
    : null

  const vmCtx: DiagnosticVmContext = {
    vmId: machine.id,
    vmName: machine.name,
    internalName: machine.internalName,
    status: machine.status,
    os: machine.os,
    cpuCores: machine.cpuCores,
    ramGB: machine.ramGB,
    diskSizeGB: machine.diskSizeGB,
    userId: machine.userId ?? null,
    ownerEmail: machine.user?.email ?? null,
    ownerName,
    nodeId: machine.nodeId ?? null,
    nodeName: machine.node?.name ?? null,
    departmentId: machine.departmentId ?? null,
    departmentName: machine.department?.name ?? null,
    configuration: machine.configuration
      ? {
          graphicProtocol: machine.configuration.graphicProtocol,
          graphicPort: machine.configuration.graphicPort,
          gpuMode: machine.configuration.gpuMode,
          gpuRenderNode: machine.configuration.gpuRenderNode,
          gpuVramMinMb: machine.configuration.gpuVramMinMb,
          gpuVramMaxMb: machine.configuration.gpuVramMaxMb,
          qmpSocketPath: machine.configuration.qmpSocketPath,
          qemuPid: machine.configuration.qemuPid,
          setupComplete: machine.configuration.setupComplete,
          secureboot: machine.configuration.secureboot,
          uefiFirmware: machine.configuration.uefiFirmware,
          enableAudio: machine.configuration.enableAudio,
          enableUsbTablet: machine.configuration.enableUsbTablet
        }
      : null
  }

  return { userId: user.id, vm: vmCtx, gatewayIp: machine.department?.gatewayIP ?? null }
}

async function authorizeBundleAccess (
  req: Request,
  res: Response,
  bundleCreatorUserId: string,
  bundleVmId: string
): Promise<boolean> {
  const { user } = await verifyRequestAuth(req, { method: 'fallback' })
  if (!user) {
    res.status(401).json({ error: 'Unauthorized' })
    return false
  }

  if (user.id === bundleCreatorUserId) {
    return true
  }

  // Allow admins / operators with vm:view on the bundle's VM
  const permissionService = new PermissionService(prisma)
  const grants = await permissionService.effectiveGrants(user.id)
  const machine = await prisma.machine.findFirst({ where: { id: bundleVmId } })
  const scope = machine ? toScopeInstance(machine) : null
  const allowed = await permissionService.can(user.id, 'vm:view', scope, grants, 'ANY')
  if (!allowed) {
    res.status(403).json({ error: 'Not authorized to access this diagnostic bundle' })
    return false
  }
  return true
}

export function createDiagnosticsRouter (
  serviceProvider: () => DiagnosticBundleService = getDiagnosticBundleService,
  deps: DiagnosticsRouterDeps = {}
): Router {
  const router = Router()
  const watcherProvider = deps.watcherProvider ?? getVirtioSocketWatcherServiceOrNull

  /**
   * POST /api/diagnostics/vms/:id/run
   * Executes the 6-layer Zero-PII diagnostic suite and caches a verified `.tar.gz` bundle in RAM.
   */
  router.post('/vms/:id/run', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        includeHeadlessProbe?: unknown
        includeGuestProbe?: unknown
        includeActiveProbes?: unknown
      }

      const result = await serviceProvider().runDiagnostics(auth.vm, auth.userId, {
        includeHeadlessProbe: Boolean(body.includeHeadlessProbe),
        includeGuestProbe: body.includeGuestProbe !== false,
        includeActiveProbes: body.includeActiveProbes !== false
      })

      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json({
        ...result,
        files: result.files.map(f => ({
          path: f.path,
          bytes: f.bytes,
          sizeBytes: f.bytes,
          sha256: f.sha256,
          contentType: f.contentType
        }))
      })
    } catch (error) {
      if (error instanceof DiagnosticCanaryBlockedError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(422).json({
          error: 'Diagnostic bundle blocked by fail-closed Zero-PII Canary Gate',
          code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
          canaryGate: error.canaryGate
        })
        return
      }
      if (error instanceof DiagnosticRateLimitError) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))))
        res.status(429).json({
          error: error.message,
          code: 'DIAGNOSTIC_RATE_LIMITED',
          retryAfterMs: error.retryAfterMs
        })
        return
      }
      debug.error(`Failed to run diagnostics for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to collect diagnostic bundle' })
    }
  })

  /**
   * POST /api/diagnostics/vms/:id/gpu-benchmark
   * Runs the live 6-stage End-to-End GPU Pipeline Bottleneck Profiler (~1–3s)
   * with strict Zero-PII scrubbing and fail-closed Canary Gate enforcement.
   */
  router.post('/vms/:id/gpu-benchmark', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const result = await serviceProvider().runGpuBenchmark(auth.vm)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json(result)
    } catch (error) {
      if (error instanceof DiagnosticCanaryBlockedError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(422).json({
          error: 'GPU benchmark report blocked by fail-closed Zero-PII Canary Gate',
          code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
          canaryGate: error.canaryGate
        })
        return
      }
      if (error instanceof DiagnosticRateLimitError) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))))
        res.status(429).json({
          error: error.message,
          code: 'DIAGNOSTIC_RATE_LIMITED',
          retryAfterMs: error.retryAfterMs
        })
        return
      }
      debug.error(`Failed to run GPU benchmark for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to execute GPU pipeline benchmark' })
    }
  })

  /**
   * GET /api/diagnostics/bundles/:bundleId
   * Returns the full Zero-PII bundle metadata and plaintext files for pre-download inspection.
   */
  router.get('/bundles/:bundleId', async (req: Request, res: Response): Promise<void> => {
    const bundleId = extractParam(req.params.bundleId)
    if (!bundleId) {
      res.status(400).json({ error: 'Bundle ID is required' })
      return
    }

    try {
      const cached = serviceProvider().getCachedBundle(bundleId)
      if (!cached) {
        const { user } = await verifyRequestAuth(req, { method: 'fallback' })
        if (!user) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        res.status(404).json({ error: 'Diagnostic bundle not found or expired' })
        return
      }

      const ok = await authorizeBundleAccess(req, res, cached.creatorUserId, cached.vmId)
      if (!ok) return

      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json({
        ...cached.result,
        files: cached.result.files.map(f => ({
          ...f,
          sizeBytes: f.bytes
        }))
      })
    } catch (error) {
      debug.error(`Failed to inspect diagnostic bundle ${bundleId}:`, error)
      res.status(500).json({ error: 'Failed to load diagnostic bundle' })
    }
  })

  /**
   * POST /api/diagnostics/bundles/:bundleId/download
   * Streams the verified in-RAM `.tar.gz` diagnostic archive.
   */
  router.post('/bundles/:bundleId/download', async (req: Request, res: Response): Promise<void> => {
    const bundleId = extractParam(req.params.bundleId)
    if (!bundleId) {
      res.status(400).json({ error: 'Bundle ID is required' })
      return
    }

    try {
      const cached = serviceProvider().getCachedBundle(bundleId)
      if (!cached) {
        const { user } = await verifyRequestAuth(req, { method: 'fallback' })
        if (!user) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        res.status(404).json({ error: 'Diagnostic bundle not found or expired' })
        return
      }

      const ok = await authorizeBundleAccess(req, res, cached.creatorUserId, cached.vmId)
      if (!ok) return

      if (!cached.result.canaryGate.passed) {
        res.status(422).json({
          error: 'Diagnostic bundle blocked by fail-closed Zero-PII Canary Gate',
          code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
          canaryGate: cached.result.canaryGate
        })
        return
      }

      const filename = cached.result.downloadFilename.replace(/[^a-zA-Z0-9._-]/g, '_')
      res.setHeader('Content-Type', 'application/gzip')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.setHeader('Content-Length', String(cached.archiveBuffer.length))
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Infinibay-Zero-PII-Canary', 'pass')
      res.setHeader('X-Diag-Sha256', cached.result.archiveSha256)
      res.setHeader('Cache-Control', 'no-store')
      res.status(200).send(cached.archiveBuffer)
    } catch (error) {
      debug.error(`Failed to download diagnostic bundle ${bundleId}:`, error)
      res.status(500).json({ error: 'Failed to download diagnostic bundle' })
    }
  })

  /**
   * GET /api/diagnostics/vms/:id/debug-mode
   * Returns current bounded Debug Mode state for the VM.
   */
  router.get('/vms/:id/debug-mode', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const state = serviceProvider().getDebugMode(vmId)
      res.setHeader('Cache-Control', 'no-store')
      res.status(200).json(state)
    } catch (error) {
      debug.error(`Failed to get debug mode for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to get VM debug mode' })
    }
  })

  /**
   * POST /api/diagnostics/vms/:id/debug-mode
   * Enables or disables bounded Debug Mode (TTL clamped 5..120 min, auto-expires).
   */
  router.post('/vms/:id/debug-mode', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        enabled?: unknown
        ttlMinutes?: unknown
      }

      if (typeof body.enabled !== 'boolean') {
        res.status(400).json({ error: 'Boolean field "enabled" is required' })
        return
      }

      const rawTtl = typeof body.ttlMinutes === 'number' ? body.ttlMinutes : undefined
      const state = await serviceProvider().setDebugMode(vmId, body.enabled, rawTtl)

      res.setHeader('Cache-Control', 'no-store')
      res.status(200).json(state)
    } catch (error) {
      debug.error(`Failed to update debug mode for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to update VM debug mode' })
    }
  })

  /**
   * POST /api/diagnostics/vms/:id/client-snapshot
   * Accepts allowlisted Zero-PII client telemetry JSON (10-min RAM TTL) for L4-CLI-01 merge.
   */
  router.post('/vms/:id/client-snapshot', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const result = serviceProvider().storeClientSnapshot(auth.vm, req.body)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json(result)
    } catch (error) {
      if (error instanceof DiagnosticValidationError) {
        res.status(400).json({ error: error.message, code: 'DIAGNOSTIC_INVALID_CLIENT_SNAPSHOT' })
        return
      }
      if (error instanceof DiagnosticCanaryBlockedError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(422).json({
          error: 'Client snapshot blocked by fail-closed Zero-PII Canary Gate',
          code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
          canaryGate: error.canaryGate
        })
        return
      }
      debug.error(`Failed to store client snapshot for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to store client telemetry snapshot' })
    }
  })

  /**
   * POST /api/diagnostics/vms/:id/offline-guest-diag
   * Accepts Tier 3 offline guest diagnostic JSON (max 128 KiB, 15-min RAM TTL),
   * enforces fail-closed Zero-PII Sanitizer + Canary Gate, and merges into Layer 5 (L5-OFFLINE-01).
   */
  router.post('/vms/:id/offline-guest-diag', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const result = serviceProvider().storeOfflineGuestDiag(auth.vm, req.body)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json(result)
    } catch (error) {
      if (error instanceof DiagnosticPayloadTooLargeError) {
        res.status(413).json({
          error: error.message,
          code: 'DIAGNOSTIC_PAYLOAD_TOO_LARGE',
          maxBytes: error.maxBytes
        })
        return
      }
      if (error instanceof DiagnosticValidationError) {
        res.status(400).json({ error: error.message, code: 'DIAGNOSTIC_INVALID_OFFLINE_GUEST_DIAG' })
        return
      }
      if (error instanceof DiagnosticCanaryBlockedError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(422).json({
          error: 'Offline guest diagnostic report blocked by fail-closed Zero-PII Canary Gate',
          code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
          canaryGate: error.canaryGate
        })
        return
      }
      debug.error(`Failed to store offline guest diag for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to store offline guest diagnostic report' })
    }
  })

  /**
   * GET /api/diagnostics/vms/:id/offline-guest-diag/status
   * Returns whether a Zero-PII Tier 3 guest diagnostic payload is currently staged in RAM.
   */
  router.get('/vms/:id/offline-guest-diag/status', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const status = serviceProvider().getOfflineGuestDiagStatus(vmId)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json(status)
    } catch (error) {
      debug.error(`Failed to get offline guest diag status for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to check offline guest diagnostic status' })
    }
  })

  /**
   * GET /api/diagnostics/guest-script/:os
   * Serves the read-only Zero-PII guest diagnostic script (`windows` | `linux`) as plain text.
   * Authorized via authenticated session OR a valid single-use offline upload `?token=`.
   */
  router.get('/guest-script/:os', async (req: Request, res: Response): Promise<void> => {
    const rawOs = extractParam(req.params.os).toLowerCase()
    if (rawOs !== 'windows' && rawOs !== 'linux') {
      res.status(400).json({ error: 'Unsupported guest OS. Expected "windows" or "linux".' })
      return
    }
    const os: GuestDiagOs = rawOs

    try {
      const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : ''
      const hasValidToken = Boolean(queryToken && serviceProvider().validateOfflineUploadToken(queryToken))

      if (!hasValidToken) {
        const { user } = await verifyRequestAuth(req, { method: 'fallback' })
        if (!user) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
      }

      const script = getGuestDiagScript(os)
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).send(script)
    } catch (error) {
      debug.error(`Failed to serve guest diagnostic script (${os}):`, error)
      res.status(500).json({ error: 'Failed to load guest diagnostic script' })
    }
  })

  /**
   * POST /api/diagnostics/offline-upload/:token
   * Single-use 5-minute token endpoint for self-uploading guest diagnostic 1-liners.
   * Enforces <= 128 KiB cap, Stages 2-4 Zero-PII Sanitizer, and fail-closed Canary Gate (422).
   */
  router.post('/offline-upload/:token', async (req: Request, res: Response): Promise<void> => {
    const token = extractParam(req.params.token)
    if (!token) {
      res.status(400).json({ error: 'Upload token is required' })
      return
    }

    try {
      const result = serviceProvider().ingestOfflineGuestDiagWithToken(token, req.body)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json({
        accepted: result.accepted,
        os: result.os,
        checksMergedCount: result.checksMergedCount,
        expiresAt: result.expiresAt,
        canaryGate: result.canaryGate
      })
    } catch (error) {
      if (error instanceof DiagnosticUploadTokenNotFoundError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(404).json({
          error: error.message,
          code: 'DIAGNOSTIC_UPLOAD_TOKEN_NOT_FOUND'
        })
        return
      }
      if (error instanceof DiagnosticUploadTokenExpiredError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(410).json({
          error: error.message,
          code: 'DIAGNOSTIC_UPLOAD_TOKEN_EXPIRED'
        })
        return
      }
      if (error instanceof DiagnosticPayloadTooLargeError) {
        res.status(413).json({
          error: error.message,
          code: 'DIAGNOSTIC_PAYLOAD_TOO_LARGE',
          maxBytes: error.maxBytes
        })
        return
      }
      if (error instanceof DiagnosticValidationError) {
        res.status(400).json({
          error: error.message,
          code: 'DIAGNOSTIC_INVALID_OFFLINE_GUEST_DIAG'
        })
        return
      }
      if (error instanceof DiagnosticCanaryBlockedError) {
        res.setHeader('Cache-Control', 'no-store')
        res.status(422).json({
          error: 'Offline guest diagnostic report blocked by fail-closed Zero-PII Canary Gate',
          code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
          canaryGate: error.canaryGate
        })
        return
      }
      debug.error('Failed to ingest tokenized offline guest diag upload:', error)
      res.status(500).json({ error: 'Failed to store offline guest diagnostic report' })
    }
  })

  /**
   * POST /api/diagnostics/vms/:id/run-guest-diag
   * 1-click guest diagnostic collector:
   *  - Case A (HyperBus connected): runs bounded read-only script inside guest (10s timeout),
   *    verifies via Zero-PII Sanitizer + fail-closed Canary Gate (422), and stages immediately.
   *  - Case B (HyperBus offline or execution fallback): mints a single-use 5-min upload token
   *    and returns ready-to-paste Windows & Linux self-uploading 1-liners.
   */
  router.post('/vms/:id/run-guest-diag', async (req: Request, res: Response): Promise<void> => {
    const vmId = extractParam(req.params.id)
    if (!vmId) {
      res.status(400).json({ error: 'Machine ID is required' })
      return
    }

    try {
      const auth = await loadAuthorizedVm(req, res, vmId)
      if (!auth) return

      const watcher = watcherProvider()
      const isConnected = Boolean(watcher && watcher.isVmConnected(vmId))
      let fallbackReason = 'HyperBus is currently offline for this desktop'

      if (isConnected && watcher) {
        const isWindows = /win/i.test(auth.vm.os)
        try {
          const cmdResponse = isWindows
            ? await watcher.sendMaintenancePowerShellScript(
                vmId,
                getGuestDiagScript('windows'),
                {
                  scriptType: 'inline',
                  timeoutSeconds: Math.floor(GUEST_DIAG_HYPERBUS_TIMEOUT_MS / 1000),
                  environmentVars: { INFINIBAY_DIAG_STDOUT: '1' },
                  runAsAdmin: false
                },
                GUEST_DIAG_HYPERBUS_TIMEOUT_MS
              )
            : await watcher.sendUnsafeCommand(
                vmId,
                getGuestDiagScript('linux'),
                {
                  shell: 'bash',
                  timeout: Math.floor(GUEST_DIAG_HYPERBUS_TIMEOUT_MS / 1000),
                  envVars: { INFINIBAY_DIAG_STDOUT: '1' }
                },
                GUEST_DIAG_HYPERBUS_TIMEOUT_MS
              )

          const parsedPayload = parseGuestDiagJsonFromOutput(cmdResponse?.stdout, cmdResponse?.data)
          if (parsedPayload) {
            const ingested = serviceProvider().ingestOfflineGuestDiag(auth.vm, parsedPayload)
            res.setHeader('Cache-Control', 'no-store')
            res.setHeader('X-Content-Type-Options', 'nosniff')
            res.status(200).json({
              mode: 'auto_executed',
              accepted: true,
              os: ingested.os,
              checksMergedCount: ingested.checksMergedCount,
              expiresAt: ingested.expiresAt,
              canaryGate: ingested.canaryGate
            })
            return
          }

          fallbackReason = 'HyperBus did not return a valid diagnostic JSON payload; run the self-uploading command in the desktop console instead.'
        } catch (execErr) {
          if (execErr instanceof DiagnosticCanaryBlockedError) {
            res.setHeader('Cache-Control', 'no-store')
            res.status(422).json({
              error: 'Guest diagnostic output blocked by fail-closed Zero-PII Canary Gate',
              code: 'DIAGNOSTIC_SANITIZATION_GATE_BLOCKED',
              canaryGate: execErr.canaryGate
            })
            return
          }
          if (execErr instanceof DiagnosticPayloadTooLargeError) {
            res.status(413).json({
              error: execErr.message,
              code: 'DIAGNOSTIC_PAYLOAD_TOO_LARGE',
              maxBytes: execErr.maxBytes
            })
            return
          }
          debug.warn(
            `HyperBus guest diag execution failed for VM ${vmId}, falling back to console 1-liner: ` +
            `${execErr instanceof Error ? execErr.message : String(execErr)}`
          )
          fallbackReason = 'HyperBus execution timed out or could not complete; run the self-uploading command in the desktop console instead.'
        }
      }

      // Case B: HyperBus offline (or execution fallback) -> mint single-use 5-min upload token
      const currentStatus = serviceProvider().getOfflineGuestDiagStatus(vmId)
      const minted = serviceProvider().mintOfflineUploadToken(vmId, auth.userId, auth.vm)
      const origin = resolveRequestOrigin(req, auth.gatewayIp)
      const winScriptUrl = `${origin}/api/diagnostics/guest-script/windows?token=${minted.token}`
      const linuxScriptUrl = `${origin}/api/diagnostics/guest-script/linux?token=${minted.token}`
      const uploadUrl = `${origin}/api/diagnostics/offline-upload/${minted.token}`

      const oneLinerWin =
        `$s=Invoke-RestMethod '${winScriptUrl}'; ` +
        `$j=& ([scriptblock]::Create($s)) -Stdout; ` +
        `Invoke-RestMethod -Method Post -Uri '${uploadUrl}' -ContentType 'application/json' -Body $j`
      const oneLinerLinux =
        `curl -fsSL '${linuxScriptUrl}' | bash | ` +
        `curl -fsS -X POST -H 'Content-Type: application/json' --data-binary @- '${uploadUrl}'`

      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).json({
        mode: 'console_one_liner',
        reason: fallbackReason,
        expiresAt: minted.expiresAt,
        currentReceivedAt: currentStatus.receivedAt,
        oneLinerWin,
        oneLinerLinux
      })
    } catch (error) {
      debug.error(`Failed to run guest diagnostics for VM ${vmId}:`, error)
      res.status(500).json({ error: 'Failed to run guest diagnostics' })
    }
  })

  return router
}

export default createDiagnosticsRouter()
