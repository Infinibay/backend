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
// HostStatusBlock CL3 — RFC-0003 WDDM 2.x KMD Telemetry (0x10C0..0x1100 absolute when HSB base = 0x1000)
export const HSB_OFF_KMD_FENCE_COMPLETED = 0x00c0
export const HSB_OFF_KMD_FENCE_NODE1_COMPLETED = 0x00c8
export const HSB_OFF_KMD_VSYNC_SEQ = 0x00d0
export const HSB_OFF_KMD_IRQ_ARMED = 0x00d8
export const HSB_OFF_KMD_ACTIVE_PRIMARY_SURFACE_ID = 0x00dc
export const HSB_OFF_KMD_ACTIVE_PRESENT_ID = 0x00e0
export const HSB_OFF_SYNC_SLOTS = 0x0100 // 0x1100 absolute when HSB base = 0x1000
export const SYNC_SLOT_COUNT = 480
export const SYNC_SLOT_KMD_START = 320
export const SYNC_SLOT_KMD_END = 384
export const HPRS_PERSISTENT_DESKTOP_SURFACE_ID = 0xffff0001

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
  kmdFenceCompleted: number
  kmdFenceNode1Completed: number
  kmdVsyncSeq: number
  kmdIrqArmed: number
  kmdActivePrimarySurfaceId: number
  kmdActivePresentId: number
  kmdMonitoredSyncSlotsCount: number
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
    kmdFenceCompleted: 0,
    kmdFenceNode1Completed: 0,
    kmdVsyncSeq: 0,
    kmdIrqArmed: 0,
    kmdActivePrimarySurfaceId: 0,
    kmdActivePresentId: 0,
    kmdMonitoredSyncSlotsCount: 0,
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
  let kmdFenceCompleted = 0
  let kmdFenceNode1Completed = 0
  let kmdVsyncSeq = 0
  let kmdIrqArmed = 0
  let kmdActivePrimarySurfaceId = 0
  let kmdActivePresentId = 0
  let kmdMonitoredSyncSlotsCount = 0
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
    kmdFenceCompleted = Number(buf.readBigUInt64LE(statusBase + HSB_OFF_KMD_FENCE_COMPLETED))
    kmdFenceNode1Completed = Number(buf.readBigUInt64LE(statusBase + HSB_OFF_KMD_FENCE_NODE1_COMPLETED))
    kmdVsyncSeq = Number(buf.readBigUInt64LE(statusBase + HSB_OFF_KMD_VSYNC_SEQ))
    kmdIrqArmed = buf.readUInt32LE(statusBase + HSB_OFF_KMD_IRQ_ARMED)
    kmdActivePrimarySurfaceId = buf.readUInt32LE(statusBase + HSB_OFF_KMD_ACTIVE_PRIMARY_SURFACE_ID)
    kmdActivePresentId = Number(buf.readBigUInt64LE(statusBase + HSB_OFF_KMD_ACTIVE_PRESENT_ID))

    const slotsBase = statusBase + HSB_OFF_SYNC_SLOTS
    for (let slot = 0; slot < SYNC_SLOT_COUNT; slot++) {
      const off = slotsBase + slot * 8
      if (off + 8 > buf.length) break
      const raw = buf.readBigUInt64LE(off)
      if (raw !== BigInt(0)) {
        const val = Number(raw)
        nonZeroSyncSlots.push({ slot, value: val })
        if (slot >= SYNC_SLOT_KMD_START && slot < SYNC_SLOT_KMD_END) {
          kmdMonitoredSyncSlotsCount++
        }
        if ((raw & BigInt(1)) === BigInt(1)) {
          oddSyncSlotCount++
        }
      }
    }
  }

  const queues: ParsedHeliosQueue[] = []
  const maxQ = Math.min(16, Math.max(0, queueCount))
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
    kmdFenceCompleted,
    kmdFenceNode1Completed,
    kmdVsyncSeq,
    kmdIrqArmed,
    kmdActivePrimarySurfaceId,
    kmdActivePresentId,
    kmdMonitoredSyncSlotsCount,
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

