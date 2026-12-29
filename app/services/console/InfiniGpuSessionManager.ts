import * as crypto from 'crypto'

export interface CreateInfiniGpuSessionInput {
  machineId: string
  userId?: string | null
  renderNode?: string | null
  fallbackSpiceLink?: string | null
  ttlMs?: number
}

export interface InfiniGpuSessionRecord {
  sessionId: string
  jti: string
  ticket: string
  machineId: string
  userId: string | null
  renderNode: string | null
  protocol: 'infinigpu'
  fallbackSpiceLink: string | null
  fallbackSpiceAvailable: boolean
  createdAt: Date
  expiresAt: Date
}

export interface VerifiedInfiniGpuSession {
  sessionId: string
  jti: string
  machineId: string
  userId: string | null
  renderNode: string | null
  protocol: 'infinigpu'
  expiresAt: string
  fallbackSpiceAvailable: boolean
}

const DEFAULT_SESSION_TTL_MS = 60 * 1000 // 60 seconds

export class InfiniGpuSessionManager {
  private readonly secret: string
  private readonly sessions = new Map<string, InfiniGpuSessionRecord>()
  private readonly sweeper: ReturnType<typeof setInterval>

  constructor (secret?: string) {
    this.secret =
      secret ||
      process.env.INFINIGPU_SESSION_SECRET ||
      process.env.TOKENKEY ||
      process.env.IDENTITY_SECRET_KEY ||
      crypto.randomBytes(32).toString('hex')

    // Periodically evict expired sessions so the in-memory registry stays bounded
    this.sweeper = setInterval(() => {
      this.evictExpired()
    }, 60_000)
    this.sweeper.unref?.()
  }

  private sign (payloadB64: string): string {
    return crypto
      .createHmac('sha256', this.secret)
      .update(payloadB64)
      .digest('base64url')
  }

  private evictExpired (): void {
    const now = Date.now()
    for (const [ticket, session] of this.sessions) {
      if (session.expiresAt.getTime() <= now) {
        this.sessions.delete(ticket)
      }
    }
  }

  /**
   * Mints an ephemeral HMAC-SHA256 signed session ticket (60-second default TTL)
   * and registers it in the in-memory session registry.
   */
  createSession (input: CreateInfiniGpuSessionInput): InfiniGpuSessionRecord {
    this.evictExpired()

    const now = Date.now()
    const ttlMs = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : DEFAULT_SESSION_TTL_MS
    const expiresAtMs = now + ttlMs
    const sessionId = crypto.randomBytes(16).toString('hex')
    const jti = crypto.randomBytes(16).toString('hex')

    const payload = {
      sid: sessionId,
      jti,
      mid: input.machineId,
      uid: input.userId ?? null,
      rn: input.renderNode ?? null,
      exp: expiresAtMs
    }

    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const signature = this.sign(payloadB64)
    const ticket = `${payloadB64}.${signature}`

    const record: InfiniGpuSessionRecord = {
      sessionId,
      jti,
      ticket,
      machineId: input.machineId,
      userId: input.userId ?? null,
      renderNode: input.renderNode ?? null,
      protocol: 'infinigpu',
      fallbackSpiceLink: input.fallbackSpiceLink ?? null,
      fallbackSpiceAvailable: Boolean(input.fallbackSpiceLink),
      createdAt: new Date(now),
      expiresAt: new Date(expiresAtMs)
    }

    this.sessions.set(ticket, record)
    return record
  }

  /**
   * Verifies the HMAC-SHA256 signature, TTL, and registry membership of a ticket.
   * Returns session metadata if valid, or `null` if invalid/expired/revoked.
   */
  verifyTicket (ticket: string): VerifiedInfiniGpuSession | null {
    if (!ticket || typeof ticket !== 'string') return null

    const dotIndex = ticket.indexOf('.')
    if (dotIndex <= 0 || dotIndex !== ticket.lastIndexOf('.')) {
      return null
    }

    const payloadB64 = ticket.slice(0, dotIndex)
    const providedSig = ticket.slice(dotIndex + 1)
    if (!payloadB64 || !providedSig) return null

    const expectedSig = this.sign(payloadB64)
    const providedBuf = Buffer.from(providedSig, 'utf8')
    const expectedBuf = Buffer.from(expectedSig, 'utf8')
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return null
    }

    const session = this.sessions.get(ticket)
    if (!session) {
      return null
    }

