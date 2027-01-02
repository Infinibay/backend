import * as fs from 'fs'
import * as path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getInfiniGpuSessionManager } from '@services/console/InfiniGpuSessionManager'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext, EvidenceMap } from '../types'

const execFileAsync = promisify(execFile)

/** Sustained bitrate / VBV overshoot thresholds (Mbps), multi-vendor neutral (NVENC / AMD VCN / Intel QSV). */
export const BITRATE_OVERSHOOT_1080P_MBPS = 35
export const BITRATE_OVERSHOOT_OVERALL_MBPS = 55

interface InfiniGpuTelemetryPayload {
  gpus?: Array<{
    gpu_index?: number
    render_node?: string
    vram_total_mb?: number
    vram_used_mb?: number
    vram_usable_mb?: number
    vram_burst_free_mb?: number
    utilization_pct?: number
    temperature_c?: number
    active_vms?: number
  }>
  active_sessions?: Array<{
    vm_id?: string
    codec?: string
    width?: number
    height?: number
    fps?: number
    stream_bitrate_mbps?: number
    bitrate_mbps?: number
    bitrate_kbps?: number
    target_bitrate_mbps?: number
  }>
  attached_bridges?: Array<{
    vm_id?: string
    connected?: boolean
    fb_width?: number
    fb_height?: number
    frames_captured?: number
  }>
  encoder_stats?: {
    backend?: string
    hw_enabled?: boolean
    nvenc_active?: boolean
    vaapi_active?: boolean
    software_fallback?: boolean
    frames_encoded?: number
    avg_encode_us?: number
    bytes_encoded?: number
    nvenc_encoders?: number
    stream_bitrate_mbps?: number
    bitrate_mbps?: number
    bitrate_kbps?: number
  }
  helios_present?: {
    active_surfaces?: number
    zero_copy_surfaces?: number
    frames_presented?: number
    frames_zero_copy?: number
    frames_fallback_staging?: number
    demote_desktop_events?: number
    last_encode_us?: number
    in_flight_presents?: number
  }
}

function extractBitrateMbps (src: Record<string, unknown> | null | undefined): number | null {
  if (!src) return null
  if (typeof src.stream_bitrate_mbps === 'number' && Number.isFinite(src.stream_bitrate_mbps) && src.stream_bitrate_mbps > 0) {
    return src.stream_bitrate_mbps
  }
  if (typeof src.bitrate_mbps === 'number' && Number.isFinite(src.bitrate_mbps) && src.bitrate_mbps > 0) {
    return src.bitrate_mbps
  }
  if (typeof src.bitrate_kbps === 'number' && Number.isFinite(src.bitrate_kbps) && src.bitrate_kbps > 0) {
    return src.bitrate_kbps / 1000
  }
  return null
}

async function fetchInfiniGpuJson (
  baseUrl: string,
  route: string,
  timeoutMs = 2000,
  method: 'GET' | 'POST' = 'GET',
  body?: Record<string, unknown>
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = {}
  const secret = (process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim()
  if (secret) {
    headers['X-InfiniGPU-Secret'] = secret
  }
  if (body) {
    headers['Content-Type'] = 'application/json'
  }

  try {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    })
    const text = await res.text()
    let data: unknown
    try {
      data = text ? JSON.parse(text) : undefined
    } catch {
      data = undefined
    }
    return { ok: res.ok, status: res.status, data }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : 'fetch_error' }
  } finally {
    clearTimeout(timer)
  }
}

function findHeadlessDiagBinary (): string | null {
  const candidates = [
    process.env.INFINIGPU_DIAG_BIN || '/opt/infinibay/infinigpu-diag',
    '/opt/infinibay/infinigpu-prebuilt/infinigpu-diag',
    '/workspace/infinigpu/prebuilt/infinigpu-diag',
    '/workspace/infinigpu/dm/infinigpu-client-core/target/infinigpu-client-core'
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // continue
    }
  }
  return null
}

