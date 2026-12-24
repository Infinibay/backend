import { Router, Request, Response } from 'express'
import logger from '@main/logger'
import prisma from '@utils/database'
import { verifyRequestAuth } from '@utils/jwtAuth'
import { resolveConnectHost, hostFromHeader } from '@utils/resolveConnectHost'
import { GraphicPortService } from '@utils/VirtManager/graphicPortService'
import { PermissionService, toScopeInstance } from '@main/permissions'
import { GOLDEN_IMAGE_BUILD_BUSY_MESSAGE } from '../constants/machine-status'
import {
  getInfiniGpuSessionManager,
  notifyHostDaemonAttach
} from '@services/console/InfiniGpuSessionManager'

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

export default router
