import { Router, Request, Response } from 'express'
import logger from '@main/logger'
import prisma from '@utils/database'
import { verifyRequestAuth } from '@utils/jwtAuth'
import { resolveConnectHost, hostFromHeader } from '@utils/resolveConnectHost'
import { GraphicPortService } from '@utils/VirtManager/graphicPortService'
import { PermissionService, toScopeInstance } from '@main/permissions'
import {
  GOLDEN_IMAGE_BUILD_BUSY_MESSAGE,
  PAUSED_STATUS,
  RUNNING_STATUS
} from '../constants/machine-status'
import {
  checkInfiniGpuHostHealth,
  getInfiniGpuSessionManager,
  InfiniGpuHostUnavailableError,
  notifyHostDaemonAttach
} from '@services/console/InfiniGpuSessionManager'
import {
  getVmPreviewService,
  resolvePreviewPrivacyMode,
  VmPreviewUnavailableError,
  type PreviewImageFormat
} from '@services/console/VmPreviewService'

const router = Router()
const debug = logger.child({ module: 'machines-route' })

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]'])

function isLoopbackHost (host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

function safeFallbackName (fallbackId: string): string {
  return fallbackId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64) || 'machine'
}

/**
 * Sanitizes a VM display name for safe inclusion in a quoted
 * `Content-Disposition` fallback `filename="..."` parameter (restricts to
 * printable ASCII 0x20..=0x7E and strips slashes, quotes, backticks, and
 * leading dots).
 */
