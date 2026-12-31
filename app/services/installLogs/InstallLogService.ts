import crypto from 'crypto'
import os from 'os'
import logger from '@main/logger'
import prisma from '@utils/database'

const INSTALL_LOG_TOKEN_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const MAX_INSTALL_LOG_MESSAGE_LENGTH = 4000
const DEFAULT_TOKEN_SECRET = 'infinibay-install-log-dev'

export type InstallLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface AppendInstallLogInput {
  machineId: string
  phase: string
  level?: string
  source?: string
  message: string
}

export interface InstallLogEntry {
  id: string
  machineId: string
  phase: string
  level: string
  source: string
  message: string
  createdAt: Date
}

export interface ParsedInstallLogPayload {
  phase: string
  level: InstallLogLevel
  source: string
  message: string
}

function getInstallLogSecret (): string {
  return process.env.TOKENKEY || DEFAULT_TOKEN_SECRET
}

function signPayload (machineId: string, expiresAtMs: string): string {
  return crypto
    .createHmac('sha256', getInstallLogSecret())
    .update(`${machineId}:${expiresAtMs}`)
    .digest('hex')
}

/**
 * Mints a 24h HMAC-SHA256 token scoped to a single machineId for guest-side
 * installation log reporting. Format: `<expiresAtMs>.<hmacHex>`.
 */
export function mintInstallLogToken (machineId: string): string {
  const expiresAtMs = String(Date.now() + INSTALL_LOG_TOKEN_TTL_MS)
  const signature = signPayload(machineId, expiresAtMs)
  return `${expiresAtMs}.${signature}`
}

/**
 * Verifies an HMAC-SHA256 install log token for `machineId` using constant-time
 * comparison and rejects expired or malformed tokens.
 */
export function verifyInstallLogToken (machineId: string, token: string): boolean {
  if (!machineId || !token || typeof machineId !== 'string' || typeof token !== 'string') {
    return false
  }

  const parts = token.trim().split('.')
  if (parts.length !== 2) {
    return false
  }

  const [expiresAtStr, providedSigHex] = parts
  if (!/^\d+$/.test(expiresAtStr) || !/^[0-9a-f]+$/i.test(providedSigHex)) {
    return false
  }

  const expiresAtMs = Number(expiresAtStr)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    return false
  }

  const expectedSigHex = signPayload(machineId, expiresAtStr)
  const providedBuf = Buffer.from(providedSigHex, 'hex')
  const expectedBuf = Buffer.from(expectedSigHex, 'hex')

  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) {
    return false
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf)
}

function resolveGuestReachableHost (): string {
  const explicit = process.env.INSTALL_LOG_HOST?.trim()
  if (explicit) return explicit

  // Prefer the department bridge gateway (infinibr-*, e.g. 10.10.1.1) FIRST:
  // it routes directly to the backend inside the same network namespace without
  // traversing the host LAN firewall (which often blocks port 4000 on APP_HOST).
  const ifaces = os.networkInterfaces()
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!name.startsWith('infinibr-') || !addrs) continue
    const v4 = addrs.find((a) => a.family === 'IPv4' && !a.internal)
    if (v4?.address) return v4.address
  }

  const appHost = (process.env.APP_HOST || '').trim()
  if (appHost && appHost !== 'localhost' && appHost !== '127.0.0.1' && appHost !== '::1') {
    return appHost
  }

  return appHost || '127.0.0.1'
}

/**
 * Builds the backend install-log reporting URL for a given machineId.
 */
export function buildInstallLogUrl (machineId: string): string {
  const host = resolveGuestReachableHost()
  const port = process.env.PORT || '4000'
  const token = mintInstallLogToken(machineId)
  return `http://${host}:${port}/api/install-logs/${encodeURIComponent(machineId)}?token=${token}`
}

function normalizeLevel (raw: unknown): InstallLogLevel {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (val === 'error' || val === 'err' || val === 'fatal' || val === 'critical') return 'error'
  if (val === 'warn' || val === 'warning') return 'warn'
  if (val === 'debug' || val === 'trace') return 'debug'
  return 'info'
}

