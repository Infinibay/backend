import * as crypto from 'crypto'
import * as fs from 'fs'
import * as net from 'net'
import * as path from 'path'
import logger from '@main/logger'
import { buildTarGzArchive } from './ArchivePackager'
import { CanaryScanner } from './CanaryScanner'
import { DiagnosticCorrelator } from './DiagnosticCorrelator'
import { DiagnosticSanitizer } from './DiagnosticSanitizer'
import {
  buildGpuBottleneckCheck,
  profileGpuBottlenecks,
  synthesizeGpuBottleneckFromChecks
} from './GpuBottleneckProfiler'
import { SummaryRenderer } from './SummaryRenderer'
import { collectL1Host } from './collectors/L1HostCollector'
import { collectL2Vmm } from './collectors/L2VmmCollector'
import { collectL3Helios } from './collectors/L3HeliosCollector'
import { collectL4InfiniGpu } from './collectors/L4InfiniGpuCollector'
import { collectL5Guest } from './collectors/L5GuestCollector'
import { collectL6ControlPlane } from './collectors/L6ControlPlaneCollector'
import {
  CANONICAL_LAYER_ORDER,
  LAYER_METADATA,
  type CachedClientSnapshot,
  type CachedOfflineGuestDiag,
  type CanaryGateReport,
  type ClientTelemetrySnapshot,
  type DebugModeState,
  type DiagnosticBundleResult,
  type DiagnosticBundleSubject,
  type DiagnosticCheckResult,
  type DiagnosticFileEntry,
  type DiagnosticLayerId,
  type DiagnosticRunOptions,
  type DiagnosticStatus,
  type DiagnosticVmContext,
  type EvidenceValue,
  type GpuBottleneckReport,
  type LayerReport
} from './types'

const debug = logger.child({ module: 'diagnostic-bundle-service' })

export type LayerCollectorFn = (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions
) => Promise<DiagnosticCheckResult[]>

export interface DiagnosticBundleServiceOptions {
  bundleTtlMs?: number
  maxCachedBundles?: number
  minRunIntervalMs?: number
  perCollectorTimeoutMs?: number
  clientSnapshotTtlMs?: number
  offlineGuestDiagTtlMs?: number
  offlineUploadTokenTtlMs?: number
  reaperIntervalMs?: number
  debugStateFilePath?: string
  disableDebugStatePersistence?: boolean
  notifyDebugTargets?: (
    vmId: string,
    enabled: boolean,
    ttlSec: number
  ) => Promise<DebugModeState['targetsNotified']>
  collectors?: Partial<Record<DiagnosticLayerId, LayerCollectorFn>>
  /** Optional test hook applied to file entries after sanitization and before CanaryScanner. */
  beforeCanaryScanHook?: (files: DiagnosticFileEntry[]) => DiagnosticFileEntry[]
  /** Optional override for live GPU benchmark profiler (used in tests). */
  gpuBenchmarkRunner?: (
    vm: DiagnosticVmContext,
    options: {
      clientSnapshot?: CachedClientSnapshot | null
      offlineGuestDiag?: CachedOfflineGuestDiag | null
      registerDynamicCanary?: (secret: string, label?: string) => void
    }
  ) => Promise<GpuBottleneckReport>
}

export class DiagnosticValidationError extends Error {
  constructor (message: string) {
    super(message)
    this.name = 'DiagnosticValidationError'
  }
}

export class DiagnosticPayloadTooLargeError extends Error {
  public readonly maxBytes: number

  constructor (maxBytes: number) {
    super(`Diagnostic payload exceeds maximum allowed size (${maxBytes} bytes)`)
    this.name = 'DiagnosticPayloadTooLargeError'
    this.maxBytes = maxBytes
  }
}

export class DiagnosticRateLimitError extends Error {
  public readonly retryAfterMs: number

  constructor (retryAfterMs: number) {
    super(`Diagnostic run rate-limited; retry in ${Math.ceil(retryAfterMs / 1000)}s`)
    this.name = 'DiagnosticRateLimitError'
    this.retryAfterMs = retryAfterMs
  }
}

export class DiagnosticCanaryBlockedError extends Error {
  public readonly canaryGate: CanaryGateReport

  constructor (canaryGate: CanaryGateReport) {
    super('Diagnostic bundle blocked by fail-closed Zero-PII Canary Gate')
    this.name = 'DiagnosticCanaryBlockedError'
    this.canaryGate = canaryGate
  }
}

export class DiagnosticUploadTokenNotFoundError extends Error {
  constructor (message = 'Offline diagnostic upload token not found') {
    super(message)
    this.name = 'DiagnosticUploadTokenNotFoundError'
  }
}

export class DiagnosticUploadTokenExpiredError extends Error {
  constructor (message = 'Offline diagnostic upload token has expired or already been used') {
    super(message)
    this.name = 'DiagnosticUploadTokenExpiredError'
  }
}

export interface OfflineUploadTokenEntry {
  token: string
  vmId: string
  userId: string
  vmCtx: DiagnosticVmContext
  createdAtMs: number
  expiresAtMs: number
  expiresAtIso: string
}

export interface OfflineGuestDiagStatus {
  present: boolean
  os: string | null
  receivedAt: string | null
  expiresAt: string | null
}

export interface CachedDiagnosticBundle {
  bundleId: string
  vmId: string
  creatorUserId: string
  createdAtMs: number
  expiresAtMs: number
  result: DiagnosticBundleResult
  archiveBuffer: Buffer
}

interface InternalDebugEntry {
  vmId: string
  ttlMinutes: number
  enabledAtMs: number
  expiresAtMs: number
  enabledAtIso: string
  expiresAtIso: string
  expiresMonoMs: number
  targetsNotified: DebugModeState['targetsNotified']
}

interface PersistedDebugEntry {
  vmId: string
  enabledAtMs: number
  expiresAtMs: number
  ttlMinutes: number
}

export const MAX_OFFLINE_GUEST_DIAG_BYTES = 128 * 1024 // 128 KiB
const DEFAULT_BUNDLE_TTL_MS = 15 * 60 * 1000 // 15 minutes
const DEFAULT_CLIENT_SNAPSHOT_TTL_MS = 10 * 60 * 1000 // 10 minutes
const DEFAULT_OFFLINE_GUEST_DIAG_TTL_MS = 15 * 60 * 1000 // 15 minutes
const DEFAULT_OFFLINE_UPLOAD_TOKEN_TTL_MS = 5 * 60 * 1000 // 5 minutes
const CONSUMED_UPLOAD_TOKEN_RETAIN_MS = 15 * 60 * 1000 // 15 minutes (for 410 Gone replay feedback)
const MAX_ACTIVE_UPLOAD_TOKENS = 256
const DEFAULT_MAX_CACHED_BUNDLES = 25
const DEFAULT_MIN_RUN_INTERVAL_MS = 3_000 // 3 seconds per VM
const DEFAULT_COLLECTOR_TIMEOUT_MS = 6_000
const DEFAULT_REAPER_INTERVAL_MS = 60_000
const MIN_DEBUG_TTL_MINUTES = 5
const MAX_DEBUG_TTL_MINUTES = 120
const DEFAULT_DEBUG_TTL_MINUTES = 30

