import * as fs from 'fs'
import logger from '@main/logger'
import {
  getVirtioSocketWatcherServiceOrNull,
  type WindowGeometrySnapshot
} from '@services/VirtioSocketWatcherService'

const debug = logger.child({ module: 'vm-preview-service' })

export type PreviewPrivacyMode = 'windows' | 'full' | 'none'
export type PreviewPrivacyApplied = 'windows' | 'full' | 'full_fallback' | 'none'
export type PreviewImageFormat = 'jpeg' | 'webp'

export interface VmPreviewRequest {
  machineId: string
  /** Hyperion/InfiniGPU VM identifier (defaults to machineId). */
  vmKey?: string
  format?: PreviewImageFormat
  width?: number
  height?: number
  quality?: number
  privacyMode: PreviewPrivacyMode
  /** Optional explicit Hyperion HFB0 SHM path; auto-resolved if omitted. */
  shmPath?: string | null
  forceRefresh?: boolean
}

export interface VmPreviewResult {
  bytes: Buffer
  contentType: 'image/jpeg' | 'image/webp'
  format: PreviewImageFormat
  etag: string
  frameSeq: number
  privacyApplied: PreviewPrivacyApplied
  capturedAtIso: string
  width: number
  height: number
  cacheHit: boolean
}

interface CachedPreviewEntry {
  result: VmPreviewResult
  storedAt: number
  lastAccessedAt: number
}

export interface VmPreviewServiceOptions {
  ttlMs?: number
  maxEntries?: number
  upstreamTimeoutMs?: number
  hostHttpUrl?: string
  secret?: string
  hyperionFbDir?: string
  fetchImpl?: typeof fetch
  getWindowGeometry?: (vmId: string) => WindowGeometrySnapshot | null
  requestWindowGeometryRefresh?: (vmId: string) => boolean
}

const DEFAULT_TTL_MS = 25_000
const FALLBACK_TTL_MS = 2_000
const GEOMETRY_WAIT_MAX_MS = 400
const GEOMETRY_WAIT_POLL_MS = 50
const DEFAULT_MAX_ENTRIES = 256
const DEFAULT_UPSTREAM_TIMEOUT_MS = 3_000
const DEFAULT_WIDTH = 640
const DEFAULT_HEIGHT = 360
const DEFAULT_QUALITY = 78

export class VmPreviewUnavailableError extends Error {
  public readonly statusCode: number

  constructor (message: string, statusCode = 404) {
    super(message)
    this.name = 'VmPreviewUnavailableError'
    this.statusCode = statusCode
  }
}

/**
 * Resolves the authoritative server-side privacy mode.
 *
 * Security invariant: callers inspecting another user's VM can NEVER downgrade blur to
 * `'none'` via query parameters; privacy enforcement is strictly server-controlled.
 */
export function resolvePreviewPrivacyMode (params: {
  requested?: string | null
  isOwner: boolean
  envDefault?: string | null
  allowOwnerClear?: boolean
}): PreviewPrivacyMode {
  const normalize = (v?: string | null): PreviewPrivacyMode | null => {
    const s = (v ?? '').trim().toLowerCase()
    if (s === 'windows' || s === 'full' || s === 'none') return s
    return null
  }

  const defaultMode: PreviewPrivacyMode = normalize(params.envDefault) ?? 'windows'
  const requested = normalize(params.requested)
  const allowOwnerClear =
    params.allowOwnerClear ??
    (process.env.VM_PREVIEW_ALLOW_OWNER_CLEAR ?? 'false').trim().toLowerCase() === 'true'

  if (!requested) {
    return defaultMode
  }

  // Always allow upgrading to stricter full-screen blur.
  if (requested === 'full') {
    return 'full'
  }

  if (requested === 'windows') {
    // Do not downgrade if admin enforced global full-screen blur.
    return defaultMode === 'full' ? 'full' : 'windows'
  }

  // requested === 'none'
  if (defaultMode === 'none') {
    return 'none'
  }
  if (params.isOwner && allowOwnerClear) {
    return 'none'
  }
  return defaultMode
}