function truncateMessage (message: string): string {
  if (message.length <= MAX_INSTALL_LOG_MESSAGE_LENGTH) {
    return message
  }
  return message.slice(0, MAX_INSTALL_LOG_MESSAGE_LENGTH)
}

/**
 * Normalizes both our standard `{ phase, level, source, message }` payload AND
 * Ubuntu Curtin / Cloud-init native reporting webhook payloads
 * (`{ event_type, name, description, level, result }`).
 */
export function parseIncomingInstallPayload (
  body: unknown,
  defaultSource: string = 'guest'
): ParsedInstallLogPayload {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      phase: 'install',
      level: 'info',
      source: defaultSource,
      message: typeof body === 'string' ? truncateMessage(body) : String(body ?? '')
    }
  }

  const record = body as Record<string, unknown>

  // Detect Ubuntu Curtin / Cloud-init / Subiquity native webhook shape
  const isCurtinWebhook =
    record.message === undefined &&
    (record.event_type !== undefined ||
      record.result !== undefined ||
      (record.name !== undefined && record.description !== undefined))

  if (isCurtinWebhook) {
    const eventType = typeof record.event_type === 'string' ? record.event_type.trim() : ''
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const description = typeof record.description === 'string' ? record.description.trim() : ''
    const result = typeof record.result === 'string' ? record.result.trim() : ''
    const origin = typeof record.origin === 'string' && record.origin.trim()
      ? record.origin.trim()
      : (defaultSource === 'guest' ? 'curtin' : defaultSource)

    let level = normalizeLevel(record.level)
    if (result.toUpperCase() === 'FAIL' || result.toUpperCase() === 'ERROR') {
      level = 'error'
    }

    const phase = name || eventType || 'curtin'
    const parts: string[] = []
    if (eventType) parts.push(`[${eventType}]`)
    if (name) parts.push(name)
    if (description) parts.push(name ? `- ${description}` : description)
    if (result) parts.push(`(${result})`)

    const message = parts.length > 0 ? parts.join(' ') : JSON.stringify(record)

    return {
      phase: phase.slice(0, 128),
      level,
      source: origin.slice(0, 64),
      message: truncateMessage(message)
    }
  }

  const phase = typeof record.phase === 'string' && record.phase.trim()
    ? record.phase.trim().slice(0, 128)
    : 'install'
  const level = normalizeLevel(record.level)
  const source = typeof record.source === 'string' && record.source.trim()
    ? record.source.trim().slice(0, 64)
    : defaultSource
  const rawMessage = typeof record.message === 'string'
    ? record.message
    : typeof record.description === 'string'
      ? record.description
      : JSON.stringify(record)

  return {
    phase,
    level,
    source,
    message: truncateMessage(rawMessage)
  }
}

/**
 * Persists a single installation log entry to `MachineInstallLog`.
 * Swallows DB errors gracefully (e.g. if the machine was deleted) so callers
 * like VM creation never crash due to logging failures.
 */