export async function collectL4InfiniGpu (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []
  const baseUrl = (process.env.INFINIGPU_HOST_HTTP_URL || 'http://127.0.0.1:9444').replace(/\/+$/, '')
  const protocol = (vm.configuration?.graphicProtocol || 'vnc').toLowerCase()
  const isInfiniGpuVm = protocol === 'infinigpu'
  const isRunning = vm.status.toLowerCase() === 'running'

  // 1. L4-HOST-01: infinigpu-host /health, /telemetry & /diag/gpu-caps
  let telemetry: InfiniGpuTelemetryPayload | null = null
  let gpuCaps: Record<string, unknown> | null = null
  let infiniReachable = false
  {
    const t0 = Date.now()
    const [health, telem, capsRes] = await Promise.all([
      fetchInfiniGpuJson(baseUrl, '/health'),
      fetchInfiniGpuJson(baseUrl, '/telemetry'),
      fetchInfiniGpuJson(baseUrl, '/diag/gpu-caps')
    ])

    if (capsRes.ok && capsRes.data && typeof capsRes.data === 'object') {
      gpuCaps = capsRes.data as Record<string, unknown>
      if (options.sharedState) {
        if (typeof gpuCaps.version === 'string' && gpuCaps.version) {
          options.sharedState.infiniGpuVersion = gpuCaps.version
        }
        if (typeof gpuCaps.proto_ver === 'number' && gpuCaps.proto_ver > 0) {
          options.sharedState.infiniGpuProtoVer = gpuCaps.proto_ver
        }
      }
    }

    if (!health.ok) {
      checks.push({
        id: 'L4-HOST-01',
        layer: 'L4',
        title: 'InfiniGPU Host Control Plane (:9444)',
        status: isInfiniGpuVm ? 'fail' : 'skip',
        severity: isInfiniGpuVm ? 'critical' : 'info',
        summary: isInfiniGpuVm
          ? `infinigpu-host is not responding at ${baseUrl}/health (${health.error ?? `HTTP ${health.status}`}).`
          : 'infinigpu-host is inactive and this desktop does not use the infinigpu protocol.',
        evidence: {
          infinigpu_reachable: false,
          health_http_status: health.status,
          protocol
        },
        recommendation: isInfiniGpuVm
          ? 'Check the infinibay-infinigpu-host container or recreate GPU sidecars if infinibay-backend was restarted.'
          : undefined,
        durationMs: Date.now() - t0
      })
    } else {
      infiniReachable = true
      telemetry = (telem.ok && telem.data && typeof telem.data === 'object')
        ? (telem.data as InfiniGpuTelemetryPayload)
        : null
      const healthObj = (health.data && typeof health.data === 'object')
        ? (health.data as Record<string, unknown>)
        : {}

      const bridges = telemetry?.attached_bridges ?? []
      const vmBridge = bridges.find(b => b.vm_id === vm.vmId || b.vm_id === vm.internalName)
      const sessions = telemetry?.active_sessions ?? []
      const vmSessions = sessions.filter(s => s.vm_id === vm.vmId || s.vm_id === vm.internalName)

      if (options.sharedState && telemetry) {
        const gpusList = telemetry.gpus ?? []
        const targetNode = vm.configuration?.gpuRenderNode
        const matchedGpu = (targetNode ? gpusList.find(g => g.render_node === targetNode) : undefined) ?? gpusList[0]
        if (matchedGpu) {
          options.sharedState.hostGpuTelemetry = {
            utilizationPct: typeof matchedGpu.utilization_pct === 'number' ? matchedGpu.utilization_pct : null,
            temperatureC: typeof matchedGpu.temperature_c === 'number' ? matchedGpu.temperature_c : null,
            vramUsedMb: typeof matchedGpu.vram_used_mb === 'number' ? matchedGpu.vram_used_mb : null,
            vramUsableMb: typeof matchedGpu.vram_usable_mb === 'number' ? matchedGpu.vram_usable_mb : null,
            vramBurstFreeMb: typeof matchedGpu.vram_burst_free_mb === 'number' ? matchedGpu.vram_burst_free_mb : null,
            activeVms: typeof matchedGpu.active_vms === 'number' ? matchedGpu.active_vms : null
          }
        }
        if (telemetry.helios_present) {
          const hp = telemetry.helios_present
          options.sharedState.hprsTelemetry = {
            activeSurfaces: Number(hp.active_surfaces ?? 0),
            zeroCopySurfaces: Number(hp.zero_copy_surfaces ?? 0),
            framesPresented: Number(hp.frames_presented ?? 0),
            framesZeroCopy: Number(hp.frames_zero_copy ?? 0),
            framesFallbackStaging: Number(hp.frames_fallback_staging ?? 0),
            inFlightPresents: Number(hp.in_flight_presents ?? 0),
            demoteDesktopEvents: Number(hp.demote_desktop_events ?? 0)
          }
        }
      }

      checks.push({
        id: 'L4-HOST-01',
        layer: 'L4',
        title: 'InfiniGPU Host Control Plane (:9444)',
        status: 'pass',
        severity: 'info',
        summary: `infinigpu-host healthy (GPUs=${Number(healthObj.gpus ?? 0)}, sessions=${sessions.length}, bridge_attached=${Boolean(vmBridge)}).`,
        evidence: {
          infinigpu_reachable: true,
          health_http_status: health.status,
          telemetry_ok: telem.ok,
          gpu_caps_ok: gpuCaps !== null,
          host_gpus: Number(healthObj.gpus ?? telemetry?.gpus?.length ?? 0),
          active_sessions_total: sessions.length,
          vm_active_sessions: vmSessions.length,
          vm_bridge_attached: Boolean(vmBridge),
          vm_bridge_connected: Boolean(vmBridge?.connected),
          vm_frames_captured: Number(vmBridge?.frames_captured ?? 0)
        },
        durationMs: Date.now() - t0
      })
    }
  }

  // 2. L4-ENC-01: Hardware Encoder (NVENC / VA-API vs Software Fallback, enriched by /diag/gpu-caps)
  {
    const t0 = Date.now()
    const enc = telemetry?.encoder_stats
    if (!enc && !gpuCaps) {
      checks.push({
        id: 'L4-ENC-01',
        layer: 'L4',
        title: 'Hardware Video Encoder (NVENC / VA-API)',
        status: 'skip',
        severity: 'info',
        summary: 'encoder_stats telemetry and /diag/gpu-caps unavailable on infinigpu-host.',
        evidence: { encoder_stats_available: false, gpu_caps_available: false },
        durationMs: Date.now() - t0
      })
    } else {
      const nvencAvailable = Boolean(gpuCaps?.nvenc_available ?? enc?.nvenc_active ?? false)
      const vaapiAvailable = Boolean(gpuCaps?.vaapi_available ?? enc?.vaapi_active ?? false)
      const rawBackend = String(enc?.backend ?? gpuCaps?.encoder_backend ?? gpuCaps?.preferred_encoder ?? 'unknown')
      const backendName =
        rawBackend && rawBackend !== 'unknown'
          ? rawBackend
          : nvencAvailable
            ? 'nvenc'
            : vaapiAvailable
              ? 'vaapi'
              : gpuCaps
                ? 'software'
                : 'unknown'

      const swFallback =
        enc?.software_fallback === true ||
        enc?.hw_enabled === false ||
        (gpuCaps !== null && !nvencAvailable && !vaapiAvailable) ||
        /soft|x264|raw|cpu/i.test(backendName)

      if (options.sharedState) {
        const existingBitrate = options.sharedState.encoderTelemetry?.streamBitrateMbps ?? null
        options.sharedState.encoderTelemetry = {
          avgEncodeUs: typeof enc?.avg_encode_us === 'number' ? enc.avg_encode_us : null,
          minEncodeUs: null,
          maxEncodeUs: null,
          bytesEncoded: typeof enc?.bytes_encoded === 'number' ? enc.bytes_encoded : null,
          framesEncoded: typeof enc?.frames_encoded === 'number' ? enc.frames_encoded : null,
          nvencAvailable,
          vaapiAvailable,
          softwareFallback: swFallback,
          backend: backendName,
          streamBitrateMbps: existingBitrate
        }
      }

      checks.push({
        id: 'L4-ENC-01',
        layer: 'L4',
        title: 'Hardware Video Encoder (NVENC / VA-API)',
        status: swFallback ? 'warn' : 'pass',
        severity: swFallback ? 'warning' : 'info',
        summary: swFallback
          ? `Encoder running in software fallback (${backendName}); NVENC/VA-API disabled or degraded.`
          : `Hardware encoder operational (${backendName}, nvenc=${nvencAvailable}, vaapi=${vaapiAvailable}, frames=${enc?.frames_encoded ?? 0}).`,
        evidence: {
          encoder_backend: backendName,
          nvenc_available: nvencAvailable,
          vaapi_available: vaapiAvailable,
          gpu_caps_available: gpuCaps !== null,
          software_fallback: swFallback,
          frames_encoded: Number(enc?.frames_encoded ?? 0),
          avg_encode_us: Number(enc?.avg_encode_us ?? 0)
        },
        recommendation: swFallback
          ? 'Verify staged NVENC libraries or VA-API drivers (mesa-va-drivers / intel-media-va-driver-non-free).'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 2b. L4-ENC-02: Isolated __diag_ephemeral__ active probe (zero-reorder/HPRS/audio/input)
  {
    const t0 = Date.now()
    if (options.includeActiveProbes === false) {
      checks.push({
        id: 'L4-ENC-02',
        layer: 'L4',
        title: 'InfiniGPU Ephemeral Active Probe (Encoder / HPRS / Audio / Input)',
        status: 'skip',
        severity: 'info',
        summary: 'Active probes disabled (`includeActiveProbes=false`).',
        evidence: { active_probes_enabled: false },
        durationMs: Date.now() - t0
      })
    } else if (!infiniReachable) {
      checks.push({
        id: 'L4-ENC-02',
        layer: 'L4',
        title: 'InfiniGPU Ephemeral Active Probe (Encoder / HPRS / Audio / Input)',
        status: 'skip',
        severity: 'info',
        summary: 'infinigpu-host unreachable; active probe skipped.',
        evidence: { infinigpu_reachable: false },
        durationMs: Date.now() - t0
      })
    } else {
      const probeRes = await fetchInfiniGpuJson(
        baseUrl,
        '/diag/active-probe',
        3000,
        'POST',
        { vm_id: '__diag_ephemeral__' }
      )
      if (probeRes.status === 404 || probeRes.status === 405) {
        checks.push({
          id: 'L4-ENC-02',
          layer: 'L4',
          title: 'InfiniGPU Ephemeral Active Probe (Encoder / HPRS / Audio / Input)',
          status: 'skip',
          severity: 'info',
          summary: 'Endpoint /diag/active-probe not supported in this infinigpu-host version.',
          evidence: { endpoint_supported: false, http_status: probeRes.status },
          durationMs: Date.now() - t0
        })
      } else if (!probeRes.ok || !probeRes.data || typeof probeRes.data !== 'object') {
        checks.push({
          id: 'L4-ENC-02',
          layer: 'L4',
          title: 'InfiniGPU Ephemeral Active Probe (Encoder / HPRS / Audio / Input)',
          status: 'fail',
          severity: 'critical',
          summary: `InfiniGPU active probe failed (${probeRes.error ?? `HTTP ${probeRes.status}`}).`,
          evidence: { endpoint_supported: true, http_status: probeRes.status, probe_ok: false },
          durationMs: Date.now() - t0
        })
      } else {
        const p = probeRes.data as Record<string, unknown>
        const probeOk = p.ok !== false
        const zeroReorderOk = p.zero_reorder_ok !== false
        const hprsOk = (p.hprs_socket_ok ?? p.hprs_ok) !== false
        const audioOk = (p.audio_align_ok ?? p.audio_ok) !== false
        const inputOk = (p.input_clamp_ok ?? p.input_ok) !== false
        const viewerVramZeroOk = p.viewer_vram_zero_ok !== false
        const allOk = probeOk && zeroReorderOk && hprsOk && audioOk && inputOk && viewerVramZeroOk
        const status = !probeOk ? 'fail' : (!allOk ? 'warn' : 'pass')

        checks.push({
          id: 'L4-ENC-02',
          layer: 'L4',
          title: 'InfiniGPU Ephemeral Active Probe (Encoder / HPRS / Audio / Input)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: allOk
            ? `Active probe __diag_ephemeral__ OK (backend=${String(p.encoder_backend ?? 'hw')}, zero_reorder=${zeroReorderOk}, hprs=${hprsOk}, audio=${audioOk}, input=${inputOk}).`
            : `InfiniGPU active probe anomaly (ok=${probeOk}, zero_reorder=${zeroReorderOk}, hprs=${hprsOk}, audio=${audioOk}, input=${inputOk}).`,
          evidence: {
            endpoint_supported: true,
            probe_ok: probeOk,
            encoder_backend: String(p.encoder_backend ?? 'unknown'),
            zero_reorder_ok: zeroReorderOk,
            hprs_ok: hprsOk,
            audio_ok: audioOk,
            input_ok: inputOk,
            viewer_vram_zero_ok: viewerVramZeroOk,
            encode_us: Number(p.encode_us ?? 0) || 0,
            probe_duration_ms: Number(p.duration_ms ?? (Date.now() - t0)) || 0
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 2c. L4-TRACE-01: infinigpu-host /vm/:id/debug-trace (when Debug Mode is active)
  {
    const t0 = Date.now()
    if (!options.debugModeActive || !infiniReachable) {
      checks.push({
        id: 'L4-TRACE-01',
        layer: 'L4',
        title: 'InfiniGPU Host Debug Trace (/vm/:id/debug-trace)',
        status: 'skip',
        severity: 'info',
        summary: !options.debugModeActive
          ? 'Debug Mode inactive; infinigpu-host trace skipped.'
          : 'infinigpu-host unreachable; trace skipped.',
        evidence: { debug_mode_active: Boolean(options.debugModeActive), infinigpu_reachable: infiniReachable },
        durationMs: Date.now() - t0
      })
    } else {
      const traceRes = await fetchInfiniGpuJson(baseUrl, `/vm/${encodeURIComponent(vm.vmId)}/debug-trace`, 2000)
      if (traceRes.status === 404 || traceRes.status === 405) {
        checks.push({
          id: 'L4-TRACE-01',
          layer: 'L4',
          title: 'InfiniGPU Host Debug Trace (/vm/:id/debug-trace)',
          status: 'skip',
          severity: 'info',
          summary: 'Endpoint /vm/:id/debug-trace not supported in this infinigpu-host version.',
          evidence: { endpoint_supported: false, http_status: traceRes.status },
          durationMs: Date.now() - t0
        })
      } else if (!traceRes.ok || !traceRes.data || typeof traceRes.data !== 'object') {
        checks.push({
          id: 'L4-TRACE-01',
          layer: 'L4',
          title: 'InfiniGPU Host Debug Trace (/vm/:id/debug-trace)',
          status: 'warn',
          severity: 'warning',
          summary: `Could not read infinigpu-host debug-trace (${traceRes.error ?? `HTTP ${traceRes.status}`}).`,
          evidence: { http_status: traceRes.status },
          durationMs: Date.now() - t0
        })
      } else {
        const d = traceRes.data as Record<string, unknown>
        const events = Array.isArray(d.events) ? d.events : (Array.isArray(d.entries) ? d.entries : [])
        const encErrors = Number(d.encode_errors ?? d.error_count ?? 0) || 0
        checks.push({
          id: 'L4-TRACE-01',
          layer: 'L4',
          title: 'InfiniGPU Host Debug Trace (/vm/:id/debug-trace)',
          status: encErrors > 0 ? 'warn' : 'pass',
          severity: encErrors > 0 ? 'warning' : 'info',
          summary: `InfiniGPU trace collected (${events.length} entries, encode_errors=${encErrors}).`,
          evidence: {
            trace_enabled: Boolean(d.enabled ?? true),
            trace_entries_count: events.length,
            encode_errors: encErrors,
            dropped_frames: Number(d.dropped_frames ?? 0) || 0,
            ttl_remaining_sec: Number(d.ttl_remaining_sec ?? 0) || 0
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 3. L4-HPRS-01: HPRS Zero-Copy Present Socket & Telemetry
  {
    const t0 = Date.now()
    const hprsSockPath = process.env.HELIOS_PRESENT_SOCK || '/run/helios/present.sock'
    const sockExists = fs.existsSync(hprsSockPath)
    const hp = telemetry?.helios_present
    const expectsGpu = (vm.configuration?.gpuMode ?? 'none').toLowerCase() === 'shared'

    const status = !sockExists && expectsGpu ? 'warn' : 'pass'
    checks.push({
      id: 'L4-HPRS-01',
      layer: 'L4',
      title: 'Helios HPRS Zero-Copy Present IPC (/run/helios/present.sock)',
      status,
      severity: status === 'warn' ? 'warning' : 'info',
      summary: sockExists
        ? `HPRS socket present (frames_presented=${hp?.frames_presented ?? 0}, zero_copy=${hp?.frames_zero_copy ?? 0}, fallback_staging=${hp?.frames_fallback_staging ?? 0}).`
        : 'Socket /run/helios/present.sock not found; desktop will use HFB0/staging capture.',
      evidence: {
        hprs_socket_exists: sockExists,
        active_surfaces: Number(hp?.active_surfaces ?? 0),
        zero_copy_surfaces: Number(hp?.zero_copy_surfaces ?? 0),
        frames_presented: Number(hp?.frames_presented ?? 0),
        frames_zero_copy: Number(hp?.frames_zero_copy ?? 0),
        frames_fallback_staging: Number(hp?.frames_fallback_staging ?? 0),
        in_flight_presents: Number(hp?.in_flight_presents ?? 0)
      },
      durationMs: Date.now() - t0
    })
  }

  // 4. L4-PROBE-01 (+ L4-VER-01 on exit code 3): Optional Headless Streaming Probe
  let headlessProbeData: Record<string, unknown> | null = null
  if (options.includeHeadlessProbe && isRunning && isInfiniGpuVm) {
    const t0 = Date.now()
    const diagBin = findHeadlessDiagBinary()
    if (!diagBin) {
      checks.push({
        id: 'L4-PROBE-01',
        layer: 'L4',
        title: 'InfiniGPU Headless Streaming & Protocol Probe',
        status: 'skip',
        severity: 'info',
        summary: 'Headless probe binary not found; skipped (install at /opt/infinibay/infinigpu-diag or set INFINIGPU_DIAG_BIN).',
        evidence: { diag_binary_staged: false },
        recommendation:
          'Build and stage `infinigpu-client-core` at `/opt/infinibay/infinigpu-diag` to enable active streaming probes.',
        durationMs: Date.now() - t0
      })
    } else {
      const tcpPort = Number.parseInt(process.env.INFINIGPU_TCP_PORT || '9443', 10) || 9443
      const session = getInfiniGpuSessionManager().createSession({
        machineId: vm.vmId,
        userId: null,
        renderNode: vm.configuration?.gpuRenderNode ?? null,
        ttlMs: 15_000
      })
      // Immediately register the transient ticket as a dynamic canary so it can NEVER leak!
      options.registerDynamicCanary?.(session.ticket, 'dynamic_minted_ticket')

      try {
        const { stdout } = await execFileAsync(
          diagBin,
          [
            '--headless-diag',
            '--host', '127.0.0.1',
            '--port', String(tcpPort),
            '--vm', vm.vmId,
            '--ticket', session.ticket,
            '--frames', '8',
            '--timeout-ms', '5000',
            '--probe-input',
            '--usb-probe',
            '--usb-slot', '3',
            '--audio-probe',
            '--audio-window-ms', '800'
          ],
          { timeout: 8000, maxBuffer: 256 * 1024 }
        )

        let parsed: Record<string, unknown> = {}
        try {
          parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
        } catch {
          parsed = {}
        }
        if (Object.keys(parsed).length > 0) {
          headlessProbeData = parsed
        }

        const framesReceived = Number(parsed.frames_received ?? parsed.frames ?? 0) || 0
        const idrFrames = Number(parsed.idr_frames ?? 0) || 0
        const connectMs = Number(parsed.connect_ms ?? 0) || 0
        const authMs = Number(parsed.auth_ms ?? 0) || 0
        const handshakeMs = Number(parsed.handshake_ms ?? (connectMs + authMs)) || 0
        const pingRttMs = Number(parsed.ping_rtt_ms ?? 0) || 0
        const avgEncodeUs = Number(parsed.avg_encode_us ?? 0) || 0
        const measuredFps = Number(parsed.measured_fps ?? 0) || 0
        const hasSpsPps = Boolean(parsed.has_sps_pps)
        const inputProbeSent = Boolean(parsed.input_probe_sent)
        const protoClient = Number(parsed.protocol_version_client ?? 0) || 0
        const protoServer = Number(parsed.protocol_version_server ?? 0) || 0
        const codec = String(parsed.codec ?? 'unknown')
        const width = Number(parsed.width ?? 0) || 0
        const height = Number(parsed.height ?? 0) || 0
        const ok = parsed.auth_ok !== false && parsed.ok !== false && framesReceived > 0

        checks.push({
          id: 'L4-PROBE-01',
          layer: 'L4',
          title: 'InfiniGPU Headless Streaming & Protocol Probe',
          status: ok ? 'pass' : 'warn',
          severity: ok ? 'info' : 'warning',
          summary: ok
            ? `Headless probe OK (${framesReceived} frames, ${idrFrames} IDR, ${width}x${height} ${codec}, RTT=${pingRttMs} ms, FPS=${measuredFps}).`
            : `Headless probe connected but received ${framesReceived} frames.`,
          evidence: {
            diag_binary_staged: true,
            exit_code: 0,
            protocol_version_client: protoClient,
            protocol_version_server: protoServer,
            frames_received: framesReceived,
            idr_frames: idrFrames,
            has_sps_pps: hasSpsPps,
            width,
            height,
            handshake_ms: handshakeMs,
            ping_rtt_ms: pingRttMs,
            avg_encode_us: avgEncodeUs,
            measured_fps: measuredFps,
            input_probe_sent: inputProbeSent,
            codec
          },
          durationMs: Date.now() - t0
        })
      } catch (err) {
        const execErr = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
        const exitCode = typeof execErr.code === 'number' ? execErr.code : -1
        let parsed: Record<string, unknown> = {}
        if (typeof execErr.stdout === 'string' && execErr.stdout.trim()) {
          try {
            parsed = JSON.parse(execErr.stdout.trim()) as Record<string, unknown>
          } catch {
            parsed = {}
          }
        }
        if (Object.keys(parsed).length > 0) {
          headlessProbeData = parsed
        }

        if (exitCode === 3) {
          checks.push({
            id: 'L4-VER-01',
            layer: 'L4',
            title: 'InfiniGPU Client/Host Protocol Version Parity',
            status: 'fail',
            severity: 'critical',
            summary: `Protocol version mismatch between infinigpu-client (v${String(parsed.protocol_version_client ?? '?')}) and infinigpu-host (v${String(parsed.protocol_version_server ?? '?')}).`,
            evidence: {
              version_mismatch: true,
              exit_code: 3,
              client_version: String(parsed.client_version ?? 'unknown'),
              protocol_version_client: Number(parsed.protocol_version_client ?? 0) || 0,
              protocol_version_server: Number(parsed.protocol_version_server ?? 0) || 0
            },
            recommendation: 'Update infinigpu-client or rebuild infinigpu-host so both share the same RFC-0001 protocol version.',
            durationMs: Date.now() - t0
          })
        } else {
          const reason = String(parsed.auth_error_code || parsed.status || parsed.error || (execErr.code ? String(execErr.code) : 'probe_failed'))
          checks.push({
            id: 'L4-PROBE-01',
            layer: 'L4',
            title: 'InfiniGPU Headless Streaming & Protocol Probe',
            status: 'fail',
            severity: 'critical',
            summary: `Headless probe failed (exit_code=${exitCode}, reason=${reason}).`,
            evidence: {
              diag_binary_staged: true,
              exit_code: exitCode,
              failure_reason: reason
            },
            durationMs: Date.now() - t0
          })
        }
      } finally {
        getInfiniGpuSessionManager().revokeSession(session.ticket)
      }
    }
  }

  // 4b. L4-USB-01: USB Redirection Socket & Virtual Device Handshake Probe
  {
    const t0 = Date.now()
    if (!isRunning) {
      checks.push({
        id: 'L4-USB-01',
        layer: 'L4',
        title: 'USB Redirection Socket & Virtual Device Handshake Probe',
        status: 'skip',
        severity: 'info',
        summary: 'Desktop is stopped; USB redirection socket and mock device probe skipped.',
        evidence: {
          vm_running: false,
          usb_sockets_present: false,
          usb_socket_count: 0,
          usb_probe_attempted: false,
          usb_failure_stage: 'skipped'
        },
        durationMs: Date.now() - t0
      })
    } else {
      const dbusDir = process.env.INFINIGPU_DBUS_DIR || '/run/infinigpu-dbus'
      let usbSocketCount = 0
      for (let slot = 0; slot < 4; slot++) {
        const sockPath = path.join(dbusDir, `${vm.vmId}-usb${slot}.sock`)
        if (fs.existsSync(sockPath)) {
          usbSocketCount++
        }
      }
      const usbSocketsPresent = usbSocketCount > 0

      const usbProbeAttempted = Boolean(headlessProbeData?.usb_probe_attempted)
      const usbSlot = Number(headlessProbeData?.usb_slot ?? 3)
      const usbAttachOk = Boolean(headlessProbeData?.usb_attach_ok)
      const usbAttachError = String(headlessProbeData?.usb_attach_error ?? (usbSocketsPresent ? 'none' : 'socket_missing'))
      const usbHelloOk = Boolean(headlessProbeData?.usb_hello_ok)
      const usbDescriptorOk = Boolean(headlessProbeData?.usb_descriptor_ok)
      const rawUsbRtt = headlessProbeData?.usb_rtt_ms
      const usbRttMs = typeof rawUsbRtt === 'number' && Number.isFinite(rawUsbRtt) ? rawUsbRtt : null
      const usbDetachOk = Boolean(headlessProbeData?.usb_detach_ok)
      const usbFailureStage = usbProbeAttempted
        ? String(headlessProbeData?.usb_failure_stage ?? 'skipped')
        : (usbSocketsPresent ? 'skipped' : 'socket_missing')

      const evidence: EvidenceMap = {
        usb_sockets_present: usbSocketsPresent,
        usb_socket_count: usbSocketCount,
        usb_probe_attempted: usbProbeAttempted,
        usb_slot: usbSlot,
        usb_attach_ok: usbAttachOk,
        usb_attach_error: usbAttachError,
        usb_hello_ok: usbHelloOk,
        usb_descriptor_ok: usbDescriptorOk,
        usb_detach_ok: usbDetachOk,
        usb_failure_stage: usbFailureStage
      }
      if (usbRttMs !== null) {
        evidence.usb_rtt_ms = usbRttMs
      }

      if (usbProbeAttempted) {
        const healthy = usbSocketsPresent && usbAttachOk && usbHelloOk
        checks.push({
          id: 'L4-USB-01',
          layer: 'L4',
          title: 'USB Redirection Socket & Virtual Device Handshake Probe',
          status: healthy ? 'pass' : 'warn',
          severity: healthy ? 'info' : 'warning',
          summary: healthy
            ? `USB redirection verified (${usbSocketCount}/4 sockets, slot ${usbSlot} usbredir 0.7 handshake OK, descriptor=${usbDescriptorOk}, detach=${usbDetachOk}${usbRttMs !== null ? `, RTT=${usbRttMs.toFixed(2)} ms` : ''}).`
            : `USB redirection probe failed (sockets=${usbSocketCount}/4, attach=${usbAttachOk}, hello=${usbHelloOk}, stage=${usbFailureStage}).`,
          evidence,
          recommendation: healthy
            ? undefined
            : 'Verify the VM xHCI controller and usb-redir chardev sockets (`/run/infinigpu-dbus/<vm>-usb{0..3}.sock`), shared volume mount, and infinigpu-host USB bridge.',
          durationMs: Date.now() - t0
        })
      } else if (!isInfiniGpuVm && !usbSocketsPresent) {
        checks.push({
          id: 'L4-USB-01',
          layer: 'L4',
          title: 'USB Redirection Socket & Virtual Device Handshake Probe',
          status: 'skip',
          severity: 'info',
          summary: 'Desktop does not use the infinigpu protocol and has no USB redirection sockets configured.',
          evidence,
          durationMs: Date.now() - t0
        })
      } else {
        checks.push({
          id: 'L4-USB-01',
          layer: 'L4',
          title: 'USB Redirection Socket & Virtual Device Handshake Probe',
          status: usbSocketsPresent ? 'pass' : 'warn',
          severity: usbSocketsPresent ? 'info' : 'warning',
          summary: usbSocketsPresent
            ? `USB redirection sockets present (${usbSocketCount}/4); active mock USB handshake not run.`
            : 'No USB redirection sockets found in /run/infinigpu-dbus for this running desktop.',
          evidence,
          recommendation: usbSocketsPresent
            ? undefined
            : 'Ensure the VM is configured with xHCI and usb-redir chardev sockets (`/run/infinigpu-dbus/<vm>-usb{0..3}.sock`).',
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 4c. L4-AUD-01: InfiniGPU Audio Stream Integrity, Continuity & Playout Probe
  {
    const t0 = Date.now()
    const audioEnabled = vm.configuration?.enableAudio !== false
    if (!isRunning || !audioEnabled) {
      checks.push({
        id: 'L4-AUD-01',
        layer: 'L4',
        title: 'InfiniGPU Audio Stream Integrity, Continuity & Playout Probe',
        status: 'skip',
        severity: 'info',
        summary: !isRunning
          ? 'Desktop is stopped; headless audio stream probe skipped.'
          : 'Virtual audio is disabled in VM configuration; audio stream probe skipped.',
        evidence: {
          vm_running: isRunning,
          audio_enabled: audioEnabled,
          audio_probe_enabled: false,
          audio_health_status: 'skipped'
        },
        durationMs: Date.now() - t0
      })
    } else if (!headlessProbeData) {
      checks.push({
        id: 'L4-AUD-01',
        layer: 'L4',
        title: 'InfiniGPU Audio Stream Integrity, Continuity & Playout Probe',
        status: 'skip',
        severity: 'info',
        summary: 'Headless probe did not produce audio stream telemetry; audio integrity check skipped.',
        evidence: {
          vm_running: true,
          audio_enabled: true,
          audio_probe_enabled: false,
          audio_health_status: 'skipped'
        },
        durationMs: Date.now() - t0
      })
    } else {
      const audioProbeEnabled = Boolean(headlessProbeData.audio_probe_enabled ?? true)
      const audioPackets = Number(headlessProbeData.audio_packets ?? 0) || 0
      const audioBytesTotal = Number(headlessProbeData.audio_bytes_total ?? 0) || 0
      const audioSamplesTotal = Number(headlessProbeData.audio_samples_total ?? 0) || 0
      const audioCodec = String(headlessProbeData.audio_codec ?? 'none')
      const audioSampleRate = Number(headlessProbeData.audio_sample_rate ?? 0) || 0
      const audioChannels = Number(headlessProbeData.audio_channels ?? 0) || 0
      const audioDecodeErrors = Number(headlessProbeData.audio_decode_errors ?? 0) || 0
      const audioAlignmentErrors = Number(headlessProbeData.audio_alignment_errors ?? 0) || 0
      const audioFormatChanges = Number(headlessProbeData.audio_format_changes ?? 0) || 0
      const audioTsRegressions = Number(headlessProbeData.audio_ts_regressions ?? 0) || 0
      const audioGapEvents = Number(headlessProbeData.audio_gap_events ?? 0) || 0
      const audioMaxGapMs = Number(headlessProbeData.audio_max_gap_ms ?? 0) || 0
      const audioDiscontinuityEvents = Number(headlessProbeData.audio_discontinuity_events ?? 0) || 0
      const audioBoundaryMaxStep = Number(headlessProbeData.audio_boundary_max_step ?? 0) || 0
      const audioIntraMaxStep = Number(headlessProbeData.audio_intra_max_step ?? 0) || 0
      const audioClippedSamples = Number(headlessProbeData.audio_clipped_samples ?? 0) || 0
      const rawRms = headlessProbeData.audio_rms_dbfs
      const audioRmsDbfs = typeof rawRms === 'number' && Number.isFinite(rawRms) ? rawRms : -120
      const audioSilenceOnly = Boolean(headlessProbeData.audio_silence_only ?? (audioPackets === 0))
      const rawFreq = headlessProbeData.audio_est_freq_hz
      const audioEstFreqHz = typeof rawFreq === 'number' && Number.isFinite(rawFreq) ? rawFreq : 0
      const audioPlayoutUnderruns = Number(headlessProbeData.audio_playout_underruns ?? 0) || 0
      const audioPlayoutOverruns = Number(headlessProbeData.audio_playout_overruns ?? 0) || 0
      const rawHealth = typeof headlessProbeData.audio_health_status === 'string'
        ? headlessProbeData.audio_health_status
        : (audioPackets === 0 ? 'idle_silence' : 'ok')

      const isCorrupt =
        rawHealth === 'corrupt' ||
        audioDecodeErrors > 0 ||
        audioAlignmentErrors > 0 ||
        audioTsRegressions > 0 ||
        audioDiscontinuityEvents >= 3
      const isDegraded =
        !isCorrupt &&
        (rawHealth === 'degraded' ||
          audioGapEvents > 0 ||
          audioDiscontinuityEvents > 0 ||
          audioPlayoutUnderruns > 0 ||
          audioPlayoutOverruns > 2)
      const audioHealthStatus = isCorrupt
        ? 'corrupt'
        : isDegraded
          ? 'degraded'
          : (rawHealth === 'idle_silence' || audioPackets === 0 ? 'idle_silence' : 'ok')
      const status = isCorrupt ? 'fail' : isDegraded ? 'warn' : 'pass'
      const severity = isCorrupt ? 'critical' : isDegraded ? 'warning' : 'info'

      const summary = isCorrupt
        ? `Audio stream corruption detected (status=${audioHealthStatus}, decode_err=${audioDecodeErrors}, align_err=${audioAlignmentErrors}, ts_reg=${audioTsRegressions}, discontinuities=${audioDiscontinuityEvents}, boundary_step=${audioBoundaryMaxStep}, intra_step=${audioIntraMaxStep}).`
        : isDegraded
          ? `Audio stream degraded (status=${audioHealthStatus}, gaps=${audioGapEvents}, discontinuities=${audioDiscontinuityEvents}, underruns=${audioPlayoutUnderruns}, overruns=${audioPlayoutOverruns}).`
          : audioHealthStatus === 'idle_silence'
            ? 'Audio stream idle/quiet desktop (0 active audio packets, 0 decode or alignment errors).'
            : `Audio stream verified (${audioPackets} packets, ${audioCodec} ${audioSampleRate}Hz/${audioChannels}ch, rms=${audioRmsDbfs.toFixed(1)} dBFS, est_freq=${audioEstFreqHz.toFixed(1)} Hz, 0 discontinuities, 0 underruns).`

      checks.push({
        id: 'L4-AUD-01',
        layer: 'L4',
        title: 'InfiniGPU Audio Stream Integrity, Continuity & Playout Probe',
        status,
        severity,
        summary,
        evidence: {
          audio_probe_enabled: audioProbeEnabled,
          audio_health_status: audioHealthStatus,
          audio_packets: audioPackets,
          audio_bytes_total: audioBytesTotal,
          audio_samples_total: audioSamplesTotal,
          audio_codec: audioCodec,
          audio_sample_rate: audioSampleRate,
          audio_channels: audioChannels,
          audio_decode_errors: audioDecodeErrors,
          audio_alignment_errors: audioAlignmentErrors,
          audio_format_changes: audioFormatChanges,
          audio_ts_regressions: audioTsRegressions,
          audio_gap_events: audioGapEvents,
          audio_max_gap_ms: audioMaxGapMs,
          audio_discontinuity_events: audioDiscontinuityEvents,
          audio_boundary_max_step: audioBoundaryMaxStep,
          audio_intra_max_step: audioIntraMaxStep,
          audio_clipped_samples: audioClippedSamples,
          audio_rms_dbfs: audioRmsDbfs,
          audio_silence_only: audioSilenceOnly,
          audio_est_freq_hz: audioEstFreqHz,
          audio_playout_underruns: audioPlayoutUnderruns,
          audio_playout_overruns: audioPlayoutOverruns
        },
        recommendation: status !== 'pass'
          ? 'Verify infinigpu-host SPMC HAU0 per-session read cursors, PCM S16LE channel alignment, and client AudioPlayoutController buffer pacing.'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 4d. L4-ABR-01: Sustained Stream Bitrate & Encoder VBV/ABR Rate-Control Check (multi-vendor neutral)
  {
    const t0 = Date.now()
    const vmSession = (telemetry?.active_sessions ?? []).find(
      s => s.vm_id === vm.vmId || s.vm_id === vm.internalName
    )
    const vmBridge = (telemetry?.attached_bridges ?? []).find(
      b => b.vm_id === vm.vmId || b.vm_id === vm.internalName
    )
    const rawBitrateMbps =
      extractBitrateMbps(vmSession as Record<string, unknown> | undefined) ??
      extractBitrateMbps(telemetry?.encoder_stats as Record<string, unknown> | undefined) ??
      extractBitrateMbps(headlessProbeData) ??
      (typeof options.sharedState?.encoderTelemetry?.streamBitrateMbps === 'number' &&
      Number.isFinite(options.sharedState.encoderTelemetry.streamBitrateMbps) &&
      options.sharedState.encoderTelemetry.streamBitrateMbps > 0
        ? options.sharedState.encoderTelemetry.streamBitrateMbps
        : null)

    const streamWidth =
      (typeof vmSession?.width === 'number' && vmSession.width > 0 ? vmSession.width : 0) ||
      (typeof vmBridge?.fb_width === 'number' && vmBridge.fb_width > 0 ? vmBridge.fb_width : 0) ||
      (typeof headlessProbeData?.width === 'number' && headlessProbeData.width > 0 ? headlessProbeData.width : 0)
    const streamHeight =
      (typeof vmSession?.height === 'number' && vmSession.height > 0 ? vmSession.height : 0) ||
      (typeof vmBridge?.fb_height === 'number' && vmBridge.fb_height > 0 ? vmBridge.fb_height : 0) ||
      (typeof headlessProbeData?.height === 'number' && headlessProbeData.height > 0 ? headlessProbeData.height : 0)
    const encoderBackend =
      options.sharedState?.encoderTelemetry?.backend ??
      String(telemetry?.encoder_stats?.backend ?? gpuCaps?.encoder_backend ?? gpuCaps?.preferred_encoder ?? 'unknown')

    if (!isRunning || rawBitrateMbps === null) {
      checks.push({
        id: 'L4-ABR-01',
        layer: 'L4',
        title: 'InfiniGPU Stream Bitrate & Encoder VBV/ABR Rate-Control',
        status: 'skip',
        severity: 'info',
        summary: !isRunning
          ? 'Desktop is stopped; stream bitrate / VBV rate-control check skipped.'
          : 'No live stream bitrate telemetry available; VBV/ABR rate-control check skipped.',
        evidence: {
          bitrate_telemetry_available: false,
          bitrate_overshoot: false
        },
        durationMs: Date.now() - t0
      })
    } else {
      const streamBitrateMbps = Math.round(rawBitrateMbps * 100) / 100
      if (options.sharedState?.encoderTelemetry) {
        options.sharedState.encoderTelemetry.streamBitrateMbps = streamBitrateMbps
      }
      const is1080pOrLower = streamWidth > 0 && streamHeight > 0 && streamWidth * streamHeight <= 1920 * 1080
      const thresholdMbps = is1080pOrLower ? BITRATE_OVERSHOOT_1080P_MBPS : BITRATE_OVERSHOOT_OVERALL_MBPS
      const bitrateOvershoot = streamBitrateMbps > thresholdMbps
      const resTag = streamWidth > 0 && streamHeight > 0 ? ` at ${streamWidth}x${streamHeight}` : ''

      checks.push({
        id: 'L4-ABR-01',
        layer: 'L4',
        title: 'InfiniGPU Stream Bitrate & Encoder VBV/ABR Rate-Control',
        status: bitrateOvershoot ? 'warn' : 'pass',
        severity: bitrateOvershoot ? 'warning' : 'info',
        summary: bitrateOvershoot
          ? `Anomalous sustained stream bitrate overshoot detected (${streamBitrateMbps} Mbps > ${thresholdMbps} Mbps threshold${resTag}, backend=${encoderBackend}); encoder VBV/ABR rate-control may be unbounded.`
          : `Stream bitrate within nominal VBV/ABR envelope (${streamBitrateMbps} Mbps <= ${thresholdMbps} Mbps${resTag}, backend=${encoderBackend}).`,
        evidence: {
          bitrate_telemetry_available: true,
          stream_bitrate_mbps: streamBitrateMbps,
          bitrate_threshold_mbps: thresholdMbps,
          bitrate_overshoot: bitrateOvershoot,
          stream_width: streamWidth,
          stream_height: streamHeight,
          encoder_backend: encoderBackend
        },
        recommendation: bitrateOvershoot
          ? 'Inspect infinigpu-host encoder VBV buffer size, maxBitRate, and ABR rate-control configuration across hardware backends (NVENC / AMD VCN VA-API / Intel QSV VA-API) to ensure sustained bitrate stays bounded.'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 5. L4-CLI-01: Cached Client Telemetry Snapshot (uploaded via POST /vms/:id/client-snapshot, 10-min TTL)
  {
    const t0 = Date.now()
    const cachedSnap = options.clientSnapshot
    if (!cachedSnap) {
      checks.push({
        id: 'L4-CLI-01',
        layer: 'L4',
        title: 'InfiniGPU Client Telemetry Snapshot (Decoder / RTT / Pacer)',
        status: 'skip',
        severity: 'info',
        summary: 'No client telemetry snapshot received in the last 10 minutes.',
        evidence: { client_snapshot_present: false },
        durationMs: Date.now() - t0
      })
    } else {
      const s = cachedSnap.snapshot
      const hostProto = options.sharedState?.infiniGpuProtoVer ?? 0
      const protoMismatch = hostProto > 0 && s.protocol_version > 0 && hostProto !== s.protocol_version
      const failCond = protoMismatch || s.trapped_frames > 10 || s.p_frame_drops > 20
      // OpenH264 is Infinibay's intentional 0-frame-delay default decoder (not a degraded fallback).
      const isIntentionalOpenH264 = String(s.decoder_backend ?? '').trim().toLowerCase() === 'openh264'
      const hwdecDegraded = !s.hwdec_active && !isIntentionalOpenH264
      const warnCond =
        !failCond &&
        (hwdecDegraded ||
          !s.pacer_wired ||
          s.rtt_p95_ms > 100 ||
          s.decode_p95_ms > 25 ||
          s.audio_underruns > 5 ||
          s.usb_err > 0 ||
          s.trapped_frames > 0 ||
          s.p_frame_drops > 0)
      const status = failCond ? 'fail' : warnCond ? 'warn' : 'pass'

      checks.push({
        id: 'L4-CLI-01',
        layer: 'L4',
        title: 'InfiniGPU Client Telemetry Snapshot (Decoder / RTT / Pacer)',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: protoMismatch
          ? `Client protocol version (v${s.protocol_version}) differs from infinigpu-host (v${hostProto}).`
          : failCond
            ? `Severe degradation reported by ${s.client_type}/${s.client_os} client (trapped_frames=${s.trapped_frames}, p_frame_drops=${s.p_frame_drops}).`
            : `Client ${s.client_type} v${s.client_version} (${s.client_os}, dec=${s.decoder_backend}, hwdec=${s.hwdec_active}, RTT p95=${s.rtt_p95_ms}ms, FPS=${s.fps}).`,
        evidence: {
          client_snapshot_present: true,
          client_type: s.client_type,
          client_os: s.client_os,
          client_version: s.client_version,
          protocol_version: s.protocol_version,
          protocol_mismatch: protoMismatch,
          decoder_backend: s.decoder_backend,
          hwdec_active: s.hwdec_active,
          cuvid_pipe_enabled: s.cuvid_pipe_enabled,
          rtt_p50_ms: s.rtt_p50_ms,
          rtt_p95_ms: s.rtt_p95_ms,
          jitter_ms: s.jitter_ms,
          decode_p95_ms: s.decode_p95_ms,
          trapped_frames: s.trapped_frames,
          p_frame_drops: s.p_frame_drops,
          pacer_wired: s.pacer_wired,
          audio_underruns: s.audio_underruns,
          fps: s.fps,
          usb_err: s.usb_err
        },
        recommendation: status !== 'pass'
          ? 'Check client decoder configuration, network RTT/jitter, or protocol version parity with infinigpu-host.'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  return checks
}