function decodeFaultedQueueMask (mask: number): number[] {
  if (!Number.isFinite(mask) || mask <= 0) return []
  const out: number[] = []
  let bits = BigInt(Math.trunc(mask))
  for (let q = 0; q < 64 && bits > BigInt(0); q++) {
    if ((bits & BigInt(1)) !== BigInt(0)) out.push(q)
    bits >>= BigInt(1)
  }
  return out
}

interface HeliosVmEntry {
  vm_id?: string
  faulted_queues_mask?: number
  draws_executed?: number
  shaders_created?: number
  pipelines_created?: number
  wddm_presents_executed?: number
  queue_submits?: number
  active_contexts?: number
  max_contexts?: number
  context_cap_rejections?: number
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
  let matchedVmEntry: HeliosVmEntry | undefined
  {
    const t0 = Date.now()
    const [health, gpus, vms] = await Promise.all([
      fetchHeliosJson(baseUrl, '/v1/health'),
      fetchHeliosJson(baseUrl, '/v1/gpus'),
      fetchHeliosJson(baseUrl, '/v1/vms')
    ])

    const gpuList = Array.isArray(gpus.data) ? gpus.data : []
    const vmList = Array.isArray(vms.data) ? (vms.data as HeliosVmEntry[]) : []
    matchedVmEntry = vmList.find(entry => entry.vm_id === vm.vmId || entry.vm_id === vm.internalName)
    const vmRegistered = Boolean(matchedVmEntry)

    if (!health.ok) {
      checks.push({
        id: 'L3-HOST-01',
        layer: 'L3',
        title: 'Helios Host Control Plane (:9454)',
        status: expectsGpu ? 'fail' : 'skip',
        severity: expectsGpu ? 'critical' : 'info',
        summary: expectsGpu
          ? `helios-host is not responding at ${baseUrl}/v1/health (${health.error ?? `HTTP ${health.status}`}).`
          : 'helios-host is inactive and this desktop does not use Helios shared GPU.',
        evidence: {
          helios_reachable: false,
          health_http_status: health.status,
          expects_gpu: expectsGpu
        },
        recommendation: expectsGpu
          ? 'Check the infinibay-helios-host container and recreate it alongside backend if backend was restarted.'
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
          ? `helios-host active (${gpuList.length} GPU(s)), but this gpuMode=shared VM is NOT registered in /v1/vms.`
          : `helios-host healthy (${gpuList.length} GPU(s), ${vmList.length} registered VM(s), vm_registered=${vmRegistered}).`,
        evidence: {
          helios_reachable: true,
          health_http_status: health.status,
          host_gpu_count: gpuList.length,
          registered_vms_count: vmList.length,
          vm_registered: vmRegistered
        },
        recommendation: missingRegistration
          ? 'Inspect Helios registration in VMLifecycle when starting the VM.'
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
        summary: 'helios-host unreachable; /v1/diag/gpu-caps skipped.',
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
          summary: 'helios-host does not expose /v1/diag/gpu-caps (older daemon version).',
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
          summary: `Failed querying /v1/diag/gpu-caps (${capsRes.error ?? `HTTP ${capsRes.status}`}).`,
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
            ? `Helios Vulkan capabilities OK (gpus=${gpuCount}, vendor=${vendor}, api=${apiVer}, proto_ver=${protoVer}).`
            : 'helios-host reports Vulkan unavailable on the host.',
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
          ? 'Debug Mode inactive; helios-host trace skipped.'
          : 'helios-host unreachable; trace skipped.',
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
          summary: 'Endpoint /v1/vms/:id/debug-trace not supported in this helios-host version.',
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
          summary: `Could not read helios-host debug-trace (${traceRes.error ?? `HTTP ${traceRes.status}`}).`,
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
          summary: `Helios trace collected (${events.length} entries, errors=${errCount}).`,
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
        summary: 'Active probes disabled by operator (`includeActiveProbes=false`).',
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
        summary: 'helios-host unreachable; active probe skipped.',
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
          summary: 'Endpoint /v1/diag/active-probe not supported in this helios-host version.',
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
          summary: `Helios active probe failed (${probeRes.error ?? `HTTP ${probeRes.status}`}).`,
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
            ? `Active probe __diag_ephemeral__ OK (Vulkan+CAS verified, vram_delta_bytes=${vramDelta}).`
            : `Helios active probe anomaly (ok=${probeOk}, cas_ok=${casOk}, vram_delta_bytes=${vramDelta}).`,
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
  const faultedQueuesMask = typeof matchedVmEntry?.faulted_queues_mask === 'number' && Number.isFinite(matchedVmEntry.faulted_queues_mask)
    ? matchedVmEntry.faulted_queues_mask
    : 0
  const quarantinedQueueIds = decodeFaultedQueueMask(faultedQueuesMask)
  const hasQuarantinedQueues = quarantinedQueueIds.length > 0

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
      status: (expectsGpu && isRunning) || hasQuarantinedQueues ? 'fail' : 'skip',
      severity: (expectsGpu && isRunning) || hasQuarantinedQueues ? 'critical' : 'info',
      summary: hasQuarantinedQueues
        ? `Helios reported quarantined SHM queue(s) [${quarantinedQueueIds.join(',')}] (faulted_queues_mask=${faultedQueuesMask}), and the SHM backing file is unavailable for header inspection.`
        : expectsGpu && isRunning
          ? 'Cannot inspect Helios SHM Superblock because the backing file does not exist.'
          : 'Helios SHM binary inspection skipped (VM stopped or Helios GPU not enabled).',
      evidence: {
        shm_present: Boolean(shmPath),
        vm_running: isRunning,
        faulted_queues_mask: faultedQueuesMask,
        faulted_queue_count: quarantinedQueueIds.length,
        quarantined_queue_count: quarantinedQueueIds.length,
        quarantined_queues: quarantinedQueueIds.join(',')
      },
      durationMs: 0
    })
    checks.push({
      id: 'L3-SYNC-01',
      layer: 'L3',
      title: 'Helios HostStatusBlock sync_slots (0x1100) & WSI Stall Detection',
      status: 'skip',
      severity: 'info',
      summary: 'sync_slots inspection skipped (SHM inactive).',
      evidence: { shm_present: Boolean(shmPath) },
      durationMs: 0
    })
    checks.push({
      id: 'L3-WDDM-01',
      layer: 'L3',
      title: 'Helios WDDM 2.x KMD Scanout, VSync & Fence Telemetry (CL3 0x10C0)',
      status: 'skip',
      severity: 'info',
      summary: 'WDDM 2.x CL3 telemetry skipped (SHM inactive).',
      evidence: { shm_present: Boolean(shmPath), wddm_active: false },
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
      summary: 'Invalid HLOS magic or unreadable SHM header in /dev/shm/helios.',
      evidence: { magic_ok: false },
      durationMs: Date.now() - tShm0
    })
    return checks
  }

  const q0s1 = snap1?.queues[0]
  const q0s2 = snap.queues[0]
  const q0Pending = q0s2?.cmdPendingBytes ?? 0
  const stuckQueueIds: number[] = []
  for (let qi = 0; qi < snap.queues.length; qi++) {
    const qs1 = snap1?.queues[qi]
    const qs2 = snap.queues[qi]
    if (
      qs1 &&
      qs2 &&
      qs1.cmdPendingBytes > 0 &&
      qs2.cmdPendingBytes > 0 &&
      qs1.cmdTail === qs2.cmdTail &&
      qs1.consumedCmdSeq === qs2.consumedCmdSeq
    ) {
      stuckQueueIds.push(qs2.queueId)
    }
  }
  const q0Stuck = stuckQueueIds.includes(0)
  const anyQueueStuck = stuckQueueIds.length > 0
  const activeContexts = typeof matchedVmEntry?.active_contexts === 'number' && Number.isFinite(matchedVmEntry.active_contexts)
    ? matchedVmEntry.active_contexts
    : -1
  const maxContexts = typeof matchedVmEntry?.max_contexts === 'number' && Number.isFinite(matchedVmEntry.max_contexts)
    ? matchedVmEntry.max_contexts
    : -1
  const contextCapRejections = typeof matchedVmEntry?.context_cap_rejections === 'number' && Number.isFinite(matchedVmEntry.context_cap_rejections)
    ? matchedVmEntry.context_cap_rejections
    : 0
  const contextPoolExhausted = (maxContexts > 0 && activeContexts >= maxContexts) || contextCapRejections > 0

  const handshakeOk = snap.hostState === 2 && (snap.guestState === 2 || snap.guestState === 0)
  const guestDetached = snap.guestState === 0
  const shmFail = snap.stickyDeviceLost || snap.hostState !== 2 || anyQueueStuck || hasQuarantinedQueues || snap.asyncErrorCount > 0 || contextPoolExhausted
  const shmWarn = !shmFail && (guestDetached || q0Pending > 0)

  checks.push({
    id: 'L3-SHM-01',
    layer: 'L3',
    title: 'Helios SHM Superblock, Handshake & Q0..Q15 Ring State',
    status: shmFail ? 'fail' : shmWarn ? 'warn' : 'pass',
    severity: shmFail ? 'critical' : shmWarn ? 'warning' : 'info',
    summary: shmFail
      ? contextPoolExhausted
        ? `Helios VM context pool exhausted (active_contexts=${activeContexts}/${maxContexts}, cap_rejections=${contextCapRejections}) — new D3D11/Vulkan/DWM sessions are being rejected with HandleCapExceeded.`
        : `Helios SHM anomaly: host_state=${snap.hostState}, guest_state=${snap.guestState}, sticky_device_lost=${snap.stickyDeviceLost}, quarantined_queues=[${quarantinedQueueIds.join(',')}], stuck_queues=[${stuckQueueIds.join(',')}], async_errors=${snap.asyncErrorCount}.`
      : guestDetached
        ? `Helios SHM ready (host_state=${snap.hostState}), but no 3D guest process is currently attached (guest_state=0).`
        : `Helios SHM active (host_state=2, guest_state=2, epoch=${snap.sessionEpoch}, queues=${snap.queueCount}, last_present_id=${snap.lastPresentCompleteId}).`,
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
      faulted_queues_mask: faultedQueuesMask,
      faulted_queue_count: quarantinedQueueIds.length,
      quarantined_queue_count: quarantinedQueueIds.length,
      quarantined_queues: quarantinedQueueIds.join(','),
      stuck_queue_count: stuckQueueIds.length,
      stuck_queues: stuckQueueIds.join(','),
      active_contexts: activeContexts,
      max_contexts: maxContexts,
      context_cap_rejections: contextCapRejections,
      context_pool_exhausted: contextPoolExhausted,
      q0_cmd_head: q0s2?.cmdHead ?? 0,
      q0_cmd_tail: q0s2?.cmdTail ?? 0,
      q0_cmd_pending_bytes: q0Pending,
      q0_cmd_stuck: q0Stuck,
      q0_comp_pending_bytes: q0s2?.compPendingBytes ?? 0
    },
    recommendation: shmFail
      ? contextPoolExhausted
        ? 'Helios host VM context table hit its limit (typically leaked across guest soft reboots or terminated processes). Update `helios-host` and `helios_kmd.sys` to v0.2.4+ (512-context cap + Q0 delegated process/boot reclamation) and reboot the guest.'
        : hasQuarantinedQueues
          ? `Queue(s) [${quarantinedQueueIds.join(',')}] were quarantined by helios-host (e.g. BulkArena H2G/G2H packet spill overflow or guest driver mismatch, causing blank browser windows or Explorer/DWM crashes). Inspect helios-host stderr logs and confirm guest UMD bulk chunk size fits H2G BulkArena headroom.`
          : 'Inspect the helios-host worker for this VM: a stalled command ring (Q0..Q15) with cmd_head != cmd_tail or sticky_device_lost indicates a hang or quarantine in the Vulkan/DXVK dispatcher.'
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
        ? `Detected ${stalledOddSlots.length} WSI sync_slot(s) stuck at an odd value without advancing (possible WSI/DXVK encode_done_val deadlock).`
        : syncStallWarn
          ? `${stalledOddSlots.length} WSI sync_slot(s) remained at an odd value across the 50 ms probe window.`
          : `sync_slots healthy (${snap.nonZeroSyncSlots.length} active, ${snap.oddSyncSlotCount} odd).`,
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
          ? 'Inspect `encode_done_val` signaling and `sync_slots` polling in `helios-host` (`vk_dxvk_sync_wsi.dm` / `session_vk_sync.dm`).'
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
          ? `VRAM usage ${snap.vramUsedMb} MiB / hard limit ${snap.vramHardLimitMb} MiB (pressure=${pressure}).`
          : `Elevated VRAM pressure (level=${pressure}, usage=${snap.vramUsedMb}/${snap.vramHardLimitMb} MiB, ${pct}%).`,
      evidence: {
        vram_used_mb: snap.vramUsedMb,
        vram_soft_limit_mb: snap.vramSoftLimitMb,
        vram_hard_limit_mb: snap.vramHardLimitMb,
        vram_pressure_level: pressure,
        vram_used_pct: pct
      },
      recommendation:
        status !== 'pass'
          ? 'Increase elastic VRAM quota (`gpuVramMaxMb`) or reduce concurrent 3D workloads.'
          : undefined,
      durationMs: Date.now() - tVram0
    })
  }

  // L3-WDDM-01: HostStatusBlock CL3 (0x10C0..0x1100) WDDM 2.x KMD scanout, VSync & fence telemetry
  {
    const tWddm0 = Date.now()
    const wddmActive =
      snap.kmdVsyncSeq > 0 ||
      snap.kmdActivePrimarySurfaceId > 0 ||
      snap.kmdFenceCompleted > 0 ||
      snap.kmdFenceNode1Completed > 0 ||
      snap.kmdActivePresentId > 0 ||
      snap.kmdMonitoredSyncSlotsCount > 0

    const vsyncDelta = snap1 ? Math.max(0, snap.kmdVsyncSeq - snap1.kmdVsyncSeq) : 0
    const fenceDelta = snap1 ? Math.max(0, snap.kmdFenceCompleted - snap1.kmdFenceCompleted) : 0
    const presentDelta = snap1 ? Math.max(0, snap.kmdActivePresentId - snap1.kmdActivePresentId) : 0
    const persistentPrimaryPinned = snap.kmdActivePrimarySurfaceId === HPRS_PERSISTENT_DESKTOP_SURFACE_ID
    const primaryLost = wddmActive && snap.kmdActivePrimarySurfaceId === 0 && snap.kmdActivePresentId > 0
    const drawsExecuted = typeof matchedVmEntry?.draws_executed === 'number' ? matchedVmEntry.draws_executed : -1
    const shadersCreated = typeof matchedVmEntry?.shaders_created === 'number' ? matchedVmEntry.shaders_created : -1
    const wddmPresentsExecuted = typeof matchedVmEntry?.wddm_presents_executed === 'number' ? matchedVmEntry.wddm_presents_executed : -1
    const zeroDrawWddmPresent = Boolean(
      wddmActive &&
      snap.guestState === 2 &&
      wddmPresentsExecuted > 0 &&
      drawsExecuted === 0
    )
    const wddmFail = wddmActive && (snap.stickyDeviceLost || snap.hostState !== 2 || primaryLost)
    const wddmWarn =
      wddmActive &&
      !wddmFail &&
      (snap.kmdActivePrimarySurfaceId === 0 ||
        zeroDrawWddmPresent ||
        (snap.kmdIrqArmed !== 0 && snap.guestState === 2 && (snap.kmdVsyncSeq === 0 || (presentDelta > 0 && vsyncDelta === 0))))

    checks.push({
      id: 'L3-WDDM-01',
      layer: 'L3',
      title: 'Helios WDDM 2.x KMD Scanout, VSync & Fence Telemetry (CL3 0x10C0)',
      status: !wddmActive ? 'skip' : wddmFail ? 'fail' : wddmWarn ? 'warn' : 'pass',
      severity: !wddmActive ? 'info' : wddmFail ? 'critical' : wddmWarn ? 'warning' : 'info',
      summary: !wddmActive
        ? 'WDDM 2.x KMD CL3 telemetry inactive (VM is running in legacy helios_shm / non-WDDM mode).'
        : wddmFail
          ? `WDDM 2.x KMD fault: primary_surface=0x${snap.kmdActivePrimarySurfaceId.toString(16)}, sticky_device_lost=${snap.stickyDeviceLost}, host_state=${snap.hostState}, kmd_fence=${snap.kmdFenceCompleted}.`
          : zeroDrawWddmPresent
            ? `WDDM 2.x KMD presenting (presents=${wddmPresentsExecuted}) with 0 host GPU draws executed (shaders=${shadersCreated}) — UMD11 draws may be dropped or failing shader/pipeline creation.`
            : wddmWarn
              ? `WDDM 2.x KMD warning: primary_surface=0x${snap.kmdActivePrimarySurfaceId.toString(16)}, vsync_delta=${vsyncDelta}, irq_armed=${snap.kmdIrqArmed}.`
              : `WDDM 2.x KMD healthy (primary=0x${snap.kmdActivePrimarySurfaceId.toString(16)}, fence=${snap.kmdFenceCompleted}, node1=${snap.kmdFenceNode1Completed}, vsync=${snap.kmdVsyncSeq}, present=${snap.kmdActivePresentId}).`,
      evidence: {
        wddm_active: wddmActive,
        kmd_fence_completed: snap.kmdFenceCompleted,
        kmd_fence_node1_completed: snap.kmdFenceNode1Completed,
        kmd_vsync_seq: snap.kmdVsyncSeq,
        kmd_vsync_delta_50ms: vsyncDelta,
        kmd_fence_delta_50ms: fenceDelta,
        kmd_irq_armed: snap.kmdIrqArmed,
        kmd_active_primary_surface_id: snap.kmdActivePrimarySurfaceId,
        kmd_active_primary_surface_hex: `0x${snap.kmdActivePrimarySurfaceId.toString(16)}`,
        kmd_persistent_desktop_pinned: persistentPrimaryPinned,
        kmd_active_present_id: snap.kmdActivePresentId,
        kmd_present_delta_50ms: presentDelta,
        kmd_monitored_sync_slots: snap.kmdMonitoredSyncSlotsCount,
        draws_executed: drawsExecuted,
        shaders_created: shadersCreated,
        wddm_presents_executed: wddmPresentsExecuted,
        zero_draw_wddm_present: zeroDrawWddmPresent,
        active_contexts: activeContexts,
        max_contexts: maxContexts,
        context_cap_rejections: contextCapRejections,
        sticky_device_lost: snap.stickyDeviceLost
      },
      recommendation:
        wddmFail || wddmWarn
          ? zeroDrawWddmPresent
            ? 'Inspect helios_umd11.dll shader compilation, pipeline creation, and D3D11_1 SetShaderWithIfaces bindings: WDDM presents are reaching host without GPU draws.'
            : 'Inspect helios_kmd.sys WDDM scanout pinning (0xFFFF_0001), Hyperion 60 Hz VSync timerfd, and /run/hyperion/<vm>.helios-irq.sock fence eventfd delivery.'
          : undefined,
      durationMs: Date.now() - tWddm0
    })
  }

  return checks
}
