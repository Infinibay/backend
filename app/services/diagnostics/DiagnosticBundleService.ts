import * as crypto from 'crypto'
import * as fs from 'fs'
import * as net from 'net'
import * as path from 'path'
import logger from '@main/logger'
import { buildTarGzArchive } from './ArchivePackager'
import { CanaryScanner } from './CanaryScanner'
import { DiagnosticCorrelator } from './DiagnosticCorrelator'
import { DiagnosticSanitizer } from './DiagnosticSanitizer'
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
  type CanaryGateReport,
  type DebugModeState,
  type DiagnosticBundleResult,
  type DiagnosticBundleSubject,
  type DiagnosticCheckResult,
  type DiagnosticFileEntry,
  type DiagnosticLayerId,
  type DiagnosticRunOptions,
  type DiagnosticStatus,
  type DiagnosticVmContext,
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
  collectors?: Partial<Record<DiagnosticLayerId, LayerCollectorFn>>
  /** Optional test hook applied to file entries after sanitization and before CanaryScanner. */
  beforeCanaryScanHook?: (files: DiagnosticFileEntry[]) => DiagnosticFileEntry[]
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
  enabledAtIso: string
  expiresAtIso: string
  expiresMonoMs: number
  targetsNotified: DebugModeState['targetsNotified']
}

const DEFAULT_BUNDLE_TTL_MS = 15 * 60 * 1000 // 15 minutes
const DEFAULT_MAX_CACHED_BUNDLES = 25
const DEFAULT_MIN_RUN_INTERVAL_MS = 3_000 // 3 seconds per VM
const DEFAULT_COLLECTOR_TIMEOUT_MS = 6_000
const MIN_DEBUG_TTL_MINUTES = 5
const MAX_DEBUG_TTL_MINUTES = 120
const DEFAULT_DEBUG_TTL_MINUTES = 30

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
  private readonly collectors: Record<DiagnosticLayerId, LayerCollectorFn>
  private readonly beforeCanaryScanHook?: (files: DiagnosticFileEntry[]) => DiagnosticFileEntry[]

  private readonly correlator = new DiagnosticCorrelator()
  private readonly summaryRenderer = new SummaryRenderer()

  private readonly bundleCache = new Map<string, CachedDiagnosticBundle>()
  private readonly lastRunByVm = new Map<string, number>()
  private readonly debugModes = new Map<string, InternalDebugEntry>()
  private readonly cleanupTimer: ReturnType<typeof setInterval>

  constructor (options: DiagnosticBundleServiceOptions = {}) {
    this.bundleTtlMs = options.bundleTtlMs ?? DEFAULT_BUNDLE_TTL_MS
    this.maxCachedBundles = options.maxCachedBundles ?? DEFAULT_MAX_CACHED_BUNDLES
    this.minRunIntervalMs = options.minRunIntervalMs ?? DEFAULT_MIN_RUN_INTERVAL_MS
    this.perCollectorTimeoutMs = options.perCollectorTimeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS
    this.beforeCanaryScanHook = options.beforeCanaryScanHook
    this.collectors = {
      L1: options.collectors?.L1 ?? collectL1Host,
      L2: options.collectors?.L2 ?? collectL2Vmm,
      L3: options.collectors?.L3 ?? collectL3Helios,
      L4: options.collectors?.L4 ?? collectL4InfiniGpu,
      L5: options.collectors?.L5 ?? collectL5Guest,
      L6: options.collectors?.L6 ?? collectL6ControlPlane
    }

    this.cleanupTimer = setInterval(() => {
      this.evictExpiredBundles()
      this.evictExpiredDebugModes()
    }, 60_000)
    this.cleanupTimer.unref?.()
  }

  public dispose (): void {
    clearInterval(this.cleanupTimer)
    this.bundleCache.clear()
    this.debugModes.clear()
    this.lastRunByVm.clear()
  }

  // --------------------------------------------------------------------------
  // Bounded Debug Mode Manager (clamped 5..120 min, auto-expiring)
  // --------------------------------------------------------------------------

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
    if (nowMono >= entry.expiresMonoMs) {
      this.debugModes.delete(vmId)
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

    const heliosUrl = (process.env.HELIOS_HOST_HTTP_URL || 'http://127.0.0.1:9454').replace(/\/+$/, '')
    const infiniUrl = (process.env.INFINIGPU_HOST_HTTP_URL || 'http://127.0.0.1:9444').replace(/\/+$/, '')

    const [hyperionSt, heliosSt, infiniSt] = await Promise.all([
      notifyHyperionDebugTrace(vmId, enabled, ttlSec),
      notifyHttpDebugTrace(
        `${heliosUrl}/v1/vms/${encodeURIComponent(vmId)}/debug-trace`,
        'X-Helios-Secret',
        process.env.HELIOS_CONTROL_SECRET?.trim() ?? '',
        { enabled, ttl_sec: ttlSec }
      ),
      notifyHttpDebugTrace(
        `${infiniUrl}/vm/${encodeURIComponent(vmId)}/debug-trace`,
        'X-InfiniGPU-Secret',
        (process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim(),
        { enabled, ttl_sec: ttlSec }
      )
    ])

    const targetsNotified: DebugModeState['targetsNotified'] = {
      hyperion: hyperionSt,
      heliosHost: heliosSt,
      infiniGpuHost: infiniSt
    }

    if (!enabled) {
      this.debugModes.delete(vmId)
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
      enabledAtIso: new Date(nowMs).toISOString(),
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      expiresMonoMs,
      targetsNotified
    }
    this.debugModes.set(vmId, entry)

    return this.getDebugMode(vmId)
  }

  private evictExpiredDebugModes (): void {
    const nowMono = monotonicNowMs()
    for (const [vmId, entry] of this.debugModes) {
      if (nowMono >= entry.expiresMonoMs) {
        this.debugModes.delete(vmId)
      }
    }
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

    const collectorOptions: DiagnosticRunOptions = {
      ...options,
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
            summary: `El recolector ${layerId} no completó a tiempo o arrojó error (${errMsg}).`,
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
    // Stage 2: Cross-Layer Root-Cause Correlation (RC-01..RC-08)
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
      canaryGate: optimisticCanary
    })
    const sanitizedSummaryMd = sanitizer.scrubString(rawSummaryMd)

    const reportObj = {
      schema_version: 'infinibay.diag.v1',
      bundle_id: bundleId,
      generated_date_utc: generatedDateUtc,
      overall_status: overallStatus,
      counts: totalCounts,
      subject: sanitizedSubject,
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
      makeFileEntry('report.json', JSON.stringify(reportObj, null, 2), 'application/json')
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
      downloadFilename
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
}

let singletonService: DiagnosticBundleService | null = null

export function getDiagnosticBundleService (): DiagnosticBundleService {
  if (!singletonService) {
    singletonService = new DiagnosticBundleService()
  }
  return singletonService
}