    if (session.expiresAt.getTime() <= Date.now()) {
      this.sessions.delete(ticket)
      return null
    }

    return {
      sessionId: session.sessionId,
      jti: session.jti,
      machineId: session.machineId,
      userId: session.userId,
      renderNode: session.renderNode,
      protocol: session.protocol,
      expiresAt: session.expiresAt.toISOString(),
      fallbackSpiceAvailable: session.fallbackSpiceAvailable
    }
  }

  /**
   * Revokes an active session ticket immediately.
   */
  revokeSession (ticket: string): boolean {
    return this.sessions.delete(ticket)
  }

  /**
   * Returns the number of currently active (non-expired) InfiniGPU sessions.
   */
  getActiveSessionCount (): number {
    this.evictExpired()
    return this.sessions.size
  }

  /**
   * Stops the background expiration sweeper (useful in tests/shutdown).
   */
  dispose (): void {
    clearInterval(this.sweeper)
    this.sessions.clear()
  }
}

let singletonManager: InfiniGpuSessionManager | null = null

export function getInfiniGpuSessionManager (): InfiniGpuSessionManager {
  if (!singletonManager) {
    singletonManager = new InfiniGpuSessionManager()
  }
  return singletonManager
}

export const DEFAULT_INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:9444'
export const DEFAULT_INFINIGPU_HEALTH_TIMEOUT_MS = 2000

export interface InfiniGpuHostHealthResult {
  healthy: boolean
  url: string
  statusCode?: number
  reason?: string
}

export class InfiniGpuHostUnavailableError extends Error {
  public readonly healthUrl: string
  public readonly reason: string

  constructor (healthUrl: string, reason: string) {
    super(
      `InfiniGPU streaming service is currently unavailable (${reason}). ` +
      'Verify that infinigpu-host is running and healthy; if backend was recently restarted or recreated, ' +
      'recreate infinigpu-host and helios-host (e.g. `./dev.sh restart backend` or ' +
      '`docker compose up -d --no-deps --force-recreate infinigpu-host helios-host`) and try again.'
    )
    this.name = 'InfiniGpuHostUnavailableError'
    this.healthUrl = healthUrl
    this.reason = reason
  }
}

/**
 * Checks whether the local `infinigpu-host` HTTP health endpoint (`GET /health`,
 * defaulting to `http://127.0.0.1:9444/health`) is reachable and responding 2xx
 * within a short bounded timeout (default 2s).
 *
 * Called before minting InfiniGPU viewer tickets so callers get a clear,
 * actionable error when `infinigpu-host` is stopped or stranded in a stale
 * `service:backend` network namespace instead of a cryptic client TCP RST.
 */
export async function checkInfiniGpuHostHealth (options?: {
  baseUrl?: string
  timeoutMs?: number
}): Promise<InfiniGpuHostHealthResult> {
  const rawBase = (options?.baseUrl ?? process.env.INFINIGPU_HOST_HTTP_URL ?? DEFAULT_INFINIGPU_HOST_HTTP_URL).trim()
  const effectiveBase = rawBase || DEFAULT_INFINIGPU_HOST_HTTP_URL
  const url = `${effectiveBase.replace(/\/+$/, '')}/health`
  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_INFINIGPU_HEALTH_TIMEOUT_MS

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal
    })
    if (!res.ok) {
      return {
        healthy: false,
        url,
        statusCode: res.status,
        reason: `HTTP ${res.status}`
      }
    }
    return {
      healthy: true,
      url,
      statusCode: res.status
    }
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError'
    if (isAbort) {
      return { healthy: false, url, reason: `timed out after ${timeoutMs}ms` }
    }
    const baseMsg = err instanceof Error && err.message ? err.message : 'connection refused or reset'
    const cause = err && typeof err === 'object' ? (err as { cause?: { code?: unknown; message?: unknown } }).cause : undefined
    const causeDetail =
      typeof cause?.code === 'string' && cause.code
        ? cause.code
        : (typeof cause?.message === 'string' && cause.message ? cause.message : '')
    const reason = causeDetail && !baseMsg.includes(causeDetail) ? `${baseMsg} (${causeDetail})` : baseMsg
    return { healthy: false, url, reason }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Throws `InfiniGpuHostUnavailableError` when `infinigpu-host` fails the
 * bounded `/health` pre-check.
 */
