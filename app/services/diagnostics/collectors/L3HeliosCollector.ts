import * as fs from 'fs'
import * as path from 'path'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

// Canonical offsets verified against helios/dm/helios-shm/src/constants.dm
export const HELIOS_SHM_MAGIC_U32 = 0x534f4c48 // "HLOS" LE
export const SB_OFF_MAGIC = 0x0000
export const SB_OFF_VERSION = 0x0004
export const SB_OFF_TOTAL_SHM_SIZE = 0x0008
export const SB_OFF_QUEUE_COUNT = 0x0018
export const SB_OFF_QUEUE_CTRL_STRIDE = 0x001c
export const SB_OFF_STATUS_BLOCK_OFFSET = 0x0020
export const SB_OFF_QUEUE_TABLE_OFFSET = 0x0030
export const SB_OFF_SESSION_EPOCH = 0x0078
export const SB_OFF_HOST_STATE = 0x0080
export const SB_OFF_ACTIVE_FEATURES = 0x0088
export const SB_OFF_GUEST_STATE = 0x00c0
export const SB_OFF_GUEST_OS_KIND = 0x00d8

// HostStatusBlock (default base 0x1000)
export const HSB_DEFAULT_BASE = 0x1000
export const HSB_OFF_HOST_HEARTBEAT_NS = 0x0000
export const HSB_OFF_STICKY_DEVICE_LOST = 0x0008
export const HSB_OFF_FIRST_ASYNC_ERROR_VK_RESULT = 0x000c
export const HSB_OFF_ASYNC_ERROR_COUNT = 0x001c
export const HSB_OFF_VRAM_USED_BYTES = 0x0040
export const HSB_OFF_VRAM_SOFT_LIMIT_BYTES = 0x0048
export const HSB_OFF_VRAM_HARD_LIMIT_BYTES = 0x0050
export const HSB_OFF_VRAM_PRESSURE_LEVEL = 0x0058
export const HSB_OFF_LAST_PRESENT_COMPLETE_ID = 0x0080
export const HSB_OFF_ENCODER_QUEUE_DEPTH = 0x0090
export const HSB_OFF_LAST_ENCODE_US = 0x0098
export const HSB_OFF_PACING_FLAGS = 0x009c
export const HSB_OFF_SYNC_SLOTS = 0x0100 // 0x1100 absolute when HSB base = 0x1000
export const SYNC_SLOT_COUNT = 480

// QueuePairControl (default base 0x2000, stride 512)
export const QPC_DEFAULT_BASE = 0x2000
export const QPC_DEFAULT_STRIDE = 512
export const QPC_OFF_CMD_HEAD = 0x040
export const QPC_OFF_PRODUCED_CMD_SEQ = 0x048
export const QPC_OFF_CMD_TAIL = 0x080
export const QPC_OFF_CONSUMED_CMD_SEQ = 0x088
export const QPC_OFF_COMP_HEAD = 0x100
export const QPC_OFF_COMP_TAIL = 0x140

export interface ParsedHeliosQueue {
  queueId: number
  cmdHead: number
  cmdTail: number
  cmdPendingBytes: number
  producedCmdSeq: number
  consumedCmdSeq: number
  compHead: number
  compTail: number
  compPendingBytes: number
}

export interface ParsedHeliosSyncSlot {
  slot: number
  value: number
}

export interface ParsedHeliosShmSnapshot {
  magicOk: boolean
  version: number
  totalShmSize: number
  queueCount: number
  sessionEpoch: number
  hostState: number
  guestState: number
  activeFeaturesHex: string
  guestOsKind: number
  hostHeartbeatNs: number
  stickyDeviceLost: boolean
  firstAsyncErrorVkResult: number
  asyncErrorCount: number
  vramUsedMb: number
  vramSoftLimitMb: number
  vramHardLimitMb: number
  vramPressureLevel: number
  lastPresentCompleteId: number
  encoderQueueDepth: number
  lastEncodeUs: number
  pacingFlags: number
  nonZeroSyncSlots: ParsedHeliosSyncSlot[]
  oddSyncSlotCount: number
  queues: ParsedHeliosQueue[]
}

/**
 * Pure binary parser for `/dev/shm/helios/<vmId>.shm` covering:
 * - ShmSuperblock (`0x0000..0x1000`)
 * - HostStatusBlock (`0x1000..0x2000`, incl. `sync_slots[0..479]` at `0x1100`)
 * - QueuePairControl Q0..Q7 (`0x2000 + q * 512`)
 */