const CLIENT_SNAPSHOT_ALLOWED_KEYS = new Set([
  'client_type',
  'client_os',
  'client_version',
  'protocol_version',
  'decoder_backend',
  'hwdec_active',
  'cuvid_pipe_enabled',
  'rtt_p50_ms',
  'rtt_p95_ms',
  'jitter_ms',
  'decode_p95_ms',
  'trapped_frames',
  'p_frame_drops',
  'pacer_wired',
  'audio_underruns',
  'audio_stereo_aligned',
  'abi_version_hex',
  'self_test_ok',
  'fps',
  'usb_err'
])

const OFFLINE_GUEST_ALLOWED_CHECK_KEYS: Record<string, 'number' | 'string' | 'boolean'> = {
  viosock_pnp_err: 'number',
  viosock_driver_ver: 'string',
  wsp_service_state: 'string',
  wsp_start_type: 'string',
  infiniservice_state: 'string',
  infiniservice_depends_on_wsp: 'boolean',
  helios_agent_state: 'string',
  helios_agent_pipe_ok: 'boolean',
  helios_shm_driver: 'string',
  helios_shm_loaded: 'boolean',
  helios_shm_dev_present: 'boolean',
  helios_broker_sock_present: 'boolean',
  helios_kmd_driver: 'string',
  wddm_version: 'string',
  wddm_pci_device_ok: 'boolean',
  wddm_driver_version_major: 'number',
  wddm_allowlist_restricting_defaults: 'boolean',
  default_gpu_accel_ok: 'boolean',
  gpu_accel_mode: 'string',
  gpu_accel_api_d3d11: 'boolean',
  gpu_accel_api_opengl: 'boolean',
  gpu_accel_api_d3d12: 'boolean',
  gpu_accel_api_vulkan: 'boolean',
  gpu_accel_egl_ok: 'boolean',
  gpu_accel_browser_policy_ok: 'boolean',
  gpu_accel_software_fallback: 'boolean',
  linux_vk_renderer: 'string',
  linux_gl_renderer: 'string',
  linux_zink_active: 'boolean',
  linux_helios_icd_ok: 'boolean',
  linux_mesa_override_absent: 'boolean',
  umd11_loaded: 'boolean',
  umd12_loaded: 'boolean',
  ogl_loaded: 'boolean',
  d3d11_rpc_flush_ms: 'number',
  tdr_4101_count: 'number',
  minidump_count: 'number',
  dxdiag_d3d_accel: 'string',
  helios_vga_driver: 'string',
  helios_vga_hz: 'number',
  khronos_reg_ok: 'boolean',
  vulkan_icd_json_present: 'boolean',
  helios_vk_icd_so_present: 'boolean',
  vulkan_driver_name: 'string',
  dxvk_present: 'boolean',
  hvci_enabled: 'boolean',
  secure_boot_enabled: 'boolean',
  testsigning_enabled: 'boolean',
  display_server: 'string',
  pipewire_sink_state: 'string'
}

function resolveDefaultDebugStateFilePath (): string {
  if (process.env.INFINIBAY_DEBUG_STATE_PATH?.trim()) {
    return process.env.INFINIBAY_DEBUG_STATE_PATH.trim()
  }
  if (process.env.NODE_ENV !== 'test') {
    const primaryDir = '/opt/infinibay'
    try {
      if (fs.existsSync(primaryDir)) {
        fs.accessSync(primaryDir, fs.constants.W_OK)
        return path.join(primaryDir, 'debug-mode-state.json')
      }
    } catch {
      // Fallback to /tmp below
    }
  }
  return '/tmp/infinibay-debug-mode-state.json'
}

function validateClientSnapshotPayload (raw: unknown): ClientTelemetrySnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DiagnosticValidationError('Client snapshot payload must be a JSON object')
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!CLIENT_SNAPSHOT_ALLOWED_KEYS.has(key)) {
      throw new DiagnosticValidationError(`Disallowed field in client snapshot: ${key}`)
    }
  }

  const readTokenStr = (key: string, maxLen: number, fallback: string): string => {
    const v = obj[key]
    if (v === undefined) return fallback
    if (typeof v !== 'string') {
      throw new DiagnosticValidationError(`Field "${key}" must be a string`)
    }
    const trimmed = v.trim()
    if (trimmed.length === 0 || trimmed.length > maxLen || !/^[a-zA-Z0-9._+-]+$/.test(trimmed)) {
      throw new DiagnosticValidationError(`Field "${key}" contains invalid characters or length`)
    }
    return trimmed
  }

  const readBoundedNum = (key: string, min: number, max: number, integer: boolean, fallback = 0): number => {
    const v = obj[key]
    if (v === undefined) return fallback
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new DiagnosticValidationError(`Field "${key}" must be a finite number`)
    }
    if (integer && !Number.isInteger(v)) {
      throw new DiagnosticValidationError(`Field "${key}" must be an integer`)
    }
    if (v < min || v > max) {
      throw new DiagnosticValidationError(`Field "${key}" out of bounds [${min}..${max}]`)
    }
    return v
  }

  const readBool = (key: string, fallback = false): boolean => {
    const v = obj[key]
    if (v === undefined) return fallback
    if (typeof v !== 'boolean') {
      throw new DiagnosticValidationError(`Field "${key}" must be a boolean`)
    }
    return v
  }

  return {
    client_type: readTokenStr('client_type', 32, 'unknown'),
    client_os: readTokenStr('client_os', 32, 'unknown'),
    client_version: readTokenStr('client_version', 48, 'unknown'),
    protocol_version: readBoundedNum('protocol_version', 0, 1000, true, 0),
    decoder_backend: readTokenStr('decoder_backend', 32, 'unknown'),
    hwdec_active: readBool('hwdec_active', false),
    cuvid_pipe_enabled: readBool('cuvid_pipe_enabled', false),
    rtt_p50_ms: readBoundedNum('rtt_p50_ms', 0, 60_000, false, 0),
    rtt_p95_ms: readBoundedNum('rtt_p95_ms', 0, 60_000, false, 0),
    jitter_ms: readBoundedNum('jitter_ms', 0, 60_000, false, 0),
    decode_p95_ms: readBoundedNum('decode_p95_ms', 0, 60_000, false, 0),
    trapped_frames: readBoundedNum('trapped_frames', 0, 10_000_000, true, 0),
    p_frame_drops: readBoundedNum('p_frame_drops', 0, 10_000_000, true, 0),
    pacer_wired: readBool('pacer_wired', true),
    audio_underruns: readBoundedNum('audio_underruns', 0, 10_000_000, true, 0),
    fps: readBoundedNum('fps', 0, 1000, false, 0),
    usb_err: readBoundedNum('usb_err', 0, 10_000_000, true, 0)
  }
}

const LAYER_FILE_NAMES: Record<DiagnosticLayerId, string> = {
  L1: 'layers/L1-host.json',
  L2: 'layers/L2-vmm.json',
  L3: 'layers/L3-helios.json',
  L4: 'layers/L4-infinigpu.json',
  L5: 'layers/L5-guest.json',
  L6: 'layers/L6-control-plane.json'
}

function monotonicNowMs (): number {
  return Number(process.hrtime.bigint() / BigInt(1000000))
}