function parsePositiveInt (value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback
  const n = Number.parseInt(value, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function normalizePrivacyApplied (raw: string | null, fallback: PreviewPrivacyMode): PreviewPrivacyApplied {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'windows':
      return 'windows'
    case 'full':
      return 'full'
    case 'full_fallback':
      return 'full_fallback'
    case 'none':
      return 'none'
    default:
      return fallback === 'none' ? 'none' : 'full_fallback'
  }
}

/**
 * RAM-only VM preview thumbnail service with bounded TTL cache and singleflight
 * request deduplication. Never writes screenshots to disk.
 */
export class VmPreviewService {
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly upstreamTimeoutMs: number
  private readonly hostHttpUrl?: string
  private readonly secret?: string
  private readonly hyperionFbDir?: string
  private readonly fetchImpl: typeof fetch
  private readonly getWindowGeometryFn?: (vmId: string) => WindowGeometrySnapshot | null
  private readonly requestWindowGeometryRefreshFn?: (vmId: string) => boolean

  private readonly cache = new Map<string, CachedPreviewEntry>()
  private readonly inFlight = new Map<string, Promise<VmPreviewResult>>()

  constructor (options: VmPreviewServiceOptions = {}) {
    this.ttlMs =
      options.ttlMs ??
      parsePositiveInt(process.env.VM_PREVIEW_CACHE_TTL_MS, DEFAULT_TTL_MS, 2_000, 300_000)
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS
    this.hostHttpUrl = options.hostHttpUrl
    this.secret = options.secret
    this.hyperionFbDir = options.hyperionFbDir
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.getWindowGeometryFn = options.getWindowGeometry
    this.requestWindowGeometryRefreshFn = options.requestWindowGeometryRefresh
  }

  private resolveHostUrl (): string | null {
    const raw = (this.hostHttpUrl ?? process.env.INFINIGPU_HOST_HTTP_URL ?? '').trim()
    return raw ? raw.replace(/\/+$/, '') : null
  }

  private resolveSecret (): string {
    return (
      this.secret ??
      process.env.INFINIGPU_SESSION_SECRET ??
      process.env.TOKENKEY ??
      ''
    )
  }

  private resolveShmPath (vmKey: string, explicit?: string | null): string | undefined {
    if (explicit && explicit.trim()) return explicit.trim()
    const fbDir = (
      this.hyperionFbDir ??
      process.env.INFINIBAY_HYPERION_FB_DIR ??
      '/dev/shm/hyperion'
    ).replace(/\/+$/, '')
    const candidate = `${fbDir}/${vmKey}.fb`
    const isHyperion = (process.env.INFINIBAY_HYPERVISOR ?? '').trim().toLowerCase() === 'hyperion'
    if (isHyperion) {
      return candidate
    }
    try {
      if (fs.existsSync(candidate)) {
        return candidate
      }
    } catch {
      // Ignore stat errors; upstream infinigpu-host will fall back to active slot.
    }
    return undefined
  }

  private lookupWindowGeometry (machineId: string): WindowGeometrySnapshot | null {
    if (this.getWindowGeometryFn) {
      return this.getWindowGeometryFn(machineId)
    }
    return getVirtioSocketWatcherServiceOrNull()?.getWindowGeometry(machineId) ?? null
  }

  private triggerWindowGeometryRefresh (machineId: string): boolean {
    try {
      if (this.requestWindowGeometryRefreshFn) {
        return Boolean(this.requestWindowGeometryRefreshFn(machineId))
      } else {
        return Boolean(getVirtioSocketWatcherServiceOrNull()?.requestWindowGeometryRefresh(machineId))
      }
    } catch {
      return false
    }
  }

  private buildCacheKey (req: {
    machineId: string
    format: PreviewImageFormat
    width: number
    height: number
    quality: number
    privacyMode: PreviewPrivacyMode
    geometryKey: string
  }): string {
    return `${req.machineId}:${req.format}:${req.width}x${req.height}:q${req.quality}:${req.privacyMode}:${req.geometryKey}`
  }

  private computeGeometryKey (windows: WindowGeometrySnapshot | null): string {
    if (!windows || !windows.reliable) return 'unreliable'
    const rectSig = windows.rects
      .map((r) => `${r.kind[0]}:${r.x},${r.y},${r.width}x${r.height}:${r.icon_id ?? ''}`)
      .join('|')
    const iconCount = Object.keys(windows.icons ?? {}).length
    return `${windows.screen_width}x${windows.screen_height}:i${iconCount}:${rectSig}`
  }

  private storeCache (key: string, result: VmPreviewResult, now: number): void {
    if (!this.cache.has(key) && this.cache.size >= this.maxEntries) {
      let oldestKey: string | null = null
      let oldestAccess = Number.POSITIVE_INFINITY
      for (const [k, v] of this.cache) {
        if (v.lastAccessedAt < oldestAccess) {
          oldestAccess = v.lastAccessedAt
          oldestKey = k
        }
      }
      if (oldestKey !== null) {
        this.cache.delete(oldestKey)
      }
    }
    this.cache.set(key, {
      result,
      storedAt: now,
      lastAccessedAt: now
    })
  }

  public invalidateMachine (machineId: string): void {
    const prefix = `${machineId}:`
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key)
      }
    }
  }

  public clearCache (): void {
    this.cache.clear()
  }

  public getCacheSize (): number {
    return this.cache.size
  }

  public async getPreview (req: VmPreviewRequest): Promise<VmPreviewResult> {
    const format: PreviewImageFormat = req.format === 'webp' ? 'webp' : 'jpeg'
    const width = Math.max(160, Math.min(1280, Math.trunc(req.width ?? DEFAULT_WIDTH)))
    const height = Math.max(160, Math.min(1280, Math.trunc(req.height ?? DEFAULT_HEIGHT)))
    const quality = Math.max(40, Math.min(95, Math.trunc(req.quality ?? DEFAULT_QUALITY)))
    const vmKey = (req.vmKey ?? req.machineId).trim()

    const windows = req.privacyMode === 'windows'
      ? this.lookupWindowGeometry(req.machineId)
      : null
    const geometryKey = req.privacyMode === 'windows'
      ? this.computeGeometryKey(windows)
      : 'none'

    const key = this.buildCacheKey({
      machineId: req.machineId,
      format,
      width,
      height,
      quality,
      privacyMode: req.privacyMode,
      geometryKey
    })

    const now = Date.now()
    const cached = this.cache.get(key)
    const effectiveTtlMs = cached?.result.privacyApplied === 'full_fallback'
      ? Math.min(this.ttlMs, FALLBACK_TTL_MS)
      : this.ttlMs
    const staleFallback = Boolean(
      cached &&
      req.privacyMode === 'windows' &&
      cached.result.privacyApplied === 'full_fallback' &&
      windows?.reliable
    )
    if (!req.forceRefresh && cached && !staleFallback && now - cached.storedAt < effectiveTtlMs) {
      cached.lastAccessedAt = now
      return { ...cached.result, cacheHit: true }
    }

    // Deduplicate concurrent dashboard requests for the same VM thumbnail.
    const existingFlight = this.inFlight.get(key)
    if (existingFlight) {
      const res = await existingFlight
      return { ...res, cacheHit: true }
    }

    const work = this.fetchUpstreamThumbnail({
      machineId: req.machineId,
      vmKey,
      format,
      width,
      height,
      quality,
      privacyMode: req.privacyMode,
      shmPath: req.shmPath,
      forceRefresh: Boolean(req.forceRefresh),
      priorCached: cached?.result ?? null,
      cacheKey: key
    })

    this.inFlight.set(key, work)
    try {
      return await work
    } finally {
      if (this.inFlight.get(key) === work) {
        this.inFlight.delete(key)
      }
    }
  }

  private async fetchUpstreamThumbnail (params: {
    machineId: string
    vmKey: string
    format: PreviewImageFormat
    width: number
    height: number
    quality: number
    privacyMode: PreviewPrivacyMode
    shmPath?: string | null
    forceRefresh: boolean
    priorCached: VmPreviewResult | null
    cacheKey: string
  }): Promise<VmPreviewResult> {
    const hostUrl = this.resolveHostUrl()
    if (!hostUrl) {
      throw new VmPreviewUnavailableError('InfiniGPU host daemon URL is not configured', 503)
    }

    let windows: WindowGeometrySnapshot | null = null
    if (params.privacyMode === 'windows') {
      windows = this.lookupWindowGeometry(params.machineId)
      if (!windows) {
        // Trigger immediate HyperBus snapshot request; if the guest agent is connected,
        // wait briefly (<=400ms) so the very first preview renders privacy cards + icons
        // instead of flashing a transient full-screen blur fallback.
        const requested = this.triggerWindowGeometryRefresh(params.machineId)
        if (requested) {
          const deadline = Date.now() + GEOMETRY_WAIT_MAX_MS
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, GEOMETRY_WAIT_POLL_MS))
            windows = this.lookupWindowGeometry(params.machineId)
            if (windows?.reliable) break
          }
        }
      }
    }

    const body: Record<string, unknown> = {
      width: params.width,
      height: params.height,
      format: params.format,
      quality: params.quality,
      privacy_mode: params.privacyMode,
      force_refresh: params.forceRefresh
    }

    const shmPath = this.resolveShmPath(params.vmKey, params.shmPath)
    if (shmPath) {
      body.shm_path = shmPath
    }
    if (windows) {
      body.windows = {
        screen_width: windows.screen_width,
        screen_height: windows.screen_height,
        reliable: windows.reliable,
        rects: windows.rects,
        ...(windows.icons && Object.keys(windows.icons).length > 0 ? { icons: windows.icons } : {})
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    }
    const secret = this.resolveSecret()
    if (secret) {
      headers['x-infinigpu-secret'] = secret
    }
    if (params.priorCached && !params.forceRefresh) {
      headers['If-None-Match'] = params.priorCached.etag
    }

    const url = `${hostUrl}/vm/${encodeURIComponent(params.vmKey)}/thumbnail`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.upstreamTimeoutMs)

    try {
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      })

      const now = Date.now()
      if (resp.status === 304 && params.priorCached) {
        const refreshed: VmPreviewResult = {
          ...params.priorCached,
          cacheHit: true
        }
        this.storeCache(params.cacheKey, refreshed, now)
        return refreshed
      }

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '')
        debug.debug(`Upstream thumbnail returned HTTP ${resp.status} for VM ${params.machineId}: ${errText}`)
        throw new VmPreviewUnavailableError(
          `Preview not available for VM ${params.machineId}`,
          resp.status === 404 ? 404 : 502
        )
      }

      const arrayBuf = await resp.arrayBuffer()
      const bytes = Buffer.from(arrayBuf)
      if (bytes.length === 0) {
        throw new VmPreviewUnavailableError('Empty thumbnail response from host daemon', 502)
      }

      const contentTypeHeader = (resp.headers.get('content-type') ?? '').toLowerCase()
      const contentType: 'image/jpeg' | 'image/webp' = contentTypeHeader.includes('webp')
        ? 'image/webp'
        : 'image/jpeg'
      const etag = resp.headers.get('etag') || `"thumb-${params.machineId}-${now}"`
      const frameSeq = Number.parseInt(resp.headers.get('x-infinibay-frame-seq') ?? '0', 10) || 0
      const privacyApplied = normalizePrivacyApplied(
        resp.headers.get('x-infinibay-privacy-applied'),
        params.privacyMode
      )
      const capturedAtMs = Number.parseInt(resp.headers.get('x-infinibay-captured-at') ?? '', 10)
      const capturedAtIso = Number.isFinite(capturedAtMs) && capturedAtMs > 0
        ? new Date(capturedAtMs).toISOString()
        : new Date(now).toISOString()
      const respWidth = Number.parseInt(resp.headers.get('x-infinibay-thumb-width') ?? '', 10) || params.width
      const respHeight = Number.parseInt(resp.headers.get('x-infinibay-thumb-height') ?? '', 10) || params.height

      const result: VmPreviewResult = {
        bytes,
        contentType,
        format: contentType === 'image/webp' ? 'webp' : 'jpeg',
        etag,
        frameSeq,
        privacyApplied,
        capturedAtIso,
        width: respWidth,
        height: respHeight,
        cacheHit: false
      }

      this.storeCache(params.cacheKey, result, now)
      return result
    } catch (err) {
      if (err instanceof VmPreviewUnavailableError) {
        throw err
      }
      debug.debug(`Failed fetching thumbnail for VM ${params.machineId}: ${(err as Error).message}`)
      throw new VmPreviewUnavailableError('VM preview service unreachable', 503)
    } finally {
      clearTimeout(timer)
    }
  }
}

let singletonPreviewService: VmPreviewService | null = null

export function getVmPreviewService (): VmPreviewService {
  if (!singletonPreviewService) {
    singletonPreviewService = new VmPreviewService()
  }
  return singletonPreviewService
}