export function sanitizeConnectionFilename (name: string | null | undefined, fallbackId: string): string {
  const raw = (name ?? '').trim() || fallbackId
  const cleaned = raw.replace(/(?:[/\\"'`]|[^\x20-\x7e])+/g, '-').replace(/^\.+/, '').trim().slice(0, 64)
  return cleaned || safeFallbackName(fallbackId)
}

function sanitizeUtf8Filename (name: string | null | undefined, fallbackId: string): string {
  const raw = (name ?? '').trim() || fallbackId
  // eslint-disable-next-line no-control-regex
  const cleaned = Array.from(raw.replace(/[/\\"'`\x00-\x1f\x7f]+/g, '-').replace(/^\.+/, '').trim())
    .slice(0, 64)
    .join('')
  return cleaned || safeFallbackName(fallbackId)
}

/**
 * GET /api/machines/:id/connection-file
 * Returns a downloadable `.infinibay` JSON connection descriptor containing a
 * short-lived, single-use HMAC-signed InfiniGPU session ticket.
 */
router.get('/:id/connection-file', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id
  const id = (Array.isArray(rawId) ? rawId[0] : rawId)?.trim() ?? ''
  if (!id) {
    res.status(400).json({ error: 'Machine ID is required' })
    return
  }

  const { user } = await verifyRequestAuth(req, { method: 'fallback' })
  if (!user) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  try {
    const permissionService = new PermissionService(prisma)
    const grants = await permissionService.effectiveGrants(user.id)

    const machine = await prisma.machine.findFirst({
      where: { id },
      include: { configuration: true, node: true }
    })

    if (!machine) {
      const hasAny = await permissionService.can(user.id, 'vm:console', null, grants, 'ANY')
      res.status(hasAny ? 404 : 403).json({
        error: hasAny ? 'Machine not found' : 'Not authorized: requires vm:console'
      })
      return
    }

    const allowed = await permissionService.can(user.id, 'vm:console', toScopeInstance(machine), grants)
    if (!allowed) {
      res.status(403).json({ error: 'Not authorized: requires vm:console' })
      return
    }

    if (machine.goldenImageBuildId != null) {
      res.status(409).json({ error: GOLDEN_IMAGE_BUILD_BUSY_MESSAGE })
      return
    }

    if (!machine.configuration) {
      res.status(400).json({ error: 'Machine has no graphics configuration' })
      return
    }

    const storedProtocol = machine.configuration.graphicProtocol || 'vnc'
    const infiniGpuEnabled = (process.env.INFINIGPU_ENABLED ?? 'false').toLowerCase() === 'true'
    if (!infiniGpuEnabled || storedProtocol !== 'infinigpu') {
      res.status(400).json({ error: 'InfiniGPU is not enabled for this machine' })
      return
    }

    const port = await new GraphicPortService(prisma).getGraphicPort(machine.internalName, storedProtocol)
    if (port === -1) {
      debug.error(`Invalid graphics port (-1) for VM ${machine.id} (${machine.name})`)
      res.status(400).json({
        error: 'Graphics connection not available. The VM graphics configuration may be corrupted. Try restarting the VM or contact an administrator.'
      })
      return
    }

    const ingressHost = resolveConnectHost({
      envHost: process.env.GRAPHIC_HOST,
      requestHost: hostFromHeader(req.headers['x-forwarded-host'] ?? req.headers.host)
    })

    const hostHealth = await checkInfiniGpuHostHealth()
    if (!hostHealth.healthy) {
      const unavailableErr = new InfiniGpuHostUnavailableError(
        hostHealth.url,
        hostHealth.reason ?? 'unreachable'
      )
      debug.warn(
        `Refusing InfiniGPU connection-file ticket for VM ${machine.id}: infinigpu-host unreachable at ${hostHealth.url} (${hostHealth.reason ?? 'unreachable'})`
      )
      res.status(503).json({
        error: unavailableErr.message,
        code: 'INFINIGPU_HOST_UNAVAILABLE'
      })
      return
    }

    const session = getInfiniGpuSessionManager().createSession({
      machineId: machine.id,
      userId: user.id,
      renderNode: machine.configuration.gpuRenderNode ?? null
    })

    await notifyHostDaemonAttach(
      machine.id,
      port,
      machine.configuration.gpuRenderNode ?? null,
      machine.configuration.qmpSocketPath ?? null
    )

    const infiniGpuPort = Number.parseInt(process.env.INFINIGPU_TCP_PORT ?? '9443', 10) || 9443
    const vmName = (machine.name ?? machine.id).slice(0, 64)
    const filename = sanitizeConnectionFilename(machine.name, machine.id)
    const utf8Name = sanitizeUtf8Filename(machine.name, machine.id)
    const tls = isLoopbackHost(ingressHost)
      ? Boolean(process.env.INFINIGPU_TLS_CERT?.trim()) || process.env.INFINIGPU_TLS_ENABLED === 'true'
      : true

    res.setHeader('Content-Type', 'application/x-infinibay-connection')
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}.infinibay"; filename*=UTF-8''${encodeURIComponent(utf8Name)}.infinibay`
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.status(200).json({
      version: 1,
      type: 'infinigpu-connect',
      host: ingressHost,
      port: infiniGpuPort,
      vm_id: machine.id,
      vm_name: vmName,
      tls,
      ticket: session.ticket,
      expires_at: session.expiresAt.toISOString(),
      delete_after_open: true
    })
  } catch (error) {
    debug.error(`Failed to generate connection file for machine ${id}:`, error)
    res.status(500).json({ error: 'Failed to generate connection file' })
  }
})

/**
 * GET /api/machines/:id/preview(.jpg|.webp)
 * Virtual on-the-fly VM desktop thumbnail served strictly from RAM (zero disk writes)
 * with server-side privacy blur over application windows.
 */
async function handleMachinePreview (
  req: Request,
  res: Response,
  forcedFormat?: PreviewImageFormat
): Promise<void> {
  const rawId = req.params.id
  const id = (Array.isArray(rawId) ? rawId[0] : rawId)?.trim() ?? ''
  if (!id) {
    res.status(400).json({ error: 'Machine ID is required' })
    return
  }

  const { user } = await verifyRequestAuth(req, { method: 'fallback' })
  if (!user) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  try {
    const permissionService = new PermissionService(prisma)
    const grants = await permissionService.effectiveGrants(user.id)

    const machine = await prisma.machine.findFirst({
      where: { id },
      include: { configuration: true }
    })

    if (!machine) {
      const hasAny = await permissionService.can(user.id, 'vm:view', null, grants, 'ANY')
      res.status(hasAny ? 404 : 403).json({
        error: hasAny ? 'Machine not found' : 'Not authorized: requires vm:view'
      })
      return
    }

    const allowed = await permissionService.can(user.id, 'vm:view', toScopeInstance(machine), grants)
    if (!allowed) {
      res.status(403).json({ error: 'Not authorized: requires vm:view' })
      return
    }

    const status = (machine.status ?? '').toLowerCase()
    if (status !== RUNNING_STATUS && status !== PAUSED_STATUS) {
      res.setHeader('Cache-Control', 'no-store')
      res.status(404).json({
        error: 'Machine preview is only available while running or paused',
        status: machine.status
      })
      return
    }

    const queryFormat = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : ''
    const format: PreviewImageFormat =
      forcedFormat ?? (queryFormat === 'webp' ? 'webp' : 'jpeg')

    const parseQueryInt = (raw: unknown): number | undefined => {
      if (typeof raw !== 'string') return undefined
      const n = Number.parseInt(raw, 10)
      return Number.isFinite(n) ? n : undefined
    }

    const isOwner = Boolean(machine.userId && machine.userId === user.id)
    const privacyMode = resolvePreviewPrivacyMode({
      requested: typeof req.query.privacy === 'string' ? req.query.privacy : null,
      isOwner,
      envDefault: process.env.VM_PREVIEW_PRIVACY_MODE
    })

    const preview = await getVmPreviewService().getPreview({
      machineId: machine.id,
      format,
      width: parseQueryInt(req.query.w),
      height: parseQueryInt(req.query.h),
      quality: parseQueryInt(req.query.q),
      privacyMode
    })

    res.setHeader('ETag', preview.etag)
    res.setHeader(
      'Cache-Control',
      preview.privacyApplied === 'full_fallback'
        ? 'no-store'
        : 'private, max-age=10, must-revalidate'
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Infinibay-Privacy-Applied', preview.privacyApplied)
    res.setHeader('X-Infinibay-Captured-At', preview.capturedAtIso)
    res.setHeader('X-Infinibay-Preview-Cache', preview.cacheHit ? 'hit' : 'miss')

    const ifNoneMatch = typeof req.headers['if-none-match'] === 'string'
      ? req.headers['if-none-match'].trim()
      : ''
    if (ifNoneMatch && ifNoneMatch === preview.etag) {
      res.status(304).end()
      return
    }

    res.setHeader('Content-Type', preview.contentType)
    res.setHeader('Content-Length', String(preview.bytes.length))
    res.status(200).send(preview.bytes)
  } catch (error) {
    if (error instanceof VmPreviewUnavailableError) {
      res.setHeader('Cache-Control', 'no-store')
      res.status(error.statusCode).json({ error: error.message })
      return
    }
    debug.error(`Failed to render preview for machine ${id}:`, error)
    res.status(500).json({ error: 'Failed to generate machine preview' })
  }
}

router.get('/:id/preview', (req, res) => handleMachinePreview(req, res))
router.get('/:id/preview.jpg', (req, res) => handleMachinePreview(req, res, 'jpeg'))
router.get('/:id/preview.webp', (req, res) => handleMachinePreview(req, res, 'webp'))

/**
 * Clean virtual screenshot URL router mounted at `/screenshots`:
 *   - GET /screenshots/:id       (default JPEG, server-side window privacy blur)
 *   - GET /screenshots/:id.jpg
 *   - GET /screenshots/:id.webp
 */
export const screenshotsRouter = Router()
screenshotsRouter.get('/:id.webp', (req, res) => handleMachinePreview(req, res, 'webp'))
screenshotsRouter.get('/:id.jpg', (req, res) => handleMachinePreview(req, res, 'jpeg'))
screenshotsRouter.get('/:id', (req, res) => handleMachinePreview(req, res))

export default router