function sha256Hex (data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function computeStatusFromCounts (counts: { fail: number; warn: number; pass: number }): DiagnosticStatus {
  if (counts.fail > 0) return 'fail'
  if (counts.warn > 0) return 'warn'
  if (counts.pass > 0) return 'pass'
  return 'skip'
}

function countChecks (checks: DiagnosticCheckResult[]): {
  total: number
  pass: number
  warn: number
  fail: number
  skip: number
} {
  let pass = 0
  let warn = 0
  let fail = 0
  let skip = 0
  for (const c of checks) {
    if (c.status === 'pass') pass++
    else if (c.status === 'warn') warn++
    else if (c.status === 'fail') fail++
    else skip++
  }
  return { total: checks.length, pass, warn, fail, skip }
}

async function runWithTimeout<T> (
  fn: () => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function notifyHttpDebugTrace (
  url: string,
  secretHeaderName: string,
  secretValue: string,
  body: Record<string, unknown>
): Promise<'ok' | 'unsupported' | 'error'> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 500)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (secretValue) headers[secretHeaderName] = secretValue

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    })
    if (res.ok) return 'ok'
    if (res.status === 404 || res.status === 405) return 'unsupported'
    return 'error'
  } catch {
    return 'error'
  } finally {
    clearTimeout(timer)
  }
}

function notifyHyperionDebugTrace (
  vmId: string,
  enabled: boolean,
  ttlSec: number
): Promise<'ok' | 'unsupported' | 'skipped' | 'error'> {
  const runDir = (process.env.INFINIBAY_HYPERION_RUN_DIR || '/run/hyperion').replace(/\/+$/, '')
  const candidates = [path.join(runDir, `${vmId}.ctl`), path.join(runDir, `${vmId}.sock`)]
  const sockPath = candidates.find(p => fs.existsSync(p))
  if (!sockPath) return Promise.resolve('skipped')

  return new Promise((resolve) => {
    const sock = net.createConnection({ path: sockPath })
    let settled = false
    let buf = ''
    const done = (st: 'ok' | 'unsupported' | 'error'): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve(st)
    }
    const timer = setTimeout(() => done('error'), 500)
    const reqId = `dbg-${Date.now()}`
    sock.once('connect', () => {
      sock.write(JSON.stringify({ id: reqId, op: 'vm.debug.set_trace', enabled, ttl_sec: ttlSec }) + '\n')
    })
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          try {
            const msg = JSON.parse(line) as { event?: string; id?: string | number; ok?: boolean; error?: string }
            if (msg.event && msg.id === undefined) {
              nl = buf.indexOf('\n')
              continue
            }
            if (msg.ok) {
              done('ok')
              return
            }
            const errStr = String(msg.error ?? '').toLowerCase()
            done(errStr.includes('unknown') || errStr.includes('unsupported') ? 'unsupported' : 'error')
            return
          } catch {
            // ignore
          }
        }
        nl = buf.indexOf('\n')
      }
    })
    sock.once('error', () => done('error'))
  })
}

export class DiagnosticBundleService {
  private readonly bundleTtlMs: number
  private readonly maxCachedBundles: number
  private readonly minRunIntervalMs: number
  private readonly perCollectorTimeoutMs: number
  private readonly clientSnapshotTtlMs: number
  private readonly offlineGuestDiagTtlMs: number
  private readonly offlineUploadTokenTtlMs: number
  private readonly debugStateFilePath: string | null
  private readonly notifyTargetsImpl: (
    vmId: string,
    enabled: boolean,
    ttlSec: number
  ) => Promise<DebugModeState['targetsNotified']>
  private readonly collectors: Record<DiagnosticLayerId, LayerCollectorFn>
  private readonly beforeCanaryScanHook?: (files: DiagnosticFileEntry[]) => DiagnosticFileEntry[]
  private readonly gpuBenchmarkRunner: (
    vm: DiagnosticVmContext,
    options: {
      clientSnapshot?: CachedClientSnapshot | null
      offlineGuestDiag?: CachedOfflineGuestDiag | null
      registerDynamicCanary?: (secret: string, label?: string) => void
    }
  ) => Promise<GpuBottleneckReport>

  private readonly correlator = new DiagnosticCorrelator()
  private readonly summaryRenderer = new SummaryRenderer()

  private readonly bundleCache = new Map<string, CachedDiagnosticBundle>()
  private readonly lastRunByVm = new Map<string, number>()
  private readonly lastBenchmarkByVm = new Map<string, number>()
  private readonly debugModes = new Map<string, InternalDebugEntry>()
  private readonly clientSnapshots = new Map<string, CachedClientSnapshot>()
  private readonly offlineGuestDiags = new Map<string, CachedOfflineGuestDiag>()
  private readonly offlineUploadTokens = new Map<string, OfflineUploadTokenEntry>()
  private readonly consumedUploadTokens = new Map<string, number>()
  private readonly cleanupTimer: ReturnType<typeof setInterval>

  constructor (options: DiagnosticBundleServiceOptions = {}) {
    this.bundleTtlMs = options.bundleTtlMs ?? DEFAULT_BUNDLE_TTL_MS
    this.maxCachedBundles = options.maxCachedBundles ?? DEFAULT_MAX_CACHED_BUNDLES
    this.minRunIntervalMs = options.minRunIntervalMs ?? DEFAULT_MIN_RUN_INTERVAL_MS
    this.perCollectorTimeoutMs = options.perCollectorTimeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS
    this.clientSnapshotTtlMs = options.clientSnapshotTtlMs ?? DEFAULT_CLIENT_SNAPSHOT_TTL_MS
    this.offlineGuestDiagTtlMs = options.offlineGuestDiagTtlMs ?? DEFAULT_OFFLINE_GUEST_DIAG_TTL_MS
    this.offlineUploadTokenTtlMs = options.offlineUploadTokenTtlMs ?? DEFAULT_OFFLINE_UPLOAD_TOKEN_TTL_MS
    this.debugStateFilePath = options.disableDebugStatePersistence
      ? null
      : (options.debugStateFilePath ?? resolveDefaultDebugStateFilePath())
    this.notifyTargetsImpl = options.notifyDebugTargets ?? this.defaultNotifyDebugTargets.bind(this)
    this.beforeCanaryScanHook = options.beforeCanaryScanHook
    this.gpuBenchmarkRunner = options.gpuBenchmarkRunner ?? profileGpuBottlenecks
    this.collectors = {
      L1: options.collectors?.L1 ?? collectL1Host,
      L2: options.collectors?.L2 ?? collectL2Vmm,
      L3: options.collectors?.L3 ?? collectL3Helios,
      L4: options.collectors?.L4 ?? collectL4InfiniGpu,
      L5: options.collectors?.L5 ?? collectL5Guest,
      L6: options.collectors?.L6 ?? collectL6ControlPlane
    }

    this.loadPersistedDebugModes()

    const reaperMs = options.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS
    this.cleanupTimer = setInterval(() => {
      this.evictExpiredBundles()
      this.evictExpiredSnapshots()
      void this.reapExpiredDebugModes()
    }, reaperMs)
    this.cleanupTimer.unref?.()
  }

  public dispose (): void {
    clearInterval(this.cleanupTimer)
    for (const item of this.bundleCache.values()) {
      item.archiveBuffer.fill(0)
    }
    this.bundleCache.clear()
    this.debugModes.clear()
    this.clientSnapshots.clear()
    this.offlineGuestDiags.clear()
    this.offlineUploadTokens.clear()
    this.consumedUploadTokens.clear()
    this.lastRunByVm.clear()
    this.lastBenchmarkByVm.clear()
  }