export async function assertInfiniGpuHostHealthy (options?: {
  baseUrl?: string
  timeoutMs?: number
}): Promise<void> {
  const health = await checkInfiniGpuHostHealth(options)
  if (!health.healthy) {
    throw new InfiniGpuHostUnavailableError(health.url, health.reason ?? 'unreachable')
  }
}

/**
 * Best-effort notification to the host `infinigpu-host` daemon to attach its
 * display capture loop:
 * - Hyperion (`INFINIBAY_HYPERVISOR=hyperion`): sends `hyperion:<ctl_sock_path>`
 *   so `infinigpu-host` connects via `HyperionCtl` + `HFB0` shared-memory framebuffer
 *   (no `dbus-daemon` or RFB port).
 * - QEMU (default): sends `dbus:<host_dbus_sock>` when `INFINIGPU_DBUS_DISPLAY=true`,
 *   or loopback RFB (`127.0.0.1:<displayPort + 100>`).
 *
 * Uses a 1s timeout and never throws if the daemon is offline or unconfigured.
 */
export async function notifyHostDaemonAttach (
  machineId: string,
  displayPort: number,
  renderNode?: string | null,
  ctlSocketPath?: string | null
): Promise<boolean> {
  const baseUrl = process.env.INFINIGPU_HOST_HTTP_URL?.trim()
  const isHyperion = (process.env.INFINIBAY_HYPERVISOR ?? '').trim().toLowerCase() === 'hyperion'
  if (!baseUrl || !machineId) {
    return false
  }
  if (!isHyperion && (!Number.isFinite(displayPort) || displayPort <= 0)) {
    return false
  }

  let bridgeAddr: string
  if (isHyperion) {
    const hyperionRunDir = (process.env.INFINIBAY_HYPERION_RUN_DIR ?? '/run/hyperion').replace(/\/+$/, '')
    const effectiveCtlSock = ctlSocketPath?.trim() || `${hyperionRunDir}/${machineId}.ctl`
    bridgeAddr = `hyperion:${effectiveCtlSock}`
  } else {
    const rfbPort = Math.max(6000, displayPort + 100)
    const containerDbusDir = process.env.INFINIGPU_DBUS_DIR ?? '/run/infinigpu-dbus'
    const hostDbusDir = process.env.INFINIGPU_HOST_DBUS_DIR ?? '/tmp/infinigpu-dbus'
    const containerSock = `${containerDbusDir}/${machineId}.sock`
    bridgeAddr = `127.0.0.1:${rfbPort}`
    try {
      const fs = await import('fs')
      if (process.env.INFINIGPU_DBUS_DISPLAY === 'true' && fs.existsSync(containerSock)) {
        bridgeAddr = `dbus:${hostDbusDir}/${machineId}.sock`
      }
    } catch {
      // Fall back to loopback RFB
    }
  }

  const url = `${baseUrl.replace(/\/+$/, '')}/vm/${encodeURIComponent(machineId)}/attach`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1000)

  let gpuIndex: number | undefined
  if (renderNode) {
    const m = /renderD(\d+)$/.exec(renderNode.trim())
    if (m) {
      const idx = Number.parseInt(m[1], 10) - 128
      if (Number.isInteger(idx) && idx >= 0) {
        gpuIndex = idx
      }
    }
  }

  const secret = process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || ''
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (secret) {
    headers['X-InfiniGPU-Secret'] = secret
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        rfb_addr: bridgeAddr,
        ...(gpuIndex !== undefined ? { gpu_index: gpuIndex } : {}),
        ...(renderNode ? { render_node: renderNode.trim() } : {})
      }),
      signal: controller.signal
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Best-effort notification to the host `infinigpu-host` daemon to update a VM's
 * elastic VRAM bounds (`vram_min_mb`, `vram_max_mb`) live without rebooting.
 */
export async function notifyHostDaemonVramPolicy (
  machineId: string,
  vramMinMb: number,
  vramMaxMb: number
): Promise<boolean> {
  const baseUrl = process.env.INFINIGPU_HOST_HTTP_URL?.trim()
  if (!baseUrl || !machineId || !Number.isFinite(vramMinMb) || !Number.isFinite(vramMaxMb)) {
    return false
  }

  const url = `${baseUrl.replace(/\/+$/, '')}/vm/${encodeURIComponent(machineId)}/vram-policy`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  const secret = process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || ''
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (secret) {
    headers['X-InfiniGPU-Secret'] = secret
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        vram_min_mb: Math.round(vramMinMb),
        vram_max_mb: Math.round(vramMaxMb)
      }),
      signal: controller.signal
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