export function parseHeliosShmHeader (buf: Buffer): ParsedHeliosShmSnapshot {
  const empty: ParsedHeliosShmSnapshot = {
    magicOk: false,
    version: 0,
    totalShmSize: 0,
    queueCount: 0,
    sessionEpoch: 0,
    hostState: 0,
    guestState: 0,
    activeFeaturesHex: '0x0',
    guestOsKind: 0,
    hostHeartbeatNs: 0,
    stickyDeviceLost: false,
    firstAsyncErrorVkResult: 0,
    asyncErrorCount: 0,
    vramUsedMb: 0,
    vramSoftLimitMb: 0,
    vramHardLimitMb: 0,
    vramPressureLevel: 0,
    lastPresentCompleteId: 0,
    encoderQueueDepth: 0,
    lastEncodeUs: 0,
    pacingFlags: 0,
    nonZeroSyncSlots: [],
    oddSyncSlotCount: 0,
    queues: []
  }

  if (buf.length < 0x2000) {
    return empty
  }

  const magic = buf.readUInt32LE(SB_OFF_MAGIC)
  if (magic !== HELIOS_SHM_MAGIC_U32) {
    return empty
  }

  const version = buf.readUInt32LE(SB_OFF_VERSION)
  const totalShmSize = Number(buf.readBigUInt64LE(SB_OFF_TOTAL_SHM_SIZE))
  const queueCount = buf.readUInt32LE(SB_OFF_QUEUE_COUNT)
  const queueStride = buf.readUInt32LE(SB_OFF_QUEUE_CTRL_STRIDE) || QPC_DEFAULT_STRIDE
  const statusBase = Number(buf.readBigUInt64LE(SB_OFF_STATUS_BLOCK_OFFSET)) || HSB_DEFAULT_BASE
  const queueBase = Number(buf.readBigUInt64LE(SB_OFF_QUEUE_TABLE_OFFSET)) || QPC_DEFAULT_BASE
  const sessionEpoch = Number(buf.readBigUInt64LE(SB_OFF_SESSION_EPOCH))
  const hostState = buf.readUInt32LE(SB_OFF_HOST_STATE)
  const activeFeatures = buf.readBigUInt64LE(SB_OFF_ACTIVE_FEATURES)
  const guestState = buf.readUInt32LE(SB_OFF_GUEST_STATE)
  const guestOsKind = buf.readUInt32LE(SB_OFF_GUEST_OS_KIND)

  let hostHeartbeatNs = 0
  let stickyDeviceLost = false
  let firstAsyncErrorVkResult = 0
  let asyncErrorCount = 0
  let vramUsedMb = 0
  let vramSoftLimitMb = 0
  let vramHardLimitMb = 0
  let vramPressureLevel = 0
  let lastPresentCompleteId = 0
  let encoderQueueDepth = 0
  let lastEncodeUs = 0
  let pacingFlags = 0
  const nonZeroSyncSlots: ParsedHeliosSyncSlot[] = []
  let oddSyncSlotCount = 0

  if (statusBase + 0x1000 <= buf.length) {
    hostHeartbeatNs = Number(buf.readBigUInt64LE(statusBase + HSB_OFF_HOST_HEARTBEAT_NS))
    stickyDeviceLost = buf.readUInt32LE(statusBase + HSB_OFF_STICKY_DEVICE_LOST) !== 0
    firstAsyncErrorVkResult = buf.readInt32LE(statusBase + HSB_OFF_FIRST_ASYNC_ERROR_VK_RESULT)
    asyncErrorCount = buf.readUInt32LE(statusBase + HSB_OFF_ASYNC_ERROR_COUNT)
    vramUsedMb = Math.round(Number(buf.readBigUInt64LE(statusBase + HSB_OFF_VRAM_USED_BYTES)) / (1024 * 1024))
    vramSoftLimitMb = Math.round(Number(buf.readBigUInt64LE(statusBase + HSB_OFF_VRAM_SOFT_LIMIT_BYTES)) / (1024 * 1024))
    vramHardLimitMb = Math.round(Number(buf.readBigUInt64LE(statusBase + HSB_OFF_VRAM_HARD_LIMIT_BYTES)) / (1024 * 1024))
    vramPressureLevel = buf.readUInt32LE(statusBase + HSB_OFF_VRAM_PRESSURE_LEVEL)
    lastPresentCompleteId = Number(buf.readBigUInt64LE(statusBase + HSB_OFF_LAST_PRESENT_COMPLETE_ID))
    encoderQueueDepth = buf.readUInt32LE(statusBase + HSB_OFF_ENCODER_QUEUE_DEPTH)
    lastEncodeUs = buf.readUInt32LE(statusBase + HSB_OFF_LAST_ENCODE_US)
    pacingFlags = buf.readUInt32LE(statusBase + HSB_OFF_PACING_FLAGS)

    const slotsBase = statusBase + HSB_OFF_SYNC_SLOTS
    for (let slot = 0; slot < SYNC_SLOT_COUNT; slot++) {
      const off = slotsBase + slot * 8
      if (off + 8 > buf.length) break
      const raw = buf.readBigUInt64LE(off)
      if (raw !== BigInt(0)) {
        const val = Number(raw)
        nonZeroSyncSlots.push({ slot, value: val })
        if ((raw & BigInt(1)) === BigInt(1)) {
          oddSyncSlotCount++
        }
      }
    }
  }

  const queues: ParsedHeliosQueue[] = []
  const maxQ = Math.min(8, Math.max(0, queueCount))
  if (queueStride >= 512) {
    for (let q = 0; q < maxQ; q++) {
      const qOff = queueBase + q * queueStride
      if (qOff + 0x150 > buf.length) break
      const cmdHead = Number(buf.readBigUInt64LE(qOff + QPC_OFF_CMD_HEAD))
      const producedCmdSeq = Number(buf.readBigUInt64LE(qOff + QPC_OFF_PRODUCED_CMD_SEQ))
      const cmdTail = Number(buf.readBigUInt64LE(qOff + QPC_OFF_CMD_TAIL))
      const consumedCmdSeq = Number(buf.readBigUInt64LE(qOff + QPC_OFF_CONSUMED_CMD_SEQ))
      const compHead = Number(buf.readBigUInt64LE(qOff + QPC_OFF_COMP_HEAD))
      const compTail = Number(buf.readBigUInt64LE(qOff + QPC_OFF_COMP_TAIL))

      queues.push({
        queueId: q,
        cmdHead,
        cmdTail,
        cmdPendingBytes: cmdHead >= cmdTail ? cmdHead - cmdTail : 0,
        producedCmdSeq,
        consumedCmdSeq,
        compHead,
        compTail,
        compPendingBytes: compHead >= compTail ? compHead - compTail : 0
      })
    }
  }

  return {
    magicOk: true,
    version,
    totalShmSize,
    queueCount,
    sessionEpoch,
    hostState,
    guestState,
    activeFeaturesHex: `0x${activeFeatures.toString(16)}`,
    guestOsKind,
    hostHeartbeatNs,
    stickyDeviceLost,
    firstAsyncErrorVkResult,
    asyncErrorCount,
    vramUsedMb,
    vramSoftLimitMb,
    vramHardLimitMb,
    vramPressureLevel,
    lastPresentCompleteId,
    encoderQueueDepth,
    lastEncodeUs,
    pacingFlags,
    nonZeroSyncSlots,
    oddSyncSlotCount,
    queues
  }
}

