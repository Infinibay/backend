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
  DiagnosticValidationError,
  getDiagnosticBundleService
} from '@services/diagnostics/DiagnosticBundleService'
import type { DiagnosticVmContext } from '@services/diagnostics/types'

const debug = logger.child({ module: 'diagnostics-route' })

function extractParam (raw: string | string[] | undefined): string {
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? ''
}

async function loadAuthorizedVm (
  req: Request,
  res: Response,
  vmId: string
): Promise<{ userId: string; vm: DiagnosticVmContext } | null> {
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

  return { userId: user.id, vm: vmCtx }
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

export function createDiagnosticsRouter (serviceProvider: () => DiagnosticBundleService = getDiagnosticBundleService): Router {
  const router = Router()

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

  return router
}

export default createDiagnosticsRouter()
