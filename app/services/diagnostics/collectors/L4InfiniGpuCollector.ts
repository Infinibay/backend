import * as fs from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getInfiniGpuSessionManager } from '@services/console/InfiniGpuSessionManager'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

const execFileAsync = promisify(execFile)

interface InfiniGpuTelemetryPayload {
  gpus?: Array<{
    gpu_index?: number
    vram_total_mb?: number
    vram_used_mb?: number
    active_vms?: number
  }>
  active_sessions?: Array<{
    vm_id?: string
    codec?: string
    width?: number
    height?: number
    fps?: number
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
  }
  helios_present?: {
    active_surfaces?: number
    zero_copy_surfaces?: number
    frames_presented?: number
    frames_zero_copy?: number
    frames_fallback_staging?: number
    last_encode_us?: number
    in_flight_presents?: number
  }
}

async function fetchInfiniGpuJson (
  baseUrl: string,
  route: string,
  timeoutMs = 2000
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = {}
  const secret = (process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim()
  if (secret) {
    headers['X-InfiniGPU-Secret'] = secret
  }

  try {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'GET',
      headers,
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

  // 1. L4-HOST-01: infinigpu-host /health & /telemetry
  let telemetry: InfiniGpuTelemetryPayload | null = null
  {
    const t0 = Date.now()
    const [health, telem] = await Promise.all([
      fetchInfiniGpuJson(baseUrl, '/health'),
      fetchInfiniGpuJson(baseUrl, '/telemetry')
    ])

    if (!health.ok) {
      checks.push({
        id: 'L4-HOST-01',
        layer: 'L4',
        title: 'InfiniGPU Host Control Plane (:9444)',
        status: isInfiniGpuVm ? 'fail' : 'skip',
        severity: isInfiniGpuVm ? 'critical' : 'info',
        summary: isInfiniGpuVm
          ? `infinigpu-host no responde en ${baseUrl}/health (${health.error ?? `HTTP ${health.status}`}).`
          : 'infinigpu-host inactivo y el escritorio no usa protocolo infinigpu.',
        evidence: {
          infinigpu_reachable: false,
          health_http_status: health.status,
          protocol
        },
        recommendation: isInfiniGpuVm
          ? 'Verificar contenedor infinibay-infinigpu-host o recrear sidecars si infinibay-backend fue reiniciado.'
          : undefined,
        durationMs: Date.now() - t0
      })
    } else {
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

      checks.push({
        id: 'L4-HOST-01',
        layer: 'L4',
        title: 'InfiniGPU Host Control Plane (:9444)',
        status: 'pass',
        severity: 'info',
        summary: `infinigpu-host saludable (GPUs=${Number(healthObj.gpus ?? 0)}, sesiones=${sessions.length}, bridge_adjunto=${Boolean(vmBridge)}).`,
        evidence: {
          infinigpu_reachable: true,
          health_http_status: health.status,
          telemetry_ok: telem.ok,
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

  // 2. L4-ENC-01: Hardware Encoder (NVENC / VA-API vs Software Fallback)
  {
    const t0 = Date.now()
    if (!telemetry?.encoder_stats) {
      checks.push({
        id: 'L4-ENC-01',
        layer: 'L4',
        title: 'Hardware Video Encoder (NVENC / VA-API)',
        status: 'skip',
        severity: 'info',
        summary: 'Telemetría encoder_stats no disponible en infinigpu-host.',
        evidence: { encoder_stats_available: false },
        durationMs: Date.now() - t0
      })
    } else {
      const enc = telemetry.encoder_stats
      const backendName = String(enc.backend ?? 'unknown')
      const swFallback =
        enc.software_fallback === true ||
        enc.hw_enabled === false ||
        /soft|x264|raw|cpu/i.test(backendName)

      checks.push({
        id: 'L4-ENC-01',
        layer: 'L4',
        title: 'Hardware Video Encoder (NVENC / VA-API)',
        status: swFallback ? 'warn' : 'pass',
        severity: swFallback ? 'warning' : 'info',
        summary: swFallback
          ? `Codificador en fallback por software (${backendName}); NVENC/VA-API deshabilitado o degradado.`
          : `Codificador hardware operativo (${backendName}, frames=${enc.frames_encoded ?? 0}).`,
        evidence: {
          encoder_backend: backendName,
          software_fallback: swFallback,
          frames_encoded: Number(enc.frames_encoded ?? 0),
          avg_encode_us: Number(enc.avg_encode_us ?? 0)
        },
        recommendation: swFallback
          ? 'Revisar librerías NVENC staged o drivers VA-API (mesa-va-drivers / intel-media-va-driver-non-free).'
          : undefined,
        durationMs: Date.now() - t0
      })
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
        ? `Socket HPRS presente (frames_presented=${hp?.frames_presented ?? 0}, zero_copy=${hp?.frames_zero_copy ?? 0}, fallback_staging=${hp?.frames_fallback_staging ?? 0}).`
        : 'Socket /run/helios/present.sock no presente; el escritorio usará captura HFB0/staging.',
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
        summary: 'Binario de sonda headless no encontrado; omitido (instalar en /opt/infinibay/infinigpu-diag o configurar INFINIGPU_DIAG_BIN).',
        evidence: { diag_binary_staged: false },
        recommendation:
          'Compilar y copiar `infinigpu-client-core` a `/opt/infinibay/infinigpu-diag` para habilitar pruebas activas de streaming.',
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
            '--timeout-ms', '4000',
            '--probe-input'
          ],
          { timeout: 6000, maxBuffer: 256 * 1024 }
        )

        let parsed: Record<string, unknown> = {}
        try {
          parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
        } catch {
          parsed = {}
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
            ? `Sonda headless OK (${framesReceived} frames, ${idrFrames} IDR, ${width}x${height} ${codec}, RTT=${pingRttMs} ms, FPS=${measuredFps}).`
            : `Sonda headless conectó pero recibió ${framesReceived} frames.`,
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

        if (exitCode === 3) {
          checks.push({
            id: 'L4-VER-01',
            layer: 'L4',
            title: 'InfiniGPU Client/Host Protocol Version Parity',
            status: 'fail',
            severity: 'critical',
            summary: `Incompatibilidad de versión de protocolo entre infinigpu-client (v${String(parsed.protocol_version_client ?? '?')}) e infinigpu-host (v${String(parsed.protocol_version_server ?? '?')}).`,
            evidence: {
              version_mismatch: true,
              exit_code: 3,
              client_version: String(parsed.client_version ?? 'unknown'),
              protocol_version_client: Number(parsed.protocol_version_client ?? 0) || 0,
              protocol_version_server: Number(parsed.protocol_version_server ?? 0) || 0
            },
            recommendation: 'Actualizar infinigpu-client o reconstruir infinigpu-host para que ambos compartan la misma versión de protocolo RFC-0001.',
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
            summary: `Sonda headless falló (exit_code=${exitCode}, razón=${reason}).`,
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

  return checks
}