function readShmHeaderWindow (shmPath: string): Buffer | null {
  // Read first 16 KiB: covers Superblock (0x0000), HostStatusBlock (0x1000), and Q0..Q15 (0x2000..0x4000)
  let fd: number | null = null
  try {
    fd = fs.openSync(shmPath, 'r')
    const buf = Buffer.alloc(16384)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n)
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

async function fetchHeliosJson (
  baseUrl: string,
  route: string,
  timeoutMs = 2000,
  method: 'GET' | 'POST' = 'GET',
  body?: Record<string, unknown>
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = {}
  const secret = (process.env.HELIOS_CONTROL_SECRET || process.env.HELIOS_AUTH_SECRET || process.env.HELIOS_SECRET || '').trim()
  if (secret) {
    headers['X-Helios-Secret'] = secret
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
    const msg = err instanceof Error ? err.message : 'fetch_error'
    return { ok: false, status: 0, error: msg }
  } finally {
    clearTimeout(timer)
  }
}

function sleep (ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function collectL3Helios (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []
  const baseUrl = (process.env.HELIOS_HOST_HTTP_URL || 'http://127.0.0.1:9454').replace(/\/+$/, '')
  const expectsGpu = (vm.configuration?.gpuMode ?? 'none').toLowerCase() === 'shared'
  const isRunning = vm.status.toLowerCase() === 'running'

  // 1. L3-HOST-01: helios-host HTTP control plane (/v1/health, /v1/gpus, /v1/vms)
  let heliosReachable = false
  {
    const t0 = Date.now()
    const [health, gpus, vms] = await Promise.all([
      fetchHeliosJson(baseUrl, '/v1/health'),
      fetchHeliosJson(baseUrl, '/v1/gpus'),
      fetchHeliosJson(baseUrl, '/v1/vms')
    ])

    const gpuList = Array.isArray(gpus.data) ? gpus.data : []
    const vmList = Array.isArray(vms.data) ? (vms.data as Array<{ vm_id?: string }>) : []
    const vmRegistered = vmList.some(entry => entry.vm_id === vm.vmId || entry.vm_id === vm.internalName)

    if (!health.ok) {
      checks.push({
        id: 'L3-HOST-01',
        layer: 'L3',
        title: 'Helios Host Control Plane (:9454)',
        status: expectsGpu ? 'fail' : 'skip',
        severity: expectsGpu ? 'critical' : 'info',
        summary: expectsGpu
          ? `helios-host no responde en ${baseUrl}/v1/health (${health.error ?? `HTTP ${health.status}`}).`
          : 'helios-host inactivo y el escritorio no usa GPU compartida Helios.',
        evidence: {
          helios_reachable: false,
          health_http_status: health.status,
          expects_gpu: expectsGpu
        },
        recommendation: expectsGpu
          ? 'Verificar contenedor infinibay-helios-host y recrearlo junto a backend si hubo reinicio.'
          : undefined,
        durationMs: Date.now() - t0
      })
    } else {
      heliosReachable = true
      const missingRegistration = expectsGpu && isRunning && !vmRegistered
      checks.push({
        id: 'L3-HOST-01',
        layer: 'L3',
        title: 'Helios Host Control Plane (:9454)',
        status: missingRegistration ? 'fail' : 'pass',
        severity: missingRegistration ? 'critical' : 'info',
        summary: missingRegistration
          ? `helios-host activo (${gpuList.length} GPU(s)), pero esta VM con gpuMode=shared NO está registrada en /v1/vms.`
          : `helios-host saludable (${gpuList.length} GPU(s), ${vmList.length} VM(s) registradas, vm_registered=${vmRegistered}).`,
        evidence: {
          helios_reachable: true,
          health_http_status: health.status,
          host_gpu_count: gpuList.length,
          registered_vms_count: vmList.length,
          vm_registered: vmRegistered
        },
        recommendation: missingRegistration
          ? 'Revisar el registro de Helios en VMLifecycle al arrancar la VM.'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 1b. L3-CAPS-01: helios-host /v1/diag/gpu-caps (graceful fallback on 404)
  {
    const t0 = Date.now()
    if (!heliosReachable) {
      checks.push({
        id: 'L3-CAPS-01',
        layer: 'L3',
        title: 'Helios Host Vulkan GPU Capabilities (/v1/diag/gpu-caps)',
        status: 'skip',
        severity: 'info',
        summary: 'helios-host inalcanzable; /v1/diag/gpu-caps omitido.',
        evidence: { helios_reachable: false },
        durationMs: Date.now() - t0
      })
    } else {
      const capsRes = await fetchHeliosJson(baseUrl, '/v1/diag/gpu-caps', 2000)
      if (capsRes.status === 404 || capsRes.status === 405) {
        checks.push({
          id: 'L3-CAPS-01',
          layer: 'L3',
          title: 'Helios Host Vulkan GPU Capabilities (/v1/diag/gpu-caps)',
          status: 'skip',
          severity: 'info',
          summary: 'helios-host no expone /v1/diag/gpu-caps (versión anterior del daemon).',
          evidence: { endpoint_supported: false, http_status: capsRes.status },
          durationMs: Date.now() - t0
        })
      } else if (!capsRes.ok || !capsRes.data || typeof capsRes.data !== 'object') {
        checks.push({
          id: 'L3-CAPS-01',
          layer: 'L3',
          title: 'Helios Host Vulkan GPU Capabilities (/v1/diag/gpu-caps)',
          status: 'warn',
          severity: 'warning',
          summary: `Error consultando /v1/diag/gpu-caps (${capsRes.error ?? `HTTP ${capsRes.status}`}).`,
          evidence: { endpoint_supported: true, http_status: capsRes.status },
          durationMs: Date.now() - t0
        })
      } else {
        const caps = capsRes.data as Record<string, unknown>
        const gpusArr = Array.isArray(caps.gpus) ? (caps.gpus as Array<Record<string, unknown>>) : []
        const firstGpu = gpusArr[0] ?? {}
        const ver = typeof caps.version === 'string' ? caps.version : 'unknown'
        const protoVer = typeof caps.proto_ver === 'number' ? caps.proto_ver : 0
        const vendor = String(caps.vendor ?? firstGpu.vendor ?? 'unknown')
        const apiVer = String(caps.vulkan_api_version ?? firstGpu.api_version_str ?? 'unknown')
        const gpuCount = Number(caps.gpu_count ?? gpusArr.length ?? 0) || 0
        if (options.sharedState) {
          options.sharedState.heliosVersion = ver !== 'unknown' ? ver : null
          options.sharedState.heliosProtoVer = protoVer > 0 ? protoVer : null
        }
        const vulkanOk = caps.vulkan_available !== false && (gpuCount > 0 || caps.status === 'ok')
        checks.push({
          id: 'L3-CAPS-01',
          layer: 'L3',
          title: 'Helios Host Vulkan GPU Capabilities (/v1/diag/gpu-caps)',
          status: vulkanOk ? 'pass' : 'fail',
          severity: vulkanOk ? 'info' : 'critical',
          summary: vulkanOk
            ? `Capacidades Vulkan Helios OK (gpus=${gpuCount}, vendor=${vendor}, api=${apiVer}, proto_ver=${protoVer}).`
            : 'helios-host reporta Vulkan no disponible en el host.',
          evidence: {
            endpoint_supported: true,
            vulkan_available: vulkanOk,
            gpu_count: gpuCount,
            gpu_vendor: vendor,
            vulkan_api_version: apiVer,
            driver_version: String(caps.driver_version ?? 'unknown'),
            host_version: ver,
            proto_ver: protoVer,
            seccomp_mode: Number(caps.seccomp_mode ?? -1),
            af_vsock_ok: Boolean(caps.af_vsock_ok ?? true),
            external_memory_fd: Boolean(caps.external_memory_fd ?? firstGpu.ext_mem_host ?? true),
            timeline_semaphore: Boolean(caps.timeline_semaphore ?? true)
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 1c. L3-TRACE-01: helios-host /v1/vms/:id/debug-trace (when Debug Mode is active)
  {
    const t0 = Date.now()
    if (!options.debugModeActive || !heliosReachable) {
      checks.push({
        id: 'L3-TRACE-01',
        layer: 'L3',
        title: 'Helios Host Debug Trace (/v1/vms/:id/debug-trace)',
        status: 'skip',
        severity: 'info',
        summary: !options.debugModeActive
          ? 'Debug Mode inactivo; traza de helios-host omitida.'
          : 'helios-host inalcanzable; traza omitida.',
        evidence: { debug_mode_active: Boolean(options.debugModeActive), helios_reachable: heliosReachable },
        durationMs: Date.now() - t0
      })
    } else {
      const traceRes = await fetchHeliosJson(baseUrl, `/v1/vms/${encodeURIComponent(vm.vmId)}/debug-trace`, 2000)
      if (traceRes.status === 404 || traceRes.status === 405) {
        checks.push({
          id: 'L3-TRACE-01',
          layer: 'L3',
          title: 'Helios Host Debug Trace (/v1/vms/:id/debug-trace)',
          status: 'skip',
          severity: 'info',
          summary: 'Endpoint /v1/vms/:id/debug-trace no soportado en esta versión de helios-host.',
          evidence: { endpoint_supported: false, http_status: traceRes.status },
          durationMs: Date.now() - t0
        })
      } else if (!traceRes.ok || !traceRes.data || typeof traceRes.data !== 'object') {
        checks.push({
          id: 'L3-TRACE-01',
          layer: 'L3',
          title: 'Helios Host Debug Trace (/v1/vms/:id/debug-trace)',
          status: 'warn',
          severity: 'warning',
          summary: `No se pudo leer debug-trace de helios-host (${traceRes.error ?? `HTTP ${traceRes.status}`}).`,
          evidence: { http_status: traceRes.status },
          durationMs: Date.now() - t0
        })
      } else {
        const data = traceRes.data as Record<string, unknown>
        const events = Array.isArray(data.events) ? data.events : (Array.isArray(data.entries) ? data.entries : [])
        const errCount = Number(data.error_count ?? data.vk_errors ?? 0) || 0
        checks.push({
          id: 'L3-TRACE-01',
          layer: 'L3',
          title: 'Helios Host Debug Trace (/v1/vms/:id/debug-trace)',
          status: errCount > 0 ? 'warn' : 'pass',
          severity: errCount > 0 ? 'warning' : 'info',
          summary: `Traza Helios recolectada (${events.length} entradas, errores=${errCount}).`,
          evidence: {
            trace_enabled: Boolean(data.enabled ?? true),
            trace_entries_count: events.length,
            error_count: errCount,
            ttl_remaining_sec: Number(data.ttl_remaining_sec ?? 0) || 0
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 1d. L3-E2E-01: Isolated __diag_ephemeral__ Vulkan/CAS/VRAM delta=0 active probe
  {
    const t0 = Date.now()
    if (options.includeActiveProbes === false) {
      checks.push({
        id: 'L3-E2E-01',
        layer: 'L3',
        title: 'Helios Ephemeral Active Probe (Vulkan / CAS / VRAM Delta=0)',
        status: 'skip',
        severity: 'info',
        summary: 'Sondas activas deshabilitadas por el operador (`includeActiveProbes=false`).',
        evidence: { active_probes_enabled: false },
        durationMs: Date.now() - t0
      })
    } else if (!heliosReachable) {
      checks.push({
        id: 'L3-E2E-01',
        layer: 'L3',
        title: 'Helios Ephemeral Active Probe (Vulkan / CAS / VRAM Delta=0)',
        status: 'skip',
        severity: 'info',
        summary: 'helios-host inalcanzable; sonda activa omitida.',
        evidence: { helios_reachable: false },
        durationMs: Date.now() - t0
      })
    } else {
      const probeRes = await fetchHeliosJson(
        baseUrl,
        '/v1/diag/active-probe',
        3000,
        'POST',
        { vm_id: '__diag_ephemeral__' }
      )
      if (probeRes.status === 404 || probeRes.status === 405) {
        checks.push({
          id: 'L3-E2E-01',
          layer: 'L3',
          title: 'Helios Ephemeral Active Probe (Vulkan / CAS / VRAM Delta=0)',
          status: 'skip',
          severity: 'info',
          summary: 'Endpoint /v1/diag/active-probe no soportado en esta versión de helios-host.',
          evidence: { endpoint_supported: false, http_status: probeRes.status },
          durationMs: Date.now() - t0
        })
      } else if (!probeRes.ok || !probeRes.data || typeof probeRes.data !== 'object') {
        checks.push({
          id: 'L3-E2E-01',
          layer: 'L3',
          title: 'Helios Ephemeral Active Probe (Vulkan / CAS / VRAM Delta=0)',
          status: 'fail',
          severity: 'critical',
          summary: `Sonda activa Helios falló (${probeRes.error ?? `HTTP ${probeRes.status}`}).`,
          evidence: { endpoint_supported: true, http_status: probeRes.status, probe_ok: false },
          durationMs: Date.now() - t0
        })
      } else {
        const p = probeRes.data as Record<string, unknown>
        const probeOk = p.ok !== false && p.vulkan_ok !== false
        const casOk = p.cas_ok !== false
        const vramDelta = Number(p.vram_delta_bytes ?? 0) || 0
        const status = !probeOk || !casOk ? 'fail' : (vramDelta !== 0 ? 'warn' : 'pass')

        checks.push({
          id: 'L3-E2E-01',
          layer: 'L3',
          title: 'Helios Ephemeral Active Probe (Vulkan / CAS / VRAM Delta=0)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: status === 'pass'
            ? `Sonda activa __diag_ephemeral__ OK (Vulkan+CAS verificados, vram_delta_bytes=${vramDelta}).`
            : `Anomalía en sonda activa Helios (ok=${probeOk}, cas_ok=${casOk}, vram_delta_bytes=${vramDelta}).`,
          evidence: {
            endpoint_supported: true,
            probe_ok: probeOk,
            vulkan_ok: p.vulkan_ok !== false,
            cas_ok: casOk,
            vram_delta_bytes: vramDelta,
            probe_duration_ms: Number(p.duration_ms ?? (Date.now() - t0)) || 0
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 2. L3-SHM-01 & L3-SYNC-01 & L3-VRAM-01: Binary SHM Superblock, Q0..Q7 & HostStatusBlock sync_slots[0..479]
  const shmDir = (process.env.HELIOS_SHM_DIR || '/dev/shm/helios').replace(/\/+$/, '')
  const shmPath =
    options.sharedState?.heliosShmPath ||
    [path.join(shmDir, `${vm.vmId}.shm`), path.join(shmDir, `${vm.internalName}.shm`)].find(p => fs.existsSync(p)) ||
    null

  if (!shmPath || !isRunning) {
    checks.push({
      id: 'L3-SHM-01',
      layer: 'L3',
      title: 'Helios SHM Superblock, Handshake & Q0..Q7 Ring State',
      status: expectsGpu && isRunning ? 'fail' : 'skip',
      severity: expectsGpu && isRunning ? 'critical' : 'info',
      summary: expectsGpu && isRunning
        ? 'No se puede inspeccionar el Superblock Helios SHM porque el archivo no existe.'
        : 'Inspección binaria Helios SHM omitida (VM detenida o sin GPU Helios).',
      evidence: { shm_present: Boolean(shmPath), vm_running: isRunning },
      durationMs: 0
    })
    checks.push({
      id: 'L3-SYNC-01',
      layer: 'L3',
      title: 'Helios HostStatusBlock sync_slots (0x1100) & WSI Stall Detection',
      status: 'skip',
      severity: 'info',
      summary: 'Inspección de sync_slots omitida (SHM inactivo).',
      evidence: { shm_present: Boolean(shmPath) },
      durationMs: 0
    })
    return checks
  }

  const tShm0 = Date.now()
  const snap1Buf = readShmHeaderWindow(shmPath)
  const snap1 = snap1Buf ? parseHeliosShmHeader(snap1Buf) : null

  // Short 50ms delta probe to detect stuck Q0 command backlog or stalled sync_slots
  await sleep(50)
  const snap2Buf = readShmHeaderWindow(shmPath)
  const snap2 = snap2Buf ? parseHeliosShmHeader(snap2Buf) : null

  const snap = snap2 ?? snap1
  if (!snap || !snap.magicOk) {
    checks.push({
      id: 'L3-SHM-01',
      layer: 'L3',
      title: 'Helios SHM Superblock, Handshake & Q0..Q7 Ring State',
      status: 'fail',
      severity: 'critical',
      summary: 'Magic HLOS inválido o cabecera SHM ilegible en /dev/shm/helios.',
      evidence: { magic_ok: false },
      durationMs: Date.now() - tShm0
    })
    return checks
  }

  const q0s1 = snap1?.queues[0]
  const q0s2 = snap.queues[0]
  const q0Pending = q0s2?.cmdPendingBytes ?? 0
  const q0Stuck = Boolean(
    q0s1 &&
    q0s2 &&
    q0s1.cmdPendingBytes > 0 &&
    q0s2.cmdPendingBytes > 0 &&
    q0s1.cmdTail === q0s2.cmdTail &&
    q0s1.consumedCmdSeq === q0s2.consumedCmdSeq
  )

  const handshakeOk = snap.hostState === 2 && (snap.guestState === 2 || snap.guestState === 0)
  const guestDetached = snap.guestState === 0
  const shmFail = snap.stickyDeviceLost || snap.hostState !== 2 || q0Stuck || snap.asyncErrorCount > 0
  const shmWarn = !shmFail && (guestDetached || q0Pending > 0)

  checks.push({
    id: 'L3-SHM-01',
    layer: 'L3',
    title: 'Helios SHM Superblock, Handshake & Q0..Q7 Ring State',
    status: shmFail ? 'fail' : shmWarn ? 'warn' : 'pass',
    severity: shmFail ? 'critical' : shmWarn ? 'warning' : 'info',
    summary: shmFail
      ? `Anomalía SHM Helios: host_state=${snap.hostState}, guest_state=${snap.guestState}, sticky_device_lost=${snap.stickyDeviceLost}, q0_cmd_stuck=${q0Stuck}, async_errors=${snap.asyncErrorCount}.`
      : guestDetached
        ? `Helios SHM listo (host_state=${snap.hostState}), pero ningún proceso 3D guest está adjunto actualmente (guest_state=0).`
        : `Helios SHM activo (host_state=2, guest_state=2, epoch=${snap.sessionEpoch}, queues=${snap.queueCount}, last_present_id=${snap.lastPresentCompleteId}).`,
    evidence: {
      magic_ok: snap.magicOk,
      host_state: snap.hostState,
      guest_state: snap.guestState,
      handshake_ok: handshakeOk,
      session_epoch: snap.sessionEpoch,
      queue_count: snap.queueCount,
      active_features_hex: snap.activeFeaturesHex,
      sticky_device_lost: snap.stickyDeviceLost,
      first_async_error_vk_result: snap.firstAsyncErrorVkResult,
      async_error_count: snap.asyncErrorCount,
      last_present_complete_id: snap.lastPresentCompleteId,
      encoder_queue_depth: snap.encoderQueueDepth,
      last_encode_us: snap.lastEncodeUs,
      q0_cmd_head: q0s2?.cmdHead ?? 0,
      q0_cmd_tail: q0s2?.cmdTail ?? 0,
      q0_cmd_pending_bytes: q0Pending,
      q0_cmd_stuck: q0Stuck,
      q0_comp_pending_bytes: q0s2?.compPendingBytes ?? 0
    },
    recommendation: shmFail
      ? 'Inspeccionar el worker de helios-host para esta VM: una cola Q0 con cmd_head != cmd_tail sin avanzar o sticky_device_lost indica bloqueo en el dispatcher Vulkan/DXVK.'
      : undefined,
    durationMs: Date.now() - tShm0
  })

  // L3-SYNC-01: HostStatusBlock sync_slots[0..479] stall detection (Quasimorph/DXVK WSI sync diagnosis)
  {
    const tSync0 = Date.now()
    const stalledOddSlots: number[] = []
    if (snap1 && snap2) {
      const map1 = new Map(snap1.nonZeroSyncSlots.map(s => [s.slot, s.value]))
      for (const s2 of snap2.nonZeroSyncSlots) {
        // WSI swapchain timeline_sync_slots occupy even slots in [448..478] and MUST advance by 2*k (even values).
        // Fence epochs [0..447] and present_id slots (odd slots [449..479]) legitimately hold odd values.
        const isWsiTimelineSlot = s2.slot >= 448 && s2.slot < 480 && (s2.slot & 1) === 0
        const v1 = map1.get(s2.slot)
        if (isWsiTimelineSlot && (s2.value & 1) === 1 && v1 === s2.value) {
          stalledOddSlots.push(s2.slot)
        }
      }
    }

    const activeGuest = snap.guestState === 2
    const syncStallFail = activeGuest && stalledOddSlots.length > 0 && (q0Stuck || snap.encoderQueueDepth > 0 || snap.stickyDeviceLost)
    const syncStallWarn = !syncStallFail && activeGuest && stalledOddSlots.length > 0

    checks.push({
      id: 'L3-SYNC-01',
      layer: 'L3',
      title: 'Helios HostStatusBlock sync_slots (0x1100) & WSI Stall Detection',
      status: syncStallFail ? 'fail' : syncStallWarn ? 'warn' : 'pass',
      severity: syncStallFail ? 'critical' : syncStallWarn ? 'warning' : 'info',
      summary: syncStallFail
        ? `Detectados ${stalledOddSlots.length} sync_slots en valor impar sin avanzar (posible deadlock WSI/DXVK encode_done_val).`
        : syncStallWarn
          ? `${stalledOddSlots.length} sync_slot(s) con valor impar sin cambio durante la ventana de 50 ms.`
          : `sync_slots saludables (${snap.nonZeroSyncSlots.length} activos, ${snap.oddSyncSlotCount} impares).`,
      evidence: {
        active_sync_slots: snap.nonZeroSyncSlots.length,
        odd_sync_slots_detected: stalledOddSlots.length > 0,
        odd_sync_slot_count: snap.oddSyncSlotCount,
        stalled_sync_slots: syncStallFail,
        stalled_odd_slot_count: stalledOddSlots.length,
        sample_stalled_slots: stalledOddSlots.slice(0, 8).join(',')
      },
      recommendation:
        syncStallFail || syncStallWarn
          ? 'Revisar señalización de `encode_done_val` y polling de `sync_slots` en `helios-host` (`vk_dxvk_sync_wsi.dm` / `session_vk_sync.dm`).'
          : undefined,
      durationMs: Date.now() - tSync0
    })
  }

  // L3-VRAM-01: GPU VRAM Ledger Pressure
  {
    const tVram0 = Date.now()
    const pressure = snap.vramPressureLevel
    const pct = snap.vramHardLimitMb > 0 ? Math.round((snap.vramUsedMb / snap.vramHardLimitMb) * 1000) / 10 : 0
    const status = pressure >= 2 || pct >= 95 ? 'fail' : pressure === 1 || pct >= 80 ? 'warn' : 'pass'

    checks.push({
      id: 'L3-VRAM-01',
      layer: 'L3',
      title: 'Helios GPU VRAM Quota & Pressure Telemetry',
      status,
      severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
      summary:
        status === 'pass'
          ? `VRAM utilizada ${snap.vramUsedMb} MiB / hard ${snap.vramHardLimitMb} MiB (presión=${pressure}).`
          : `Presión de VRAM elevada (nivel=${pressure}, uso=${snap.vramUsedMb}/${snap.vramHardLimitMb} MiB, ${pct}%).`,
      evidence: {
        vram_used_mb: snap.vramUsedMb,
        vram_soft_limit_mb: snap.vramSoftLimitMb,
        vram_hard_limit_mb: snap.vramHardLimitMb,
        vram_pressure_level: pressure,
        vram_used_pct: pct
      },
      recommendation:
        status !== 'pass'
          ? 'Ajustar cuota VRAM elástica (`gpuVramMaxMb`) o liberar cargas 3D concurrentes.'
          : undefined,
      durationMs: Date.now() - tVram0
    })
  }

  return checks
}