  private async defaultNotifyDebugTargets (
    vmId: string,
    enabled: boolean,
    ttlSec: number
  ): Promise<DebugModeState['targetsNotified']> {
    const heliosUrl = (process.env.HELIOS_HOST_HTTP_URL || 'http://127.0.0.1:9454').replace(/\/+$/, '')
    const infiniUrl = (process.env.INFINIGPU_HOST_HTTP_URL || 'http://127.0.0.1:9444').replace(/\/+$/, '')

    const [hyperionSt, heliosSt, infiniSt] = await Promise.all([
      notifyHyperionDebugTrace(vmId, enabled, ttlSec),
      notifyHttpDebugTrace(
        `${heliosUrl}/v1/vms/${encodeURIComponent(vmId)}/debug-trace`,
        'X-Helios-Secret',
        (process.env.HELIOS_CONTROL_SECRET || process.env.HELIOS_AUTH_SECRET || process.env.HELIOS_SECRET || '').trim(),
        { enabled, ttl_sec: ttlSec }
      ),
      notifyHttpDebugTrace(
        `${infiniUrl}/vm/${encodeURIComponent(vmId)}/debug-trace`,
        'X-InfiniGPU-Secret',
        (process.env.INFINIGPU_CONTROL_SECRET || process.env.INFINIGPU_SECRET || process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim(),
        { enabled, ttl_sec: ttlSec }
      )
    ])

    return {
      hyperion: hyperionSt,
      heliosHost: heliosSt,
      infiniGpuHost: infiniSt
    }
  }

  // --------------------------------------------------------------------------
  // Bounded Debug Mode Manager (clamped 5..120 min, persisted & auto-reaped)
  // --------------------------------------------------------------------------

  private persistDebugModes (): void {
    if (!this.debugStateFilePath) return
    try {
      const entries: PersistedDebugEntry[] = []
      for (const entry of this.debugModes.values()) {
        // Strictly Zero-PII: only { vmId, enabledAtMs, expiresAtMs, ttlMinutes }
        entries.push({
          vmId: entry.vmId,
          enabledAtMs: entry.enabledAtMs,
          expiresAtMs: entry.expiresAtMs,
          ttlMinutes: entry.ttlMinutes
        })
      }
      const dir = path.dirname(this.debugStateFilePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      const tmpPath = `${this.debugStateFilePath}.tmp-${process.pid}`
      fs.writeFileSync(tmpPath, JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmpPath, this.debugStateFilePath)
    } catch (err) {
      debug.debug(`Could not persist debug-mode state file: ${err instanceof Error ? err.message : 'err'}`)
    }
  }

  private loadPersistedDebugModes (): void {
    if (!this.debugStateFilePath) return
    try {
      if (!fs.existsSync(this.debugStateFilePath)) return
      const raw = fs.readFileSync(this.debugStateFilePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return

      const nowMs = Date.now()
      const nowMono = monotonicNowMs()
      const expiredOnStartup: string[] = []

      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Partial<PersistedDebugEntry>
        if (
          typeof rec.vmId !== 'string' ||
          !rec.vmId.trim() ||
          typeof rec.enabledAtMs !== 'number' ||
          typeof rec.expiresAtMs !== 'number' ||
          typeof rec.ttlMinutes !== 'number'
        ) {
          continue
        }
        const remainingMs = rec.expiresAtMs - nowMs
        if (remainingMs <= 0) {
          expiredOnStartup.push(rec.vmId)
          continue
        }
        this.debugModes.set(rec.vmId, {
          vmId: rec.vmId,
          ttlMinutes: rec.ttlMinutes,
          enabledAtMs: rec.enabledAtMs,
          expiresAtMs: rec.expiresAtMs,
          enabledAtIso: new Date(rec.enabledAtMs).toISOString(),
          expiresAtIso: new Date(rec.expiresAtMs).toISOString(),
          expiresMonoMs: nowMono + remainingMs,
          targetsNotified: {
            hyperion: 'skipped',
            heliosHost: 'skipped',
            infiniGpuHost: 'skipped'
          }
        })
      }

      if (expiredOnStartup.length > 0) {
        this.persistDebugModes()
        for (const vmId of expiredOnStartup) {
          void this.notifyTargetsImpl(vmId, false, 0).catch(() => {})
        }
      }
    } catch (err) {
      debug.debug(`Could not reload debug-mode state file: ${err instanceof Error ? err.message : 'err'}`)
    }
  }

  public getDebugMode (vmId: string): DebugModeState {
    const entry = this.debugModes.get(vmId)
    if (!entry) {
      return {
        vmId,
        enabled: false,
        ttlMinutes: 0,
        enabledAtIso: null,
        expiresAtIso: null,
        remainingSeconds: 0,
        targetsNotified: {
          hyperion: 'skipped',
          heliosHost: 'skipped',
          infiniGpuHost: 'skipped'
        }
      }
    }

    const nowMono = monotonicNowMs()
    if (nowMono >= entry.expiresMonoMs || Date.now() >= entry.expiresAtMs) {
      this.debugModes.delete(vmId)
      this.persistDebugModes()
      void this.notifyTargetsImpl(vmId, false, 0).catch(() => {})
      return {
        vmId,
        enabled: false,
        ttlMinutes: 0,
        enabledAtIso: null,
        expiresAtIso: null,
        remainingSeconds: 0,
        targetsNotified: {
          hyperion: 'skipped',
          heliosHost: 'skipped',
          infiniGpuHost: 'skipped'
        }
      }
    }

    return {
      vmId,
      enabled: true,
      ttlMinutes: entry.ttlMinutes,
      enabledAtIso: entry.enabledAtIso,
      expiresAtIso: entry.expiresAtIso,
      remainingSeconds: Math.max(0, Math.ceil((entry.expiresMonoMs - nowMono) / 1000)),
      targetsNotified: { ...entry.targetsNotified }
    }
  }

  public async setDebugMode (
    vmId: string,
    enabled: boolean,
    rawTtlMinutes?: number
  ): Promise<DebugModeState> {
    const ttlMinutes = enabled
      ? Math.max(
          MIN_DEBUG_TTL_MINUTES,
          Math.min(
            MAX_DEBUG_TTL_MINUTES,
            Number.isFinite(rawTtlMinutes) ? Math.round(rawTtlMinutes as number) : DEFAULT_DEBUG_TTL_MINUTES
          )
        )
      : 0

    const ttlSec = ttlMinutes * 60
    const targetsNotified = await this.notifyTargetsImpl(vmId, enabled, ttlSec)

    if (!enabled) {
      this.debugModes.delete(vmId)
      this.persistDebugModes()
      return {
        vmId,
        enabled: false,
        ttlMinutes: 0,
        enabledAtIso: null,
        expiresAtIso: null,
        remainingSeconds: 0,
        targetsNotified
      }
    }

    const nowMs = Date.now()
    const expiresAtMs = nowMs + ttlSec * 1000
    const expiresMonoMs = monotonicNowMs() + ttlSec * 1000
    const entry: InternalDebugEntry = {
      vmId,
      ttlMinutes,
      enabledAtMs: nowMs,
      expiresAtMs,
      enabledAtIso: new Date(nowMs).toISOString(),
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      expiresMonoMs,
      targetsNotified
    }
    this.debugModes.set(vmId, entry)
    this.persistDebugModes()

    return this.getDebugMode(vmId)
  }

  /**
   * Reaps all expired Debug Mode entries and sends `enabled: false` to
   * hyperion / helios-host / infinigpu-host. Called every 60s by the unref'd reaper timer.
   */
  public async reapExpiredDebugModes (): Promise<string[]> {
    const nowMono = monotonicNowMs()
    const nowMs = Date.now()
    const expiredVmIds: string[] = []
    for (const [vmId, entry] of this.debugModes) {
      if (nowMono >= entry.expiresMonoMs || nowMs >= entry.expiresAtMs) {
        this.debugModes.delete(vmId)
        expiredVmIds.push(vmId)
      }
    }
    if (expiredVmIds.length > 0) {
      this.persistDebugModes()
      await Promise.all(
        expiredVmIds.map(vmId =>
          this.notifyTargetsImpl(vmId, false, 0).catch(() => ({
            hyperion: 'error' as const,
            heliosHost: 'error' as const,
            infiniGpuHost: 'error' as const
          }))
        )
      )
    }
    return expiredVmIds
  }

  // --------------------------------------------------------------------------
  // Client Telemetry Snapshot Cache (L4-CLI-01, 10-min RAM TTL) &
  // Tier 3 Offline Guest Diag Cache (L5-OFFLINE-01, 15-min RAM TTL)
  // --------------------------------------------------------------------------

  private evictExpiredSnapshots (): void {
    const now = Date.now()
    for (const [vmId, snap] of this.clientSnapshots) {
      if (snap.expiresAtMs <= now) this.clientSnapshots.delete(vmId)
    }
    for (const [vmId, diag] of this.offlineGuestDiags) {
      if (diag.expiresAtMs <= now) this.offlineGuestDiags.delete(vmId)
    }
    for (const [token, entry] of this.offlineUploadTokens) {
      if (entry.expiresAtMs <= now) {
        this.offlineUploadTokens.delete(token)
        this.consumedUploadTokens.set(token, now + CONSUMED_UPLOAD_TOKEN_RETAIN_MS)
      }
    }
    for (const [token, retainUntilMs] of this.consumedUploadTokens) {
      if (retainUntilMs <= now) this.consumedUploadTokens.delete(token)
    }
  }

  public storeClientSnapshot (
    vm: DiagnosticVmContext,
    rawPayload: unknown
  ): { accepted: true; expiresAt: string } {
    const validated = validateClientSnapshotPayload(rawPayload)

    const sanitizer = new DiagnosticSanitizer({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      nodeId: vm.nodeId,
      nodeName: vm.nodeName,
      userId: vm.userId,
      userEmail: vm.ownerEmail,
      userName: vm.ownerName,
      departmentId: vm.departmentId,
      departmentName: vm.departmentName
    })
    const scrubbed = sanitizer.scrubValue(validated)

    const canary = new CanaryScanner({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      ownerEmail: vm.ownerEmail,
      ownerName: vm.ownerName,
      nodeName: vm.nodeName,
      departmentName: vm.departmentName
    })
    const gate = canary.scan([
      { path: 'client-snapshot.json', content: JSON.stringify(scrubbed) }
    ])
    if (!gate.passed) {
      throw new DiagnosticCanaryBlockedError(gate)
    }

    const nowMs = Date.now()
    const expiresAtMs = nowMs + this.clientSnapshotTtlMs
    const expiresAtIso = new Date(expiresAtMs).toISOString()
    this.clientSnapshots.set(vm.vmId, {
      vmId: vm.vmId,
      snapshot: scrubbed,
      uploadedAtIso: new Date(nowMs).toISOString(),
      expiresAtMs,
      expiresAtIso
    })
    return { accepted: true, expiresAt: expiresAtIso }
  }

  public getClientSnapshot (vmId: string): CachedClientSnapshot | null {
    const entry = this.clientSnapshots.get(vmId)
    if (!entry) return null
    if (entry.expiresAtMs <= Date.now()) {
      this.clientSnapshots.delete(vmId)
      return null
    }
    return entry
  }

  public storeOfflineGuestDiag (
    vm: DiagnosticVmContext,
    rawPayload: unknown
  ): {
    accepted: true
    os: string
    checksMergedCount: number
    expiresAt: string
    canaryGate: CanaryGateReport
  } {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new DiagnosticValidationError('Offline guest diagnostic payload must be a JSON object')
    }

    const serializedRaw = JSON.stringify(rawPayload)
    const rawBytes = Buffer.byteLength(serializedRaw, 'utf8')
    if (rawBytes > MAX_OFFLINE_GUEST_DIAG_BYTES) {
      throw new DiagnosticPayloadTooLargeError(MAX_OFFLINE_GUEST_DIAG_BYTES)
    }

    const canary = new CanaryScanner({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      ownerEmail: vm.ownerEmail,
      ownerName: vm.ownerName,
      nodeName: vm.nodeName,
      departmentName: vm.departmentName
    })

    // Stage A (Fail-Closed): Reject uploaded guest JSON immediately if ANY PII/secret is present!
    const rawGate = canary.scan([{ path: 'offline-guest-diag.json', content: serializedRaw }])
    if (!rawGate.passed) {
      debug.warn(
        `Fail-closed Canary Gate BLOCKED offline-guest-diag upload: ` +
        `hits=${rawGate.hitsCount} categories=${rawGate.categoriesHit.join(',')}`
      )
      throw new DiagnosticCanaryBlockedError(rawGate)
    }

    const obj = rawPayload as Record<string, unknown>
    const nestedChecks =
      obj.checks && typeof obj.checks === 'object' && !Array.isArray(obj.checks)
        ? (obj.checks as Record<string, unknown>)
        : {}

    const osRaw = typeof obj.os === 'string' && obj.os.trim() ? obj.os.trim().slice(0, 64) : (vm.os || 'unknown')
    const osVersionRaw = typeof obj.os_version === 'string' && obj.os_version.trim()
      ? obj.os_version.trim().slice(0, 64)
      : 'unknown'

    const extracted: Record<string, EvidenceValue> = {}
    for (const [key, expectedType] of Object.entries(OFFLINE_GUEST_ALLOWED_CHECK_KEYS)) {
      const val = key in nestedChecks ? nestedChecks[key] : obj[key]
      if (val === undefined || val === null) continue
      if (expectedType === 'number' && typeof val === 'number' && Number.isFinite(val)) {
        extracted[key] = val
      } else if (expectedType === 'boolean' && typeof val === 'boolean') {
        extracted[key] = val
      } else if (expectedType === 'string' && typeof val === 'string') {
        extracted[key] = val.trim().slice(0, 128)
      }
    }

    const checksMergedCount = Object.keys(extracted).length
    if (checksMergedCount === 0) {
      throw new DiagnosticValidationError('Offline guest diagnostic payload contained no recognized allowlisted checks')
    }

    // Stage B: Unconditionally pass every extracted byte through Host Stages 2-4 Zero-PII Sanitizer
    const sanitizer = new DiagnosticSanitizer({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      nodeId: vm.nodeId,
      nodeName: vm.nodeName,
      userId: vm.userId,
      userEmail: vm.ownerEmail,
      userName: vm.ownerName,
      departmentId: vm.departmentId,
      departmentName: vm.departmentName
    })
    const scrubbedChecks = sanitizer.scrubValue(extracted)
    const scrubbedOs = sanitizer.scrubString(osRaw, 'os')
    const scrubbedOsVersion = sanitizer.scrubString(osVersionRaw, 'os_version')

    // Stage C: Final Canary Gate verification on the scrubbed merged object before caching
    const finalGate = canary.scan([
      {
        path: 'offline-guest-diag.json',
        content: JSON.stringify({
          os: scrubbedOs,
          os_version: scrubbedOsVersion,
          checks: scrubbedChecks
        })
      }
    ])
    if (!finalGate.passed) {
      throw new DiagnosticCanaryBlockedError(finalGate)
    }

    const nowMs = Date.now()
    const expiresAtMs = nowMs + this.offlineGuestDiagTtlMs
    const expiresAtIso = new Date(expiresAtMs).toISOString()

    this.offlineGuestDiags.set(vm.vmId, {
      vmId: vm.vmId,
      os: scrubbedOs,
      osVersion: scrubbedOsVersion,
      checks: scrubbedChecks,
      checksCount: checksMergedCount,
      uploadedAtIso: new Date(nowMs).toISOString(),
      expiresAtMs,
      expiresAtIso
    })

    // Fresh guest diagnostic data arrived — allow immediate diagnostic re-run without hitting the 3s cooldown
    this.lastRunByVm.delete(vm.vmId)

    return {
      accepted: true,
      os: scrubbedOs,
      checksMergedCount,
      expiresAt: expiresAtIso,
      canaryGate: finalGate
    }
  }

  public ingestOfflineGuestDiag (
    vm: DiagnosticVmContext,
    rawPayload: unknown
  ): {
    accepted: true
    os: string
    checksMergedCount: number
    expiresAt: string
    canaryGate: CanaryGateReport
  } {
    return this.storeOfflineGuestDiag(vm, rawPayload)
  }

  public getOfflineGuestDiag (vmId: string): CachedOfflineGuestDiag | null {
    const entry = this.offlineGuestDiags.get(vmId)
    if (!entry) return null
    if (entry.expiresAtMs <= Date.now()) {
      this.offlineGuestDiags.delete(vmId)
      return null
    }
    return entry
  }

  public getOfflineGuestDiagStatus (vmId: string): OfflineGuestDiagStatus {
    const entry = this.getOfflineGuestDiag(vmId)
    if (!entry) {
      return {
        present: false,
        os: null,
        receivedAt: null,
        expiresAt: null
      }
    }
    return {
      present: true,
      os: entry.os,
      receivedAt: entry.uploadedAtIso,
      expiresAt: entry.expiresAtIso
    }
  }

  // --------------------------------------------------------------------------
  // Single-use 5-min Offline Guest Diagnostic Upload Tokens (RAM-only)
  // --------------------------------------------------------------------------

  public mintOfflineUploadToken (
    vmId: string,
    userId: string,
    vmCtx: DiagnosticVmContext
  ): { token: string; expiresAt: string } {
    this.evictExpiredSnapshots()
    while (this.offlineUploadTokens.size >= MAX_ACTIVE_UPLOAD_TOKENS) {
      const oldest = this.offlineUploadTokens.keys().next().value
      if (!oldest) break
      this.offlineUploadTokens.delete(oldest)
    }

    const token = crypto.randomBytes(32).toString('hex')
    const nowMs = Date.now()
    const expiresAtMs = nowMs + this.offlineUploadTokenTtlMs
    const expiresAtIso = new Date(expiresAtMs).toISOString()

    this.offlineUploadTokens.set(token, {
      token,
      vmId,
      userId,
      vmCtx,
      createdAtMs: nowMs,
      expiresAtMs,
      expiresAtIso
    })

    return { token, expiresAt: expiresAtIso }
  }

  public validateOfflineUploadToken (rawToken: string): OfflineUploadTokenEntry | null {
    const token = rawToken.trim()
    if (!/^[a-f0-9]{64}$/i.test(token)) return null
    const entry = this.offlineUploadTokens.get(token)
    if (!entry) return null
    if (entry.expiresAtMs <= Date.now()) {
      this.offlineUploadTokens.delete(token)
      this.consumedUploadTokens.set(token, Date.now() + CONSUMED_UPLOAD_TOKEN_RETAIN_MS)
      return null
    }
    return entry
  }

  public ingestOfflineGuestDiagWithToken (
    rawToken: string,
    rawPayload: unknown
  ): {
    accepted: true
    os: string
    checksMergedCount: number
    expiresAt: string
    canaryGate: CanaryGateReport
  } {
    const token = rawToken.trim()
    if (!/^[a-f0-9]{64}$/i.test(token)) {
      throw new DiagnosticUploadTokenNotFoundError()
    }

    const entry = this.offlineUploadTokens.get(token)
    if (!entry) {
      if (this.consumedUploadTokens.has(token)) {
        throw new DiagnosticUploadTokenExpiredError()
      }
      throw new DiagnosticUploadTokenNotFoundError()
    }

    const nowMs = Date.now()
    if (entry.expiresAtMs <= nowMs) {
      this.offlineUploadTokens.delete(token)
      this.consumedUploadTokens.set(token, nowMs + CONSUMED_UPLOAD_TOKEN_RETAIN_MS)
      throw new DiagnosticUploadTokenExpiredError()
    }

    // Runs full Zero-PII Sanitizer + fail-closed Canary Gate before consuming the single-use token
    const result = this.ingestOfflineGuestDiag(entry.vmCtx, rawPayload)

    // Consume token on successful ingestion so replays are rejected with 410 Gone
    this.offlineUploadTokens.delete(token)
    this.consumedUploadTokens.set(token, Date.now() + CONSUMED_UPLOAD_TOKEN_RETAIN_MS)
    return result
  }

  // --------------------------------------------------------------------------
  // Bundle Cache & LRU Eviction (15 min TTL, max 25 bundles)
  // --------------------------------------------------------------------------

  private evictExpiredBundles (): void {
    const now = Date.now()
    for (const [id, item] of this.bundleCache) {
      if (item.expiresAtMs <= now) {
        item.archiveBuffer.fill(0)
        this.bundleCache.delete(id)
      }
    }
  }

  private storeBundleInCache (entry: CachedDiagnosticBundle): void {
    this.evictExpiredBundles()
    while (this.bundleCache.size >= this.maxCachedBundles) {
      const oldestKey = this.bundleCache.keys().next().value
      if (!oldestKey) break
      const oldest = this.bundleCache.get(oldestKey)
      oldest?.archiveBuffer.fill(0)
      this.bundleCache.delete(oldestKey)
    }
    this.bundleCache.set(entry.bundleId, entry)
  }

  public getCachedBundle (bundleId: string): CachedDiagnosticBundle | null {
    this.evictExpiredBundles()
    const entry = this.bundleCache.get(bundleId)
    if (!entry) return null
    if (entry.expiresAtMs <= Date.now()) {
      entry.archiveBuffer.fill(0)
      this.bundleCache.delete(bundleId)
      return null
    }
    // Refresh LRU order
    this.bundleCache.delete(bundleId)
    this.bundleCache.set(bundleId, entry)
    return entry
  }

  // --------------------------------------------------------------------------
  // Main 4-Stage Diagnostic Pipeline
  // --------------------------------------------------------------------------

  public async runDiagnostics (
    vm: DiagnosticVmContext,
    creatorUserId: string,
    options: DiagnosticRunOptions = {}
  ): Promise<DiagnosticBundleResult> {
    const nowMs = Date.now()
    if (!options.bypassRateLimit && this.minRunIntervalMs > 0) {
      const last = this.lastRunByVm.get(vm.vmId)
      if (last !== undefined && nowMs - last < this.minRunIntervalMs) {
        throw new DiagnosticRateLimitError(this.minRunIntervalMs - (nowMs - last))
      }
    }
    this.lastRunByVm.set(vm.vmId, nowMs)

    const runStart = Date.now()
    const bundleId = `diag-${crypto.randomBytes(16).toString('hex')}`
    const generatedAtIso = new Date(runStart).toISOString()
    const generatedDateUtc = generatedAtIso.slice(0, 10)
    const expiresAtMs = runStart + this.bundleTtlMs
    const expiresAtIso = new Date(expiresAtMs).toISOString()

    // Dynamic canaries registered during collection (e.g. short-lived InfiniGPU probe ticket)
    const mintedTickets: string[] = []
    const sharedState: NonNullable<DiagnosticRunOptions['sharedState']> = {}
    const debugStateBefore = this.getDebugMode(vm.vmId)
    const clientSnapshot = options.clientSnapshot !== undefined
      ? options.clientSnapshot
      : this.getClientSnapshot(vm.vmId)
    const offlineGuestDiag = options.offlineGuestDiag !== undefined
      ? options.offlineGuestDiag
      : this.getOfflineGuestDiag(vm.vmId)

    const collectorOptions: DiagnosticRunOptions = {
      ...options,
      includeActiveProbes: options.includeActiveProbes !== false,
      debugModeActive: options.debugModeActive ?? debugStateBefore.enabled,
      clientSnapshot,
      offlineGuestDiag,
      sharedState,
      registerDynamicCanary: (secret: string) => {
        if (secret && !mintedTickets.includes(secret)) {
          mintedTickets.push(secret)
        }
        options.registerDynamicCanary?.(secret)
      }
    }

    // ------------------------------------------------------------------------
    // Stage 1: Parallel L1..L6 collection with strict per-collector isolation
    // ------------------------------------------------------------------------
    const layerReports = await Promise.all(
      CANONICAL_LAYER_ORDER.map(async (layerId): Promise<LayerReport> => {
        const meta = LAYER_METADATA[layerId]
        const t0 = Date.now()
        try {
          const checks = await runWithTimeout(
            () => this.collectors[layerId](vm, collectorOptions),
            this.perCollectorTimeoutMs,
            `Collector ${layerId}`
          )
          const counts = countChecks(checks)
          return {
            layer: layerId,
            canonicalKey: meta.canonicalKey,
            title: meta.title,
            status: computeStatusFromCounts(counts),
            counts,
            durationMs: Date.now() - t0,
            checks
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'collector_error'
          const fallbackCheck: DiagnosticCheckResult = {
            id: `${layerId}-ERR-01`,
            layer: layerId,
            title: `${meta.title} — Collector Timeout/Error`,
            status: 'fail',
            severity: 'warning',
            summary: `Collector ${layerId} did not complete in time or threw an error (${errMsg}).`,
            evidence: { collector_error: true },
            durationMs: Date.now() - t0
          }
          const counts = countChecks([fallbackCheck])
          return {
            layer: layerId,
            canonicalKey: meta.canonicalKey,
            title: meta.title,
            status: 'fail',
            counts,
            durationMs: Date.now() - t0,
            checks: [fallbackCheck],
            error: errMsg
          }
        }
      })
    )

    // ------------------------------------------------------------------------
    // Stage 1b: Synthesize End-to-End GPU Pipeline Bottleneck Profile (`L4-BNK-01`)
    // Zero extra latency — reuses already-collected L1..L5 signals & telemetry!
    // ------------------------------------------------------------------------
    const preSynthesisChecks = layerReports.flatMap(l => l.checks)
    const rawGpuBottleneck = synthesizeGpuBottleneckFromChecks(vm, preSynthesisChecks, collectorOptions)
    const bottleneckCheck = buildGpuBottleneckCheck(rawGpuBottleneck)
    const l4Report = layerReports.find(l => l.layer === 'L4')
    if (l4Report) {
      l4Report.checks.push(bottleneckCheck)
      l4Report.counts = countChecks(l4Report.checks)
      l4Report.status = computeStatusFromCounts(l4Report.counts)
    }

    // ------------------------------------------------------------------------
    // Stage 2: Cross-Layer Root-Cause Correlation (RC-01..RC-11)
    // ------------------------------------------------------------------------
    const allRawChecks = layerReports.flatMap(l => l.checks)
    const correlation = this.correlator.correlate(allRawChecks)
    const totalCounts = countChecks(allRawChecks)
    const overallStatus = computeStatusFromCounts(totalCounts)

    const debugState = this.getDebugMode(vm.vmId)
    const subject: DiagnosticBundleSubject = {
      vmPseudo: 'vm-01',
      nodePseudo: 'node-01',
      os: vm.os || 'unknown',
      status: vm.status || 'unknown',
      hypervisor: (process.env.INFINIBAY_HYPERVISOR ?? 'hyperion').toLowerCase() === 'qemu' ? 'qemu' : 'hyperion',
      vcpuCount: vm.cpuCores,
      ramGb: vm.ramGB,
      gpuMode: vm.configuration?.gpuMode ?? 'none',
      graphicProtocol: vm.configuration?.graphicProtocol ?? 'vnc',
      debugModeActive: debugState.enabled,
      debugModeRemainingSec: debugState.remainingSeconds
    }

    // ------------------------------------------------------------------------
    // Stage 3: In-RAM 4-Stage Zero-PII Sanitization + Fail-Closed Canary Gate
    // ------------------------------------------------------------------------
    const sanitizer = new DiagnosticSanitizer({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      nodeId: vm.nodeId,
      nodeName: vm.nodeName,
      userId: vm.userId,
      userEmail: vm.ownerEmail,
      userName: vm.ownerName,
      departmentId: vm.departmentId,
      departmentName: vm.departmentName,
      extraSecrets: mintedTickets
    })

    const sanitizedLayers = sanitizer.scrubValue(layerReports)
    const sanitizedRootCauses = sanitizer.scrubValue(correlation.rootCauses)
    const sanitizedStandalone = sanitizer.scrubValue(correlation.standaloneFindings)
    const sanitizedSubject = sanitizer.scrubValue(subject)
    const sanitizedGpuBottleneck = sanitizer.scrubValue(rawGpuBottleneck)
    const sanitizationCounts = sanitizer.getStats()

    // Preliminary Canary Gate placeholder for rendering summary.md (updated after real scan if needed;
    // since fail-closed blocks whenever hitsCount > 0, passing bundles always have 0 hits!)
    const optimisticCanary: CanaryGateReport = {
      passed: true,
      hitsCount: 0,
      checkedBytes: 0,
      categoriesScanned: 8,
      categoriesHit: []
    }

    const rawSummaryMd = this.summaryRenderer.render({
      bundleId,
      generatedDateUtc,
      overallStatus,
      counts: totalCounts,
      subject: sanitizedSubject,
      rootCauses: sanitizedRootCauses,
      standaloneFindings: sanitizedStandalone,
      layers: sanitizedLayers,
      canaryGate: optimisticCanary,
      gpuBottleneck: sanitizedGpuBottleneck
    })
    const sanitizedSummaryMd = sanitizer.scrubString(rawSummaryMd)

    const reportObj = {
      schema_version: 'infinibay.diag.v1',
      bundle_id: bundleId,
      generated_date_utc: generatedDateUtc,
      overall_status: overallStatus,
      counts: totalCounts,
      client_snapshot_present: clientSnapshot !== null,
      offline_guest_diag_present: offlineGuestDiag !== null,
      subject: sanitizedSubject,
      gpu_bottleneck: sanitizedGpuBottleneck,
      root_causes: sanitizedRootCauses,
      standalone_findings: sanitizedStandalone,
      suppressed_cascade_ids: correlation.suppressedCheckIds,
      layers: sanitizedLayers
    }

    const makeFileEntry = (
      filePath: string,
      content: string,
      contentType: DiagnosticFileEntry['contentType']
    ): DiagnosticFileEntry => {
      const bytes = Buffer.byteLength(content, 'utf8')
      return {
        path: filePath,
        content,
        bytes,
        sha256: sha256Hex(content),
        contentType
      }
    }

    let files: DiagnosticFileEntry[] = [
      makeFileEntry('summary.md', sanitizedSummaryMd, 'text/markdown'),
      makeFileEntry('report.json', JSON.stringify(reportObj, null, 2), 'application/json'),
      makeFileEntry('bottleneck.json', JSON.stringify(sanitizedGpuBottleneck, null, 2), 'application/json')
    ]

    for (const layerReport of sanitizedLayers) {
      files.push(
        makeFileEntry(
          LAYER_FILE_NAMES[layerReport.layer],
          JSON.stringify(layerReport, null, 2),
          'application/json'
        )
      )
    }

    const manifestObj = {
      schema_version: 'infinibay.diag.manifest.v1',
      bundle_id: bundleId,
      generated_date_utc: generatedDateUtc,
      vm_pseudo: 'vm-01',
      node_pseudo: 'node-01',
      sanitization_counts: sanitizationCounts,
      guarantees: {
        no_usernames_or_emails: true,
        no_vm_or_host_names: true,
        no_ips_or_macs: true,
        no_tokens_or_secrets: true,
        no_window_titles_or_screenshots: true
      },
      files: files.map(f => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
    }
    files.push(makeFileEntry('manifest.json', JSON.stringify(manifestObj, null, 2), 'application/json'))

    if (this.beforeCanaryScanHook) {
      files = this.beforeCanaryScanHook(files)
    }

    // Fail-closed Zero-PII Canary Gate scans EVERY byte of EVERY file!
    const canaryScanner = new CanaryScanner({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      ownerEmail: vm.ownerEmail,
      ownerName: vm.ownerName,
      nodeName: vm.nodeName,
      departmentName: vm.departmentName,
      mintedTickets
    })

    const canaryGate = canaryScanner.scan(files.map(f => ({ path: f.path, content: f.content })))
    if (!canaryGate.passed) {
      debug.warn(
        `Fail-closed Canary Gate BLOCKED diagnostic bundle ${bundleId}: ` +
        `hits=${canaryGate.hitsCount} categories=${canaryGate.categoriesHit.join(',')}`
      )
      throw new DiagnosticCanaryBlockedError(canaryGate)
    }

    // ------------------------------------------------------------------------
    // Stage 4: Deterministic In-RAM `.tar.gz` Packaging & Bounded LRU Cache
    // ------------------------------------------------------------------------
    const archiveBuffer = buildTarGzArchive(
      files.map(f => ({ path: f.path, content: f.content })),
      { rootPrefix: `infinibay-${bundleId}` }
    )
    const archiveSha256 = sha256Hex(archiveBuffer)
    const downloadFilename = `infinibay-${bundleId}.tar.gz`

    const result: DiagnosticBundleResult = {
      bundleId,
      vmPseudo: 'vm-01',
      nodePseudo: 'node-01',
      generatedDateUtc,
      generatedAtIso,
      expiresAtIso,
      overallStatus,
      durationMs: Date.now() - runStart,
      counts: totalCounts,
      subject: sanitizedSubject,
      rootCauses: sanitizedRootCauses,
      standaloneFindings: sanitizedStandalone,
      layers: sanitizedLayers,
      canaryGate,
      sanitizationCounts,
      summaryMarkdown: sanitizedSummaryMd,
      files,
      archiveSizeBytes: archiveBuffer.length,
      archiveSha256,
      downloadFilename,
      clientSnapshotPresent: clientSnapshot !== null,
      offlineGuestDiagPresent: offlineGuestDiag !== null,
      gpuBottleneck: sanitizedGpuBottleneck
    }

    this.storeBundleInCache({
      bundleId,
      vmId: vm.vmId,
      creatorUserId,
      createdAtMs: runStart,
      expiresAtMs,
      result,
      archiveBuffer
    })

    return result
  }

  /**
   * Executes the fast (~1–3s) live GPU Pipeline Bottleneck Profiler & Benchmark
   * with per-VM rate limiting, dynamic ticket canary tracking, Zero-PII scrubbing,
   * and fail-closed Canary Gate enforcement.
   */
  public async runGpuBenchmark (
    vm: DiagnosticVmContext,
    options: { bypassRateLimit?: boolean } = {}
  ): Promise<{ ok: true; report: GpuBottleneckReport; canaryGate: CanaryGateReport }> {
    const nowMs = Date.now()
    if (!options.bypassRateLimit && this.minRunIntervalMs > 0) {
      const last = this.lastBenchmarkByVm.get(vm.vmId)
      if (last !== undefined && nowMs - last < this.minRunIntervalMs) {
        throw new DiagnosticRateLimitError(this.minRunIntervalMs - (nowMs - last))
      }
    }
    this.lastBenchmarkByVm.set(vm.vmId, nowMs)

    const mintedTickets: string[] = []
    const clientSnapshot = this.getClientSnapshot(vm.vmId)
    const offlineGuestDiag = this.getOfflineGuestDiag(vm.vmId)

    const rawReport = await this.gpuBenchmarkRunner(vm, {
      clientSnapshot,
      offlineGuestDiag,
      registerDynamicCanary: (secret: string) => {
        if (secret && !mintedTickets.includes(secret)) {
          mintedTickets.push(secret)
        }
      }
    })

    const sanitizer = new DiagnosticSanitizer({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      nodeId: vm.nodeId,
      nodeName: vm.nodeName,
      userId: vm.userId,
      userEmail: vm.ownerEmail,
      userName: vm.ownerName,
      departmentId: vm.departmentId,
      departmentName: vm.departmentName,
      extraSecrets: mintedTickets
    })
    const scrubbedReport = sanitizer.scrubValue(rawReport)

    let scanFiles: DiagnosticFileEntry[] = [
      {
        path: 'bottleneck.json',
        content: JSON.stringify(scrubbedReport, null, 2),
        bytes: 0,
        sha256: '',
        contentType: 'application/json'
      }
    ]
    if (this.beforeCanaryScanHook) {
      scanFiles = this.beforeCanaryScanHook(scanFiles)
    }

    const canaryScanner = new CanaryScanner({
      vmId: vm.vmId,
      vmName: vm.vmName,
      internalName: vm.internalName,
      ownerEmail: vm.ownerEmail,
      ownerName: vm.ownerName,
      nodeName: vm.nodeName,
      departmentName: vm.departmentName,
      mintedTickets
    })
    const canaryGate = canaryScanner.scan(scanFiles.map(f => ({ path: f.path, content: f.content })))
    if (!canaryGate.passed) {
      debug.warn(
        `Fail-closed Canary Gate BLOCKED GPU benchmark report for VM: ` +
        `hits=${canaryGate.hitsCount} categories=${canaryGate.categoriesHit.join(',')}`
      )
      throw new DiagnosticCanaryBlockedError(canaryGate)
    }

    return {
      ok: true,
      report: scrubbedReport,
      canaryGate
    }
  }
}

let singletonService: DiagnosticBundleService | null = null

export function getDiagnosticBundleService (): DiagnosticBundleService {
  if (!singletonService) {
    singletonService = new DiagnosticBundleService()
  }
  return singletonService
}