function redactLogSecrets (text: string): string {
  return text
    .replace(/([?&]token=)[^&\s'"`)]+/gi, '$1[REDACTED]')
    .replace(/(Authorization:\s*Bearer\s+)[^\s'"`]+/gi, '$1[REDACTED]')
}

/**
 * Determines whether an incoming installation log event represents a genuine
 * post-install completion inside the installed OS (safe to mark
 * `setupComplete = true` and eject installation CD-ROMs).
 *
 * IMPORTANT: Never treat Ubuntu Subiquity / Curtin live-installer shutdown
 * events (`subiquity/Shutdown/shutdown`, `source === 'curtin'`, etc.) as
 * terminal completion! Those webhooks fire BEFORE `systemd` executes
 * `/lib/systemd/systemd-shutdown` from the Live CD SquashFS; ejecting the
 * CD-ROM immediately causes SquashFS `-EIO` ("Failed to execute shutdown
 * binary") and hard-freezes the VM before reboot. For Linux OSes (Ubuntu,
 * Fedora), `setupComplete = true` + `ejectAllCdroms()` are triggered cleanly
 * by `MetricsHandler` once the newly installed OS boots and InfiniService
 * handshakes over HyperBus.
 */
export function shouldMarkSetupCompleteFromInstallLog (
  phase: string,
  level: InstallLogLevel,
  source: string,
  message: string
): boolean {
  if (level === 'error') return false

  const normalizedPhase = phase.trim().toLowerCase()
  const normalizedSource = source.trim().toLowerCase()

  if (
    normalizedPhase === 'post_install_complete' ||
    normalizedPhase.startsWith('subiquity/') ||
    normalizedPhase.startsWith('curtin/') ||
    normalizedSource === 'curtin'
  ) {
    return false
  }

  return (
    normalizedPhase === 'install_complete' ||
    normalizedPhase === 'complete' ||
    ((normalizedSource === 'guest' ||
      normalizedSource === 'windows' ||
      normalizedSource === 'ubuntu' ||
      normalizedSource === 'fedora') &&
      /\b(?:install(?:ation)?|setup)\s+complete(?:d)?\b/i.test(message))
  )
}

export async function appendInstallLog (input: AppendInstallLogInput): Promise<void> {
  if (!input.machineId) return

  const phase = (input.phase || 'install').trim().slice(0, 128)
  const level = normalizeLevel(input.level)
  const source = (input.source || 'host').trim().slice(0, 64)
  const message = truncateMessage(redactLogSecrets(String(input.message ?? '')))

  try {
    const delegate = (prisma as any).machineInstallLog
    if (!delegate || typeof delegate.create !== 'function') {
      return
    }
    await delegate.create({
      data: {
        machineId: input.machineId,
        phase,
        level,
        source,
        message
      }
    })

    // Auto-transition MachineConfiguration.setupComplete = true only when the
    // installed guest OS itself reports terminal completion (never during a
    // Live-CD shutdown webhook while SquashFS is still mounted!).
    if (shouldMarkSetupCompleteFromInstallLog(phase, level, source, message)) {
      const updated = await prisma.machineConfiguration.updateMany({
        where: { machineId: input.machineId, setupComplete: { not: true } },
        data: { setupComplete: true }
      }).catch(() => ({ count: 0 }))

      if (updated.count > 0) {
        // Eject installation ISOs cleanly (non-blocking) once the OS finishes installing.
        import('../InfinizationService')
          .then(({ ejectAllCdroms }) => ejectAllCdroms(input.machineId))
          .catch((err) => {
            logger.debug(`[installLogs] Could not eject CD-ROMs for ${input.machineId}: ${err instanceof Error ? err.message : String(err)}`)
          })

        // Broadcast VM update over WebSocket so the UI flips Starting -> Running immediately.
        import('../EventManager')
          .then(({ getEventManager }) =>
            getEventManager().dispatchEvent('vms', 'update', {
              id: input.machineId,
              setupComplete: true
            })
          )
          .catch((err) => {
            logger.debug(`[installLogs] Could not emit VM update for ${input.machineId}: ${err instanceof Error ? err.message : String(err)}`)
          })
      }
    }
  } catch (error) {
    logger.debug(
      `[installLogs] Failed to persist install log for machine ${input.machineId}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/**
 * Returns chronological installation logs for a machine.
 */
export async function getInstallLogs (
  machineId: string,
  limit: number = 500
): Promise<InstallLogEntry[]> {
  if (!machineId) return []

  const clampedLimit = Number.isFinite(limit)
    ? Math.min(Math.max(1, Math.floor(limit)), 2000)
    : 500

  const delegate = (prisma as any).machineInstallLog
  if (!delegate || typeof delegate.findMany !== 'function') {
    return []
  }

  return delegate.findMany({
    where: { machineId },
    orderBy: { createdAt: 'asc' },
    take: clampedLimit
  })
}
