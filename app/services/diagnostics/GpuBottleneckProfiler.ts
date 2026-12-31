import * as fs from 'fs'
import * as path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getInfiniGpuSessionManager } from '@services/console/InfiniGpuSessionManager'
import { getVirtioSocketWatcherServiceOrNull } from '@services/VirtioSocketWatcherService'
import { parseHfb0Header } from './collectors/L2VmmCollector'
import { parseHeliosShmHeader, type ParsedHeliosShmSnapshot } from './collectors/L3HeliosCollector'
import type {
  CachedClientSnapshot,
  CachedOfflineGuestDiag,
  DiagnosticCheckResult,
  DiagnosticRunOptions,
  DiagnosticVmContext,
  EvidenceMap,
  GpuBottleneckComponent,
  GpuBottleneckOverallRating,
  GpuBottleneckReport,
  GpuBottleneckStage,
  GpuBottleneckStageId,
  GpuBottleneckStageStatus,
  GpuPrimaryBottleneck
} from './types'

export type {
  GpuBottleneckComponent,
  GpuBottleneckOverallRating,
  GpuBottleneckReport,
  GpuBottleneckStage,
  GpuBottleneckStageId,
  GpuBottleneckStageStatus,
  GpuPrimaryBottleneck
}

const execFileAsync = promisify(execFile)

export const GPU_FRAME_BUDGET_MS = 16.67
export const GPU_TARGET_FPS = 60

const LIVE_SAMPLE_WINDOW_MS = 400
const HEADLESS_BENCH_FRAMES = 12
const HEADLESS_BENCH_TIMEOUT_MS = 3500

export interface GpuBottleneckSignals {
  vmRunning: boolean
  gpuMode?: string | null
  os?: string | null
  graphicProtocol?: string | null
  durationMs?: number

  // Stage 1: Guest 3D API & Driver Routing
  heliosHostHealthy?: boolean | null
  heliosShmPresent?: boolean | null
  heliosHostState?: number | null
  heliosGuestState?: number | null
  heliosShmHandshakeOk?: boolean | null
  heliosActiveClients?: number | null
  heliosAgentState?: string | null
  heliosShmDriver?: string | null
  heliosShmLoaded?: boolean | null
  heliosKmdDriver?: string | null
  wddmVersion?: string | null
  umd11Loaded?: boolean | null
  umd12Loaded?: boolean | null
  oglLoaded?: boolean | null
  tdr4101Count?: number | null
  minidumpCount?: number | null
  dxdiagD3dAccel?: string | null
  khronosRegOk?: boolean | null
  dxvkPresent?: boolean | null
  defaultGpuAccelOk?: boolean | null
  gpuAccelMode?: string | null
  gpuAccelSoftwareFallback?: boolean | null
  wddmAllowlistRestrictingDefaults?: boolean | null

  // Stage 2: Helios vGPU IPC, SHM & Sync Ring
  heliosActiveProbeMs?: number | null
  heliosActiveProbeOk?: boolean | null
  stickyDeviceLost?: boolean | null
  asyncErrorCount?: number | null
  pendingSyncSlots?: number | null
  stalledSyncSlots?: boolean | null
  q0CmdStuck?: boolean | null
  q0CmdPendingBytes?: number | null

  // Stage 3: Host Physical GPU Compute & VRAM
  hostGpuUtilizationPct?: number | null
  hostGpuTemperatureC?: number | null
  hostGpuVramUsedMb?: number | null
  hostGpuVramUsableMb?: number | null
  hostGpuVramBurstFreeMb?: number | null
  hostGpuActiveVms?: number | null
  heliosVramUsedMb?: number | null
  heliosVramHardLimitMb?: number | null
  heliosVramPressureLevel?: number | null

  // Stage 4: Present & Frame Capture (HPRS vs HFB0)
  guestCaptureFps?: number | null
  bridgeCaptureFps?: number | null
  hprsSocketExists?: boolean | null
  hprsActiveSurfaces?: number | null
  hprsZeroCopySurfaces?: number | null
  hprsFramesPresented?: number | null
  hprsFramesZeroCopy?: number | null
  hprsFramesFallbackStaging?: number | null
  hprsInFlightPresents?: number | null
  hprsDemoteDesktopEvents?: number | null
  wddmActive?: boolean | null
  kmdActivePrimarySurfaceId?: number | null
  kmdVsyncSeq?: number | null
  kmdFenceCompleted?: number | null

  // Stage 5: InfiniGPU Hardware Video Encoder
  avgEncodeUs?: number | null
  minEncodeUs?: number | null
  maxEncodeUs?: number | null
  nvencAvailable?: boolean | null
  vaapiAvailable?: boolean | null
  softwareFallback?: boolean | null
  encoderBackend?: string | null
  framesEncoded?: number | null
  streamBitrateMbps?: number | null

  // Stage 6: Network Transport & Client Decode/Playout
  pingRttMs?: number | null
  measuredStreamFps?: number | null
  clientDecoderBackend?: string | null
  clientHwdecActive?: boolean | null
  clientDecodeP95Ms?: number | null
  clientRttP95Ms?: number | null
  clientJitterMs?: number | null
  clientTrappedFrames?: number | null
  clientPFrameDrops?: number | null
  clientAudioUnderruns?: number | null
  clientFps?: number | null
}

export interface ProfileGpuBottlenecksOptions {
  clientSnapshot?: CachedClientSnapshot | null
  offlineGuestDiag?: CachedOfflineGuestDiag | null
  includeHeadlessBenchmark?: boolean
  sampleWindowMs?: number
  registerDynamicCanary?: (secret: string, label?: string) => void
}

function round1 (n: number): number {
  return Math.round(n * 10) / 10
}

function round2 (n: number): number {
  return Math.round(n * 100) / 100
}

function finiteNum (val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

function boolOrNull (val: unknown): boolean | null {
  return typeof val === 'boolean' ? val : null
}

function strOrNull (val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
}

function sleep (ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function statusSeverityRank (status: GpuBottleneckStageStatus): number {
  switch (status) {
    case 'critical_bottleneck':
      return 3
    case 'bottleneck':
      return 2
    case 'watch':
      return 1
    default:
      return 0
  }
}

function computeBudgetPct (latencyMs: number | null): number | null {
  if (latencyMs === null || !Number.isFinite(latencyMs) || latencyMs < 0) return null
  return round1((latencyMs / GPU_FRAME_BUDGET_MS) * 100)
}

function computeFpsCeiling (latencyMs: number | null): number | null {
  if (latencyMs === null || !Number.isFinite(latencyMs) || latencyMs <= 0) return null
  return Math.min(240, Math.max(1, Math.round(1000 / latencyMs)))
}

function isServiceRunning (state: string | null | undefined): boolean {
  if (!state) return false
  return /run|active|start/i.test(state)
}

function isHostStateReady (state: number | null | undefined): boolean {
  // HOST_STATE_READY = 1, HOST_STATE_ACTIVE = 2
  return state === 1 || state === 2
}

function isGuestStateAttached (state: number | null | undefined): boolean {
  // GUEST_STATE_NEGOTIATING = 1, GUEST_STATE_ACTIVE = 2
  return state === 1 || state === 2
}

/**
 * Pure deterministic GPU pipeline bottleneck analyzer across all 6 stages
 * evaluated against the 16.67 ms (60 FPS) frame budget.
 */
export function analyzeGpuBottlenecks (signals: GpuBottleneckSignals): GpuBottleneckReport {
  const vmRunning = Boolean(signals.vmRunning)
  const gpuMode = (signals.gpuMode ?? 'none').toLowerCase()
  const expectsSharedGpu = gpuMode === 'shared'
  const isWindows = /win/i.test(signals.os ?? '')

  // --------------------------------------------------------------------------
  // Stage 1: Guest 3D API & Driver Routing (`guest_api_routing`)
  // --------------------------------------------------------------------------
  const stage1: GpuBottleneckStage = (() => {
    const metrics: EvidenceMap = {
      gpu_mode: gpuMode,
      vm_running: vmRunning
    }
    if (!vmRunning) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Desktop is not running; guest 3D API routing analysis skipped.'
      }
    }
    if (!expectsSharedGpu) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: `Desktop is configured with gpuMode=${gpuMode} (Helios shared vGPU disabled).`
      }
    }

    const hostState = finiteNum(signals.heliosHostState)
    const guestState = finiteNum(signals.heliosGuestState)
    const shmPresent = boolOrNull(signals.heliosShmPresent)
    const explicitHandshake = boolOrNull(signals.heliosShmHandshakeOk)
    const inferredHandshake =
      explicitHandshake !== null
        ? explicitHandshake
        : hostState !== null && guestState !== null
          ? isHostStateReady(hostState) && isGuestStateAttached(guestState)
          : null

    const heliosHostHealthy = boolOrNull(signals.heliosHostHealthy)
    const activeClients = finiteNum(signals.heliosActiveClients)
    const hprsActiveSurfaces = finiteNum(signals.hprsActiveSurfaces)
    const hprsFramesPresented = finiteNum(signals.hprsFramesPresented)
    const khronosRegOk = boolOrNull(signals.khronosRegOk)
    const dxvkPresent = boolOrNull(signals.dxvkPresent)
    const shmDriver = strOrNull(signals.heliosShmDriver)
    const shmLoaded = boolOrNull(signals.heliosShmLoaded)
    const kmdDriver = strOrNull(signals.heliosKmdDriver)
    const wddmVersion = strOrNull(signals.wddmVersion)
    const umd11Loaded = boolOrNull(signals.umd11Loaded)
    const umd12Loaded = boolOrNull(signals.umd12Loaded)
    const oglLoaded = boolOrNull(signals.oglLoaded)
    const tdr4101Count = finiteNum(signals.tdr4101Count)
    const minidumpCount = finiteNum(signals.minidumpCount)
    const dxdiagD3dAccel = strOrNull(signals.dxdiagD3dAccel)
    const wddmActiveSignal = boolOrNull(signals.wddmActive)
    const agentState = strOrNull(signals.heliosAgentState)
    const guestCaptureFps = finiteNum(signals.guestCaptureFps)
    const defaultGpuAccelOk = boolOrNull(signals.defaultGpuAccelOk)
    const gpuAccelMode = strOrNull(signals.gpuAccelMode)
    const gpuAccelSoftwareFallback = boolOrNull(signals.gpuAccelSoftwareFallback)
    const wddmAllowlistRestrict = boolOrNull(signals.wddmAllowlistRestrictingDefaults)

    const kmdDriverLower = kmdDriver?.toLowerCase() ?? ''
    const shmDriverLower = shmDriver?.toLowerCase() ?? ''
    const dxdiagLower = dxdiagD3dAccel?.toLowerCase() ?? ''
    const unifiedWddmActive =
      kmdDriverLower === 'helios_kmd.sys' ||
      kmdDriverLower === 'helios_kmd' ||
      shmDriverLower === 'helios_kmd.sys' ||
      shmDriverLower === 'helios_kmd' ||
      wddmActiveSignal === true

    if (hostState !== null) metrics.host_state = hostState
    if (guestState !== null) metrics.guest_state = guestState
    if (inferredHandshake !== null) metrics.helios_shm_handshake_ok = inferredHandshake
    if (activeClients !== null) metrics.helios_active_clients = activeClients
    if (hprsActiveSurfaces !== null) metrics.hprs_active_surfaces = hprsActiveSurfaces
    if (hprsFramesPresented !== null) metrics.hprs_frames_presented = hprsFramesPresented
    if (khronosRegOk !== null) metrics.khronos_reg_ok = khronosRegOk
    if (dxvkPresent !== null) metrics.dxvk_present = dxvkPresent
    if (shmDriver !== null) metrics.helios_shm_driver = shmDriver
    if (shmLoaded !== null) metrics.helios_shm_loaded = shmLoaded
    if (kmdDriver !== null) metrics.helios_kmd_driver = kmdDriver
    if (wddmVersion !== null) metrics.wddm_version = wddmVersion
    if (umd11Loaded !== null) metrics.umd11_loaded = umd11Loaded
    if (umd12Loaded !== null) metrics.umd12_loaded = umd12Loaded
    if (oglLoaded !== null) metrics.ogl_loaded = oglLoaded
    if (tdr4101Count !== null) metrics.tdr_4101_count = tdr4101Count
    if (minidumpCount !== null) metrics.minidump_count = minidumpCount
    if (dxdiagD3dAccel !== null) metrics.dxdiag_d3d_accel = dxdiagD3dAccel
    if (unifiedWddmActive) metrics.unified_wddm_active = true
    if (agentState !== null) metrics.helios_agent_state = agentState
    if (guestCaptureFps !== null) metrics.guest_capture_fps = round1(guestCaptureFps)
    if (defaultGpuAccelOk !== null) metrics.default_gpu_accel_ok = defaultGpuAccelOk
    if (gpuAccelMode !== null) metrics.gpu_accel_mode = gpuAccelMode
    if (gpuAccelSoftwareFallback !== null) metrics.gpu_accel_software_fallback = gpuAccelSoftwareFallback
    if (wddmAllowlistRestrict !== null) metrics.wddm_allowlist_restricting_defaults = wddmAllowlistRestrict

    if (gpuAccelSoftwareFallback === true || gpuAccelMode === 'software') {
      metrics.software_rasterizer_fallback = true
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'critical_bottleneck',
        latencyMs: null,
        budgetPct: 100,
        estimatedFpsCeiling: null,
        metrics,
        finding: `Default zero-override GPU acceleration is inactive — guest is running on CPU software fallback (mode=${gpuAccelMode ?? 'software'}).`,
        recommendation: isWindows
          ? 'Switch to WDDM 2.x mode (gpuDriverMode=helios-wddm), run install-helios-guest.ps1 -WddmMode, and clear UmdAllowList so DWM and browsers run on Helios hardware.'
          : 'Re-run install-helios-guest.sh to configure default Mesa Zink (GALLIUM_DRIVER=zink, LIBGL_KOPPER_DRI2=1), Helios Vulkan ICD, and browser GPU policies.'
      }
    }

    const wddmBasicDisplayFallback =
      kmdDriverLower === 'basicdisplay.sys' ||
      kmdDriverLower === 'basicdisplay' ||
      dxdiagLower === 'warp' ||
      dxdiagLower === 'disabled'
    const wddmTdrOrCrash = (tdr4101Count ?? 0) > 0 || (minidumpCount ?? 0) > 0

    if (wddmBasicDisplayFallback || wddmTdrOrCrash) {
      const reasons: string[] = []
      if (wddmBasicDisplayFallback) reasons.push(`WDDM fallback to BasicDisplay/WARP (kmd=${kmdDriver ?? 'n/a'}, dxdiag=${dxdiagD3dAccel ?? 'n/a'})`)
      if ((tdr4101Count ?? 0) > 0) reasons.push(`Event 4101 TDR count=${tdr4101Count}`)
      if ((minidumpCount ?? 0) > 0) reasons.push(`kernel minidumps=${minidumpCount}`)
      metrics.software_rasterizer_fallback = wddmBasicDisplayFallback
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'critical_bottleneck',
        latencyMs: null,
        budgetPct: 100,
        estimatedFpsCeiling: null,
        metrics,
        finding: `WDDM 2.x KMD/UMD routing fault detected (${reasons.join('; ')}).`,
        recommendation:
          'Verify PCI 4859:0201 helios_kmd.sys PnP status, UMD registrations (helios_umd11/12/ogl), Windows Event 4101 TDR entries, and C:\\Windows\\Minidump.'
      }
    }

    const agentStopped =
      agentState !== null &&
      agentState !== 'not_reported' &&
      !isServiceRunning(agentState)

    const zeroHeliosTraffic =
      (hprsFramesPresented ?? 0) === 0 &&
      (activeClients ?? 0) === 0 &&
      (hprsActiveSurfaces ?? 0) === 0 &&
      !unifiedWddmActive

    const driverMissing =
      !unifiedWddmActive &&
      (khronosRegOk === false ||
        shmDriverLower === 'missing' ||
        shmLoaded === false)

    const dxvkMissingOnWin = isWindows && !unifiedWddmActive && dxvkPresent === false
    const handshakeExplicitlyFailed = explicitHandshake === false
    const activeFramesBypassingHelios =
      zeroHeliosTraffic &&
      (guestCaptureFps ?? 0) >= 12 &&
      (inferredHandshake === false || guestState === 0)

    const softwareRasterizerFallback =
      heliosHostHealthy !== false &&
      (handshakeExplicitlyFailed ||
        driverMissing ||
        (zeroHeliosTraffic && !unifiedWddmActive && dxvkPresent === false) ||
        activeFramesBypassingHelios)

    if (softwareRasterizerFallback) {
      const reasons: string[] = []
      if (handshakeExplicitlyFailed || inferredHandshake === false) {
        reasons.push(`SHM handshake inactive (host_state=${hostState ?? 'n/a'}, guest_state=${guestState ?? 'n/a'})`)
      }
      if (khronosRegOk === false) reasons.push('Khronos Vulkan ICD registry missing')
      if (dxvkPresent === false) reasons.push('DXVK runtime missing')
      if (shmDriver?.toLowerCase() === 'missing' || shmLoaded === false) reasons.push('helios_shm driver unloaded')
      if (activeFramesBypassingHelios) {
        reasons.push(`guest producing ${round1(guestCaptureFps ?? 0)} FPS via HFB0 with 0 Helios HPRS presents`)
      }
      metrics.software_rasterizer_fallback = true

      const isCritical =
        handshakeExplicitlyFailed ||
        driverMissing ||
        (zeroHeliosTraffic && dxvkPresent === false)

      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: isCritical ? 'critical_bottleneck' : 'bottleneck',
        latencyMs: null,
        budgetPct: isCritical ? 100 : 85,
        estimatedFpsCeiling: null,
        metrics,
        finding:
          `Guest CPU Software Rasterizer Fallback detected (${reasons.join('; ')}). ` +
          'Workloads such as browsers using D3D11/ANGLE (Windows WARP / Chromium SwiftShader) or Linux llvmpipe are bypassing the Helios vGPU.',
        recommendation: isWindows
          ? 'Verify helios_shm.sys, HeliosGuestAgent, Khronos Vulkan ICD registration, and DXVK DLLs inside the guest; for Chromium/Brave WebGL/WebGPU benchmarks, enable Vulkan/ANGLE-Vulkan or verify DXVK D3D11 routing instead of WARP/SwiftShader.'
          : 'Verify helios_shm.ko, helios-guest-agent, and the Helios Vulkan ICD manifest (/usr/share/vulkan/icd.d) inside the guest so 3D apps and browsers do not fall back to Mesa llvmpipe.'
      }
    }

    if (agentStopped || dxvkMissingOnWin) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'bottleneck',
        latencyMs: null,
        budgetPct: 75,
        estimatedFpsCeiling: null,
        metrics,
        finding: agentStopped
          ? `Helios guest agent is not running (${agentState}), preventing guest 3D processes from negotiating shared GPU access.`
          : 'DXVK runtime is not installed in the Windows guest; Direct3D 11 apps and browsers may fall back to CPU WARP.',
        recommendation: agentStopped
          ? 'Start HeliosGuestAgent inside the guest and verify its named pipe / broker socket.'
          : 'Stage DXVK DLLs (d3d11.dll / dxgi.dll) or verify the Helios Windows guest bundle installation.'
      }
    }

    if (!unifiedWddmActive && shmDriverLower === 'ivshmem.sys') {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'watch',
        latencyMs: null,
        budgetPct: 45,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Guest is using legacy Red Hat ivshmem.sys (uncacheable BAR2) instead of helios_shm.sys, which reduces SHM throughput.',
        recommendation: 'Install the custom Infinibay helios_shm.sys driver for write-back cached BAR2 and multi-process SHM access.'
      }
    }

    if (unifiedWddmActive && umd11Loaded === false && umd12Loaded === false && oglLoaded === false) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'watch',
        latencyMs: null,
        budgetPct: 40,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Unified WDDM 2.x KMD (helios_kmd.sys) is active, but native user-mode drivers (D3D11/D3D12/OpenGL) are not loaded (WARP desktop mode).',
        recommendation: 'Verify helios_umd11/12/ogl DLL staging and UmdAllowList registry entries to enable full hardware UMD acceleration.'
      }
    }

    if (unifiedWddmActive && (wddmAllowlistRestrict === true || defaultGpuAccelOk === false)) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'watch',
        latencyMs: null,
        budgetPct: 40,
        estimatedFpsCeiling: null,
        metrics,
        finding: wddmAllowlistRestrict === true
          ? 'WDDM 2.x KMD is active, but UmdAllowList is restricting default DWM/browser hardware acceleration.'
          : `WDDM 2.x KMD is active, but default zero-override GPU acceleration is incomplete (mode=${gpuAccelMode ?? 'helios-wddm2'}).`,
        recommendation: 'Clear HKLM\\SOFTWARE\\Infinibay\\Helios\\UmdAllowList and verify all 6 signed WDDM UMD DLLs + Vulkan ICD.'
      }
    }

    if (unifiedWddmActive) {
      const umds: string[] = []
      if (umd11Loaded) umds.push('D3D11')
      if (umd12Loaded) umds.push('D3D12')
      if (oglLoaded) umds.push('OpenGL')
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'healthy',
        latencyMs: null,
        budgetPct: 8,
        estimatedFpsCeiling: null,
        metrics,
        finding: `Unified WDDM ${wddmVersion ?? '2.x'} KMD (helios_kmd.sys) + native UMD routing active (${umds.length > 0 ? umds.join('/') : 'KMD+BAR4'}, host_state=${hostState ?? 'ok'}, surfaces=${hprsActiveSurfaces ?? 0}).`
      }
    }

    if (defaultGpuAccelOk === false && gpuAccelMode !== null && gpuAccelMode !== 'skipped' && gpuAccelMode !== 'unknown') {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: gpuAccelMode === 'unavailable' ? 'bottleneck' : 'watch',
        latencyMs: null,
        budgetPct: gpuAccelMode === 'unavailable' ? 75 : 40,
        estimatedFpsCeiling: null,
        metrics,
        finding: `Default zero-override GPU acceleration is incomplete (mode=${gpuAccelMode}).`,
        recommendation: isWindows
          ? 'Switch to WDDM 2.x mode (gpuDriverMode=helios-wddm) and run install-helios-guest.ps1 -WddmMode.'
          : 'Re-run install-helios-guest.sh to enable default Mesa Zink, EGL Kopper, and browser GPU policies.'
      }
    }

    if (inferredHandshake === true) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'healthy',
        latencyMs: null,
        budgetPct: 10,
        estimatedFpsCeiling: null,
        metrics,
        finding: `Guest 3D API routing active through Helios vGPU (host_state=${hostState ?? 'ok'}, guest_state=${guestState ?? 'ok'}, surfaces=${hprsActiveSurfaces ?? 0}).`
      }
    }

    if (shmPresent === true && isHostStateReady(hostState) && guestState === 0) {
      return {
        id: 'guest_api_routing',
        name: 'Guest 3D API & Driver Routing',
        component: 'guest_driver',
        status: 'idle',
        latencyMs: null,
        budgetPct: 0,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Helios SHM host side is ready, but no 3D/Vulkan guest client is currently attached (guest_state=0). Run a 3D app or browser GPU test to verify hardware routing.'
      }
    }

    return {
      id: 'guest_api_routing',
      name: 'Guest 3D API & Driver Routing',
      component: 'guest_driver',
      status: 'skip',
      latencyMs: null,
      budgetPct: null,
      estimatedFpsCeiling: null,
      metrics,
      finding: 'Insufficient Helios SHM or guest driver telemetry to evaluate 3D API routing.'
    }
  })()

  // --------------------------------------------------------------------------
  // Stage 2: Helios vGPU IPC, SHM & Sync Ring (`helios_ipc_shm`)
  // --------------------------------------------------------------------------
  const stage2: GpuBottleneckStage = (() => {
    const metrics: EvidenceMap = {}
    if (!vmRunning || !expectsSharedGpu) {
      return {
        id: 'helios_ipc_shm',
        name: 'Helios vGPU IPC, SHM & Sync Ring',
        component: 'helios',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics: { vm_running: vmRunning, gpu_mode: gpuMode },
        finding: !vmRunning
          ? 'Desktop is stopped; Helios SHM/IPC profiling skipped.'
          : `Helios vGPU not enabled (gpuMode=${gpuMode}).`
      }
    }

    const heliosHealthy = boolOrNull(signals.heliosHostHealthy)
    const shmPresent = boolOrNull(signals.heliosShmPresent)
    const hostState = finiteNum(signals.heliosHostState)
    const guestState = finiteNum(signals.heliosGuestState)
    const explicitHandshake = boolOrNull(signals.heliosShmHandshakeOk)
    const probeMs = finiteNum(signals.heliosActiveProbeMs)
    const probeOk = boolOrNull(signals.heliosActiveProbeOk)
    const stickyLost = boolOrNull(signals.stickyDeviceLost) === true
    const asyncErrors = finiteNum(signals.asyncErrorCount) ?? 0
    const pendingSync = finiteNum(signals.pendingSyncSlots) ?? 0
    const stalledSync = boolOrNull(signals.stalledSyncSlots) === true
    const q0Stuck = boolOrNull(signals.q0CmdStuck) === true
    const q0Pending = finiteNum(signals.q0CmdPendingBytes) ?? 0

    if (heliosHealthy !== null) metrics.helios_host_healthy = heliosHealthy
    if (shmPresent !== null) metrics.shm_present = shmPresent
    if (hostState !== null) metrics.host_state = hostState
    if (guestState !== null) metrics.guest_state = guestState
    if (probeMs !== null) metrics.active_probe_ms = round2(probeMs)
    if (probeOk !== null) metrics.active_probe_ok = probeOk
    metrics.sticky_device_lost = stickyLost
    metrics.async_error_count = asyncErrors
    metrics.pending_sync_slots = pendingSync
    if (stalledSync) metrics.stalled_sync_slots = true
    if (q0Stuck) metrics.q0_cmd_stuck = true
    if (q0Pending > 0) metrics.q0_cmd_pending_bytes = q0Pending

    const hasAnySignal =
      heliosHealthy !== null ||
      shmPresent !== null ||
      probeMs !== null ||
      stickyLost ||
      asyncErrors > 0 ||
      hostState !== null

    if (!hasAnySignal) {
      return {
        id: 'helios_ipc_shm',
        name: 'Helios vGPU IPC, SHM & Sync Ring',
        component: 'helios',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Helios SHM and active-probe telemetry unavailable.'
      }
    }

    const latencyMs = probeMs !== null ? round2(probeMs) : null
    const budgetPct = computeBudgetPct(latencyMs)
    const fpsCeiling = computeFpsCeiling(latencyMs)

    if (heliosHealthy === false || stickyLost || asyncErrors > 0 || stalledSync || q0Stuck || probeOk === false) {
      const reasons: string[] = []
      if (heliosHealthy === false) reasons.push('helios-host unreachable')
      if (stickyLost) reasons.push('sticky_device_lost=true')
      if (asyncErrors > 0) reasons.push(`async_error_count=${asyncErrors}`)
      if (stalledSync) reasons.push('WSI sync_slots stalled')
      if (q0Stuck) reasons.push('Q0 command ring stuck')
      if (probeOk === false) reasons.push('ephemeral Vulkan/CAS active-probe failed')

      return {
        id: 'helios_ipc_shm',
        name: 'Helios vGPU IPC, SHM & Sync Ring',
        component: 'helios',
        status: 'critical_bottleneck',
        latencyMs,
        budgetPct: budgetPct ?? 100,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Critical Helios vGPU IPC/SHM fault (${reasons.join('; ')}).`,
        recommendation: 'Inspect `docker logs infinibay-helios-host` and `/dev/shm/helios` state for VK_ERROR_DEVICE_LOST, async Vulkan errors, or stalled Q0/sync_slots.'
      }
    }

    const hostNotReady = hostState !== null && !isHostStateReady(hostState)
    if (
      (latencyMs !== null && latencyMs > 50) ||
      explicitHandshake === false ||
      shmPresent === false ||
      hostNotReady
    ) {
      const reasons: string[] = []
      if (latencyMs !== null && latencyMs > 50) reasons.push(`active-probe roundtrip ${latencyMs} ms (> 50 ms)`)
      if (explicitHandshake === false) reasons.push('SHM handshake incomplete')
      if (shmPresent === false) reasons.push('SHM backing file missing')
      if (hostNotReady) reasons.push(`host_state=${hostState}`)

      return {
        id: 'helios_ipc_shm',
        name: 'Helios vGPU IPC, SHM & Sync Ring',
        component: 'helios',
        status: 'bottleneck',
        latencyMs,
        budgetPct: budgetPct ?? 85,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Helios vGPU IPC/SHM bottleneck (${reasons.join('; ')}).`,
        recommendation: 'Verify `/dev/shm/helios` tmpfs mount, host Vulkan responsiveness, and guest Helios SHM handshake.'
      }
    }

    if ((latencyMs !== null && latencyMs > 15) || pendingSync > 8 || q0Pending > 0) {
      return {
        id: 'helios_ipc_shm',
        name: 'Helios vGPU IPC, SHM & Sync Ring',
        component: 'helios',
        status: 'watch',
        latencyMs,
        budgetPct: budgetPct ?? 50,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Elevated Helios IPC overhead (probe=${latencyMs ?? 'n/a'} ms, pending_sync_slots=${pendingSync}, q0_pending_bytes=${q0Pending}).`,
        recommendation: 'Monitor Helios worker contention and sync_slots completion latency under concurrent 3D load.'
      }
    }

    return {
      id: 'helios_ipc_shm',
      name: 'Helios vGPU IPC, SHM & Sync Ring',
      component: 'helios',
      status: 'healthy',
      latencyMs,
      budgetPct: budgetPct ?? 10,
      estimatedFpsCeiling: fpsCeiling,
      metrics,
      finding: latencyMs !== null
        ? `Helios SHM & Vulkan/CAS IPC responsive (${latencyMs} ms roundtrip, 0 async errors, ${pendingSync} pending sync slot(s)).`
        : `Helios SHM superblock & sync ring healthy (0 async errors, ${pendingSync} pending sync slot(s)).`
    }
  })()

  // --------------------------------------------------------------------------
  // Stage 3: Host Physical GPU Compute & VRAM (`host_gpu_exec`)
  // --------------------------------------------------------------------------
  const stage3: GpuBottleneckStage = (() => {
    const util = finiteNum(signals.hostGpuUtilizationPct)
    const temp = finiteNum(signals.hostGpuTemperatureC)
    const vramUsed = finiteNum(signals.hostGpuVramUsedMb) ?? finiteNum(signals.heliosVramUsedMb)
    const vramUsable = finiteNum(signals.hostGpuVramUsableMb) ?? finiteNum(signals.heliosVramHardLimitMb)
    const vramBurstFree = finiteNum(signals.hostGpuVramBurstFreeMb)
    const activeVms = finiteNum(signals.hostGpuActiveVms)
    const vramPressure = finiteNum(signals.heliosVramPressureLevel)

    const metrics: EvidenceMap = {}
    if (util !== null) metrics.utilization_pct = round1(util)
    if (temp !== null) metrics.temperature_c = round1(temp)
    if (vramUsed !== null) metrics.vram_used_mb = Math.round(vramUsed)
    if (vramUsable !== null) metrics.vram_usable_mb = Math.round(vramUsable)
    if (vramBurstFree !== null) metrics.vram_burst_free_mb = Math.round(vramBurstFree)
    if (activeVms !== null) metrics.active_vms = Math.round(activeVms)
    if (vramPressure !== null) metrics.vram_pressure_level = vramPressure

    const hasAnyGpuMetric =
      util !== null || temp !== null || vramUsed !== null || vramBurstFree !== null || vramPressure !== null

    if (!hasAnyGpuMetric) {
      return {
        id: 'host_gpu_exec',
        name: 'Host Physical GPU Compute & VRAM',
        component: 'host_gpu',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Host physical GPU telemetry unavailable from infinigpu-host / helios-host.'
      }
    }

    const vramPct = vramUsed !== null && vramUsable !== null && vramUsable > 0
      ? round1((vramUsed / vramUsable) * 100)
      : null
    if (vramPct !== null) metrics.vram_used_pct = vramPct

    const loadPct = util !== null
      ? round1(util)
      : vramPct !== null
        ? vramPct
        : null

    const isCritical =
      (util !== null && util >= 92) ||
      (temp !== null && temp >= 88) ||
      (vramBurstFree !== null && vramBurstFree < 256) ||
      (vramPressure !== null && vramPressure >= 2)

    const isBottleneck =
      !isCritical &&
      ((util !== null && util >= 80) ||
        (temp !== null && temp >= 80) ||
        (vramBurstFree !== null && vramBurstFree < 1024) ||
        vramPressure === 1)

    const isWatch =
      !isCritical &&
      !isBottleneck &&
      ((util !== null && util >= 65) ||
        (temp !== null && temp >= 74) ||
        (vramBurstFree !== null && vramBurstFree < 2048))

    if (isCritical || isBottleneck) {
      const reasons: string[] = []
      if (util !== null && util >= 80) reasons.push(`GPU utilization ${round1(util)}%`)
      if (temp !== null && temp >= 80) reasons.push(`GPU temperature ${round1(temp)} °C (thermal throttle risk)`)
      if (vramBurstFree !== null && vramBurstFree < 1024) reasons.push(`burst VRAM free ${Math.round(vramBurstFree)} MiB`)
      if (vramPressure !== null && vramPressure >= 1) reasons.push(`Helios VRAM pressure level ${vramPressure}`)

      return {
        id: 'host_gpu_exec',
        name: 'Host Physical GPU Compute & VRAM',
        component: 'host_gpu',
        status: isCritical ? 'critical_bottleneck' : 'bottleneck',
        latencyMs: null,
        budgetPct: loadPct !== null ? Math.max(loadPct, isCritical ? 95 : 80) : (isCritical ? 100 : 85),
        estimatedFpsCeiling: null,
        metrics,
        finding: `Host physical GPU saturated (${reasons.join('; ')}).`,
        recommendation: 'Reduce concurrent 3D workloads sharing this GPU, increase elastic VRAM headroom (`gpuVramMaxMb`), or inspect host GPU cooling/power limits.'
      }
    }

    if (isWatch) {
      return {
        id: 'host_gpu_exec',
        name: 'Host Physical GPU Compute & VRAM',
        component: 'host_gpu',
        status: 'watch',
        latencyMs: null,
        budgetPct: loadPct ?? 65,
        estimatedFpsCeiling: null,
        metrics,
        finding: `Host GPU approaching high load (util=${util ?? 'n/a'}%, temp=${temp ?? 'n/a'} °C, burst_free=${vramBurstFree ?? 'n/a'} MiB).`,
        recommendation: 'Watch host GPU utilization and VRAM burst headroom as additional desktops become active.'
      }
    }

    return {
      id: 'host_gpu_exec',
      name: 'Host Physical GPU Compute & VRAM',
      component: 'host_gpu',
      status: 'healthy',
      latencyMs: null,
      budgetPct: loadPct ?? 10,
      estimatedFpsCeiling: null,
      metrics,
      finding: `Host GPU headroom healthy (util=${util ?? 'n/a'}%, temp=${temp ?? 'n/a'} °C, VRAM=${vramUsed ?? 0}/${vramUsable ?? 0} MiB${vramBurstFree !== null ? `, burst_free=${Math.round(vramBurstFree)} MiB` : ''}).`
    }
  })()

  // --------------------------------------------------------------------------
  // Stage 4: Present & Frame Capture (HPRS vs HFB0) (`present_capture`)
  // --------------------------------------------------------------------------
  const stage4: GpuBottleneckStage = (() => {
    const metrics: EvidenceMap = {}
    if (!vmRunning) {
      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics: { vm_running: false },
        finding: 'Desktop is stopped; frame present and capture measurement skipped.'
      }
    }

    const guestCaptureFps = finiteNum(signals.guestCaptureFps)
    const bridgeCaptureFps = finiteNum(signals.bridgeCaptureFps)
    const hprsSock = boolOrNull(signals.hprsSocketExists)
    const activeSurfaces = finiteNum(signals.hprsActiveSurfaces)
    const zeroCopySurfaces = finiteNum(signals.hprsZeroCopySurfaces)
    const framesPresented = finiteNum(signals.hprsFramesPresented)
    const framesZeroCopy = finiteNum(signals.hprsFramesZeroCopy)
    const framesFallback = finiteNum(signals.hprsFramesFallbackStaging)
    const inFlight = finiteNum(signals.hprsInFlightPresents)
    const demoteEvents = finiteNum(signals.hprsDemoteDesktopEvents)
    const wddmActive = boolOrNull(signals.wddmActive) === true
    const kmdPrimarySurf = finiteNum(signals.kmdActivePrimarySurfaceId)
    const kmdVsyncSeq = finiteNum(signals.kmdVsyncSeq)
    const kmdFenceCompleted = finiteNum(signals.kmdFenceCompleted)

    if (guestCaptureFps !== null) metrics.guest_capture_fps = round1(guestCaptureFps)
    if (bridgeCaptureFps !== null) metrics.bridge_capture_fps = round1(bridgeCaptureFps)
    if (hprsSock !== null) metrics.hprs_socket_exists = hprsSock
    if (activeSurfaces !== null) metrics.hprs_active_surfaces = activeSurfaces
    if (zeroCopySurfaces !== null) metrics.hprs_zero_copy_surfaces = zeroCopySurfaces
    if (framesPresented !== null) metrics.frames_presented = framesPresented
    if (framesZeroCopy !== null) metrics.frames_zero_copy = framesZeroCopy
    if (framesFallback !== null) metrics.frames_fallback_staging = framesFallback
    if (inFlight !== null) metrics.in_flight_presents = inFlight
    if (demoteEvents !== null) metrics.demote_desktop_events = demoteEvents
    if (wddmActive) metrics.wddm_active = true
    if (kmdPrimarySurf !== null) metrics.kmd_active_primary_surface_id = kmdPrimarySurf
    if (kmdVsyncSeq !== null) metrics.kmd_vsync_seq = kmdVsyncSeq
    if (kmdFenceCompleted !== null) metrics.kmd_fence_completed = kmdFenceCompleted

    const hasAnyCaptureMetric =
      guestCaptureFps !== null ||
      bridgeCaptureFps !== null ||
      hprsSock !== null ||
      framesPresented !== null ||
      inFlight !== null ||
      wddmActive

    if (!hasAnyCaptureMetric) {
      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'No HFB0 or HPRS capture telemetry available.'
      }
    }

    const fallbackStagingDominant =
      (framesPresented ?? 0) > 0 &&
      (framesFallback ?? 0) > (framesZeroCopy ?? 0)
    const severeBacklog = (inFlight ?? 0) > 4
    const highInFlight = (inFlight ?? 0) > 2
    const captureFps = guestCaptureFps ?? bridgeCaptureFps ?? null

    if (severeBacklog) {
      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'critical_bottleneck',
        latencyMs: null,
        budgetPct: 100,
        estimatedFpsCeiling: captureFps !== null && captureFps > 0 ? Math.round(captureFps) : null,
        metrics,
        finding: `HPRS present queue severely backed up (in_flight_presents=${inFlight}, demote_events=${demoteEvents ?? 0}).`,
        recommendation: 'Inspect infinigpu-host HPRS frame consumer and NVENC/DMA-BUF import synchronization.'
      }
    }

    if (fallbackStagingDominant || highInFlight || (wddmActive && ((demoteEvents ?? 0) > 0 || hprsSock === false))) {
      const reasons: string[] = []
      if (fallbackStagingDominant) {
        reasons.push(`HPRS fell back to CPU staging (fallback=${framesFallback}, zero_copy=${framesZeroCopy})`)
      }
      if (highInFlight) reasons.push(`in_flight_presents=${inFlight} (> 2)`)
      if (wddmActive && (demoteEvents ?? 0) > 0) {
        reasons.push(`WDDM persistent HPRS desktop demoted to HFB0 (demote_events=${demoteEvents})`)
      }
      if (wddmActive && hprsSock === false) {
        reasons.push('HPRS socket /run/helios/present.sock unavailable for WDDM persistent desktop')
      }

      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'bottleneck',
        latencyMs: null,
        budgetPct: 80,
        estimatedFpsCeiling: captureFps !== null && captureFps > 0 ? Math.round(captureFps) : null,
        metrics,
        finding: `Present/capture path degraded (${reasons.join('; ')}).`,
        recommendation: 'Verify DMA-BUF / OPAQUE_FD zero-copy GPU parity between helios-host and infinigpu-host (`L1-GPU-01`, `/run/helios/present.sock`, and WDDM persistent desktop 0xFFFF_0001).'
      }
    }

    const persistentDesktopHealthy =
      wddmActive &&
      (kmdPrimarySurf === 0xffff0001 || (kmdPrimarySurf !== null && kmdPrimarySurf > 0)) &&
      hprsSock !== false &&
      (framesFallback ?? 0) === 0 &&
      (demoteEvents ?? 0) === 0

    if (persistentDesktopHealthy) {
      metrics.hprs_persistent_desktop_active = true
      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'healthy',
        latencyMs: null,
        budgetPct: 8,
        estimatedFpsCeiling: captureFps !== null && captureFps > 0 ? Math.round(captureFps) : GPU_TARGET_FPS,
        metrics,
        finding: `WDDM 2.x persistent HPRS desktop active (surface=0x${(kmdPrimarySurf ?? 0).toString(16)}, zero_copy=${framesZeroCopy ?? 0}, vsync=${kmdVsyncSeq ?? 0}, demote_events=0).`
      }
    }

    if (
      (expectsSharedGpu && hprsSock === false) ||
      (demoteEvents ?? 0) > 5 ||
      ((framesFallback ?? 0) > 0 && (framesZeroCopy ?? 0) > 0)
    ) {
      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'watch',
        latencyMs: null,
        budgetPct: 45,
        estimatedFpsCeiling: captureFps !== null && captureFps > 0 ? Math.round(captureFps) : null,
        metrics,
        finding: hprsSock === false
          ? 'HPRS socket /run/helios/present.sock unavailable; capture is using HFB0 framebuffer copy.'
          : `Partial staging/demote activity observed (zero_copy=${framesZeroCopy ?? 0}, fallback_staging=${framesFallback ?? 0}, demote_events=${demoteEvents ?? 0}).`,
        recommendation: 'Check HPRS socket mount and GPU render-node alignment for sustained DMA-BUF zero-copy presents.'
      }
    }

    const activeFrames = (captureFps ?? 0) > 0 || (framesPresented ?? 0) > 0
    if (!activeFrames) {
      return {
        id: 'present_capture',
        name: 'Present & Frame Capture (HPRS vs HFB0)',
        component: 'present_capture',
        status: 'idle',
        latencyMs: null,
        budgetPct: 0,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Desktop framebuffer was static during the sampling window (0 new frames captured; HPRS socket ready).'
      }
    }

    return {
      id: 'present_capture',
      name: 'Present & Frame Capture (HPRS vs HFB0)',
      component: 'present_capture',
      status: 'healthy',
      latencyMs: null,
      budgetPct: 12,
      estimatedFpsCeiling: captureFps !== null && captureFps > 0 ? Math.round(captureFps) : null,
      metrics,
      finding: `Frame capture & present path healthy (capture=${captureFps !== null ? `${round1(captureFps)} FPS` : 'active'}, HPRS zero_copy=${framesZeroCopy ?? 0}, fallback_staging=${framesFallback ?? 0}, in_flight=${inFlight ?? 0}).`
    }
  })()

  // --------------------------------------------------------------------------
  // Stage 5: InfiniGPU Hardware Video Encoder (`video_encode`)
  // --------------------------------------------------------------------------
  const stage5: GpuBottleneckStage = (() => {
    const metrics: EvidenceMap = {}
    if (!vmRunning) {
      return {
        id: 'video_encode',
        name: 'InfiniGPU Hardware Video Encoder',
        component: 'infinigpu_encoder',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics: { vm_running: false },
        finding: 'Desktop is stopped; video encoder profiling skipped.'
      }
    }

    const avgUs = finiteNum(signals.avgEncodeUs)
    const minUs = finiteNum(signals.minEncodeUs)
    const maxUs = finiteNum(signals.maxEncodeUs)
    const nvencAvail = boolOrNull(signals.nvencAvailable)
    const vaapiAvail = boolOrNull(signals.vaapiAvailable)
    const swFallback = boolOrNull(signals.softwareFallback)
    const backend = strOrNull(signals.encoderBackend)
    const framesEncoded = finiteNum(signals.framesEncoded)
    const bitrateMbps = finiteNum(signals.streamBitrateMbps)

    const avgEncodeMs = avgUs !== null && avgUs > 0 ? round2(avgUs / 1000) : null
    const minEncodeMs = minUs !== null && minUs > 0 ? round2(minUs / 1000) : null
    const maxEncodeMs = maxUs !== null && maxUs > 0 ? round2(maxUs / 1000) : null

    if (backend !== null) metrics.encoder_backend = backend
    if (nvencAvail !== null) metrics.nvenc_available = nvencAvail
    if (vaapiAvail !== null) metrics.vaapi_available = vaapiAvail
    if (swFallback !== null) metrics.software_fallback = swFallback
    if (avgEncodeMs !== null) metrics.avg_encode_ms = avgEncodeMs
    if (minEncodeMs !== null) metrics.min_encode_ms = minEncodeMs
    if (maxEncodeMs !== null) metrics.max_encode_ms = maxEncodeMs
    if (framesEncoded !== null) metrics.frames_encoded = framesEncoded
    if (bitrateMbps !== null) metrics.stream_bitrate_mbps = round2(bitrateMbps)

    const hasAnyEncMetric =
      avgEncodeMs !== null ||
      swFallback !== null ||
      nvencAvail !== null ||
      vaapiAvail !== null ||
      backend !== null

    if (!hasAnyEncMetric) {
      return {
        id: 'video_encode',
        name: 'InfiniGPU Hardware Video Encoder',
        component: 'infinigpu_encoder',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'Encoder statistics unavailable from infinigpu-host or headless benchmark.'
      }
    }

    const budgetPct = computeBudgetPct(avgEncodeMs)
    const fpsCeiling = computeFpsCeiling(avgEncodeMs)

    if (swFallback === true || (avgEncodeMs !== null && avgEncodeMs >= 14.0)) {
      const reasons: string[] = []
      if (swFallback === true) reasons.push(`software fallback active (backend=${backend ?? 'software'})`)
      if (avgEncodeMs !== null && avgEncodeMs >= 14.0) reasons.push(`avg encode ${avgEncodeMs} ms (>= 14.0 ms)`)

      return {
        id: 'video_encode',
        name: 'InfiniGPU Hardware Video Encoder',
        component: 'infinigpu_encoder',
        status: 'critical_bottleneck',
        latencyMs: avgEncodeMs,
        budgetPct: budgetPct ?? 100,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Critical video encoder bottleneck (${reasons.join('; ')}). Cannot sustain 60 FPS (${GPU_FRAME_BUDGET_MS} ms frame budget).`,
        recommendation: 'Verify staged NVENC libraries (`./infinigpu/scripts/stage-nvidia-egl.sh`), VA-API drivers (`mesa-va-drivers` / `intel-media-va-driver-non-free`), and concurrent NVENC session limits.'
      }
    }

    if (avgEncodeMs !== null && avgEncodeMs >= 8.0) {
      return {
        id: 'video_encode',
        name: 'InfiniGPU Hardware Video Encoder',
        component: 'infinigpu_encoder',
        status: 'bottleneck',
        latencyMs: avgEncodeMs,
        budgetPct,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Hardware encoder latency elevated at ${avgEncodeMs} ms (${budgetPct}% of 16.67 ms budget; backend=${backend ?? 'hw'}).`,
        recommendation: 'Check concurrent encoder sessions, resolution/bitrate target, and GPU clock/power throttling.'
      }
    }

    if (avgEncodeMs !== null && avgEncodeMs >= 5.0) {
      return {
        id: 'video_encode',
        name: 'InfiniGPU Hardware Video Encoder',
        component: 'infinigpu_encoder',
        status: 'watch',
        latencyMs: avgEncodeMs,
        budgetPct,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Encoder time is moderate at ${avgEncodeMs} ms (${budgetPct}% of 16.67 ms budget; backend=${backend ?? 'hw'}).`,
        recommendation: 'Monitor encode latency under high-motion 4K/high-bitrate workloads.'
      }
    }

    return {
      id: 'video_encode',
      name: 'InfiniGPU Hardware Video Encoder',
      component: 'infinigpu_encoder',
      status: 'healthy',
      latencyMs: avgEncodeMs,
      budgetPct: budgetPct ?? 10,
      estimatedFpsCeiling: fpsCeiling,
      metrics,
      finding: avgEncodeMs !== null
        ? `Hardware encoder fast (${backend ?? (nvencAvail ? 'nvenc' : vaapiAvail ? 'vaapi' : 'hw')}, avg=${avgEncodeMs} ms${bitrateMbps !== null ? `, bitrate=${round2(bitrateMbps)} Mbps` : ''}).`
        : `Hardware encoder ready (${backend ?? (nvencAvail ? 'nvenc' : vaapiAvail ? 'vaapi' : 'hw')}, 0 software fallback).`
    }
  })()

  // --------------------------------------------------------------------------
  // Stage 6: Network Transport & Client Decode/Playout (`transport_client`)
  // --------------------------------------------------------------------------
  const stage6: GpuBottleneckStage = (() => {
    const metrics: EvidenceMap = {}
    const pingRttMs = finiteNum(signals.pingRttMs)
    const measuredStreamFps = finiteNum(signals.measuredStreamFps)
    const bitrateMbps = finiteNum(signals.streamBitrateMbps)
    const decoderBackend = strOrNull(signals.clientDecoderBackend)
    const hwdecActive = boolOrNull(signals.clientHwdecActive)
    const decodeP95Ms = finiteNum(signals.clientDecodeP95Ms)
    const clientRttP95Ms = finiteNum(signals.clientRttP95Ms)
    const jitterMs = finiteNum(signals.clientJitterMs)
    const trappedFrames = finiteNum(signals.clientTrappedFrames)
    const pFrameDrops = finiteNum(signals.clientPFrameDrops)
    const audioUnderruns = finiteNum(signals.clientAudioUnderruns)
    const clientFps = finiteNum(signals.clientFps)

    const effectiveRttMs = clientRttP95Ms ?? pingRttMs

    if (effectiveRttMs !== null) metrics.rtt_ms = round2(effectiveRttMs)
    if (pingRttMs !== null) metrics.ping_rtt_ms = round2(pingRttMs)
    if (clientRttP95Ms !== null) metrics.client_rtt_p95_ms = round2(clientRttP95Ms)
    if (measuredStreamFps !== null) metrics.measured_stream_fps = round1(measuredStreamFps)
    if (bitrateMbps !== null) metrics.wire_bitrate_mbps = round2(bitrateMbps)
    if (decoderBackend !== null) metrics.decoder_backend = decoderBackend
    if (hwdecActive !== null) metrics.hwdec_active = hwdecActive
    if (decodeP95Ms !== null) metrics.decode_p95_ms = round2(decodeP95Ms)
    if (jitterMs !== null) metrics.jitter_ms = round2(jitterMs)
    if (trappedFrames !== null) metrics.trapped_frames = trappedFrames
    if (pFrameDrops !== null) metrics.p_frame_drops = pFrameDrops
    if (audioUnderruns !== null) metrics.audio_underruns = audioUnderruns
    if (clientFps !== null) metrics.client_fps = round1(clientFps)

    const hasAnyTransportMetric =
      effectiveRttMs !== null ||
      decodeP95Ms !== null ||
      measuredStreamFps !== null ||
      trappedFrames !== null ||
      pFrameDrops !== null

    if (!hasAnyTransportMetric) {
      return {
        id: 'transport_client',
        name: 'Network Transport & Client Decode/Playout',
        component: 'network_transport',
        status: 'skip',
        latencyMs: null,
        budgetPct: null,
        estimatedFpsCeiling: null,
        metrics,
        finding: 'No streaming probe or client telemetry snapshot available yet.'
      }
    }

    const decodeCritical =
      (trappedFrames ?? 0) > 5 ||
      (pFrameDrops ?? 0) > 10 ||
      (decodeP95Ms !== null && decodeP95Ms >= 16.0)
    const netCritical = effectiveRttMs !== null && effectiveRttMs >= 120

    const decodeBottleneck = decodeP95Ms !== null && decodeP95Ms >= 10.0
    const netBottleneck =
      (effectiveRttMs !== null && effectiveRttMs >= 50) ||
      (jitterMs !== null && jitterMs >= 15)

    const decodeWatch =
      (decodeP95Ms !== null && decodeP95Ms >= 6.0) ||
      (audioUnderruns ?? 0) > 5
    const netWatch =
      (effectiveRttMs !== null && effectiveRttMs >= 25) ||
      (jitterMs !== null && jitterMs >= 8)

    const isClientDecodePrimary =
      decodeCritical ||
      (!netCritical && decodeBottleneck) ||
      (!netCritical && !netBottleneck && decodeWatch && !netWatch)

    const component: 'client_decoder' | 'network_transport' = isClientDecodePrimary
      ? 'client_decoder'
      : 'network_transport'

    const primaryLatencyMs = isClientDecodePrimary
      ? (decodeP95Ms !== null ? round2(decodeP95Ms) : effectiveRttMs !== null ? round2(effectiveRttMs) : null)
      : (effectiveRttMs !== null ? round2(effectiveRttMs) : decodeP95Ms !== null ? round2(decodeP95Ms) : null)

    const budgetPct = isClientDecodePrimary
      ? computeBudgetPct(decodeP95Ms) ?? (decodeCritical ? 100 : 80)
      : effectiveRttMs !== null
        ? round1(Math.min(200, (effectiveRttMs / 50) * 100))
        : computeBudgetPct(decodeP95Ms)

    const fpsCeiling = decodeP95Ms !== null && decodeP95Ms > 0
      ? computeFpsCeiling(decodeP95Ms)
      : measuredStreamFps !== null && measuredStreamFps > 0
        ? Math.round(measuredStreamFps)
        : null

    if (decodeCritical || netCritical) {
      const reasons: string[] = []
      if ((trappedFrames ?? 0) > 5) reasons.push(`trapped_frames=${trappedFrames}`)
      if ((pFrameDrops ?? 0) > 10) reasons.push(`p_frame_drops=${pFrameDrops}`)
      if (decodeP95Ms !== null && decodeP95Ms >= 16.0) reasons.push(`client decode p95=${round2(decodeP95Ms)} ms`)
      if (effectiveRttMs !== null && effectiveRttMs >= 120) reasons.push(`RTT=${round2(effectiveRttMs)} ms`)

      return {
        id: 'transport_client',
        name: 'Network Transport & Client Decode/Playout',
        component,
        status: 'critical_bottleneck',
        latencyMs: primaryLatencyMs,
        budgetPct: budgetPct ?? 100,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: isClientDecodePrimary
          ? `Critical client video decoder lag or frame drops (${reasons.join('; ')}).`
          : `Critical network transport latency (${reasons.join('; ')}).`,
        recommendation: isClientDecodePrimary
          ? 'Verify client hardware video decoding (CUVID / VA-API / VideoToolbox / DXVA2) or switch to low-latency OpenH264 0-delay decoding and inspect frame pacer state.'
          : 'Check network link congestion, Wi-Fi jitter, VPN/WireGuard routing, and ABR target bitrate.'
      }
    }

    if (decodeBottleneck || netBottleneck) {
      const reasons: string[] = []
      if (decodeBottleneck && decodeP95Ms !== null) reasons.push(`client decode p95=${round2(decodeP95Ms)} ms`)
      if (effectiveRttMs !== null && effectiveRttMs >= 50) reasons.push(`RTT=${round2(effectiveRttMs)} ms`)
      if (jitterMs !== null && jitterMs >= 15) reasons.push(`jitter=${round2(jitterMs)} ms`)

      return {
        id: 'transport_client',
        name: 'Network Transport & Client Decode/Playout',
        component,
        status: 'bottleneck',
        latencyMs: primaryLatencyMs,
        budgetPct: budgetPct ?? 80,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Transport/client playout bottleneck (${reasons.join('; ')}).`,
        recommendation: isClientDecodePrimary
          ? 'Check client decoder backend load and reduce stream resolution/FPS if software decoding is saturated.'
          : 'Check network latency and jitter between viewer client and infinigpu-host.'
      }
    }

    if (decodeWatch || netWatch) {
      return {
        id: 'transport_client',
        name: 'Network Transport & Client Decode/Playout',
        component,
        status: 'watch',
        latencyMs: primaryLatencyMs,
        budgetPct: budgetPct ?? 50,
        estimatedFpsCeiling: fpsCeiling,
        metrics,
        finding: `Moderate transport/client latency (RTT=${effectiveRttMs ?? 'n/a'} ms, decode_p95=${decodeP95Ms ?? 'n/a'} ms, jitter=${jitterMs ?? 'n/a'} ms).`,
        recommendation: 'Monitor network RTT/jitter and client decode p95 under peak streaming load.'
      }
    }

    return {
      id: 'transport_client',
      name: 'Network Transport & Client Decode/Playout',
      component,
      status: 'healthy',
      latencyMs: primaryLatencyMs,
      budgetPct: decodeP95Ms !== null ? computeBudgetPct(decodeP95Ms) : (effectiveRttMs !== null ? round1(Math.min(100, (effectiveRttMs / 50) * 100)) : 5),
      estimatedFpsCeiling: fpsCeiling,
      metrics,
      finding: `Transport & client playout healthy (RTT=${effectiveRttMs !== null ? `${round2(effectiveRttMs)} ms` : 'n/a'}${decodeP95Ms !== null ? `, decode_p95=${round2(decodeP95Ms)} ms` : ''}${measuredStreamFps !== null ? `, stream=${round1(measuredStreamFps)} FPS` : ''}).`
    }
  })()

  const stages: GpuBottleneckStage[] = [stage1, stage2, stage3, stage4, stage5, stage6]

  // Determine overallRating & primaryBottleneck
  let maxRank = 0
  for (const s of stages) {
    const r = statusSeverityRank(s.status)
    if (r > maxRank) maxRank = r
  }

  const overallRating: GpuBottleneckOverallRating =
    maxRank >= 3
      ? 'critical'
      : maxRank === 2
        ? 'bottlenecked'
        : maxRank === 1
          ? 'watch'
          : 'optimal'

  let primaryBottleneck: GpuPrimaryBottleneck | null = null
  if (maxRank > 0) {
    // Among stages with the highest severity rank, prefer higher budgetPct, then higher latencyMs,
    // preserving upstream pipeline order on ties (e.g. guest_api_routing before downstream effects).
    const candidates = stages.filter(s => statusSeverityRank(s.status) === maxRank)
    candidates.sort((a, b) => {
      const bpDiff = (b.budgetPct ?? 0) - (a.budgetPct ?? 0)
      if (Math.abs(bpDiff) > 5) return bpDiff
      const latDiff = (b.latencyMs ?? 0) - (a.latencyMs ?? 0)
      if (Math.abs(latDiff) > 1) return latDiff
      return stages.indexOf(a) - stages.indexOf(b)
    })
    const top = candidates[0]
    if (top && (top.status === 'critical_bottleneck' || top.status === 'bottleneck' || top.status === 'watch')) {
      primaryBottleneck = {
        stageId: top.id,
        stageName: top.name,
        component: top.component,
        status: top.status,
        latencyMs: top.latencyMs,
        budgetPct: top.budgetPct,
        summary: top.finding,
        recommendedAction:
          top.recommendation ||
          'Inspect the highlighted pipeline stage metrics and re-run the GPU benchmark after applying remediations.'
      }
    }
  }

  const avgEncodeMs =
    finiteNum(signals.avgEncodeUs) !== null && (signals.avgEncodeUs as number) > 0
      ? round2((signals.avgEncodeUs as number) / 1000)
      : null

  const effectiveRtt = finiteNum(signals.clientRttP95Ms) ?? finiteNum(signals.pingRttMs)
  const measuredCaptureFps = finiteNum(signals.guestCaptureFps) ?? finiteNum(signals.bridgeCaptureFps)
  const measuredStreamFps = finiteNum(signals.measuredStreamFps) ?? finiteNum(signals.clientFps)
  const measuredBitrateMbps = finiteNum(signals.streamBitrateMbps)

  return {
    schemaVersion: 'infinibay.gpu-bottleneck.v1',
    generatedAtIso: new Date().toISOString(),
    durationMs: Math.max(0, Math.round(signals.durationMs ?? 0)),
    budgetMs: GPU_FRAME_BUDGET_MS,
    targetFps: GPU_TARGET_FPS,
    overallRating,
    primaryBottleneck,
    measuredCaptureFps: measuredCaptureFps !== null ? round1(measuredCaptureFps) : null,
    measuredStreamFps: measuredStreamFps !== null ? round1(measuredStreamFps) : null,
    measuredBitrateMbps: measuredBitrateMbps !== null ? round2(measuredBitrateMbps) : null,
    measuredEncodeMs: avgEncodeMs,
    measuredRttMs: effectiveRtt !== null ? round2(effectiveRtt) : null,
    stages
  }
}

/**
 * Synthesizes a GpuBottleneckReport directly from already-collected L1..L5 diagnostic checks
 * + sharedState + cached clientSnapshot/offlineGuestDiag (zero extra latency!).
 */
export function synthesizeGpuBottleneckFromChecks (
  vm: DiagnosticVmContext,
  checks: DiagnosticCheckResult[],
  options: DiagnosticRunOptions = {}
): GpuBottleneckReport {
  const byId = new Map(checks.map(c => [c.id, c]))
  const l3Host = byId.get('L3-HOST-01')
  const l3E2e = byId.get('L3-E2E-01')
  const l3Shm = byId.get('L3-SHM-01')
  const l3Sync = byId.get('L3-SYNC-01')
  const l3Vram = byId.get('L3-VRAM-01')
  const l3Wddm = byId.get('L3-WDDM-01')
  const l4Enc = byId.get('L4-ENC-01')
  const l4Enc2 = byId.get('L4-ENC-02')
  const l4Hprs = byId.get('L4-HPRS-01')
  const l4Probe = byId.get('L4-PROBE-01')
  const l4Cli = byId.get('L4-CLI-01')
  const l5Agt = byId.get('L5-AGT-01')
  const l5Off = byId.get('L5-OFFLINE-01')
  const l5Gpu = byId.get('L5-GPU-01')

  const isRunning = vm.status.toLowerCase() === 'running'
  const sharedGpuTelem = options.sharedState?.hostGpuTelemetry
  const sharedHprs = options.sharedState?.hprsTelemetry
  const sharedEnc = options.sharedState?.encoderTelemetry
  const clientSnap = options.clientSnapshot?.snapshot
  const offChecks = options.offlineGuestDiag?.checks

  const hostState = finiteNum(l3Shm?.evidence.host_state)
  const guestState = finiteNum(l3Shm?.evidence.guest_state)
  // Note: L3-SHM-01 sets handshake_ok=true even when guest_state=0 (idle desktop);
  // for bottleneck routing we only treat handshake as explicitly failed if L3-SHM-01 says handshake_ok===false.
  const shmHandshakeRaw = boolOrNull(l3Shm?.evidence.handshake_ok)
  const shmHandshakeOk =
    shmHandshakeRaw === false
      ? false
      : hostState !== null && guestState !== null
        ? isHostStateReady(hostState)
          ? (isGuestStateAttached(guestState) ? true : undefined)
          : false
        : shmHandshakeRaw

  const avgEncodeUs =
    finiteNum(l4Probe?.evidence.avg_encode_us) ??
    finiteNum(sharedEnc?.avgEncodeUs) ??
    finiteNum(l4Enc?.evidence.avg_encode_us) ??
    finiteNum(l4Enc2?.evidence.encode_us) ??
    finiteNum(l3Shm?.evidence.last_encode_us)

  const signals: GpuBottleneckSignals = {
    vmRunning: isRunning,
    gpuMode: vm.configuration?.gpuMode ?? 'none',
    os: vm.os,
    graphicProtocol: vm.configuration?.graphicProtocol ?? 'vnc',

    // Stage 1
    heliosHostHealthy: boolOrNull(l3Host?.evidence.helios_reachable),
    heliosShmPresent: l3Shm
      ? (l3Shm.evidence.magic_ok === true ? true : boolOrNull(l3Shm.evidence.shm_present))
      : null,
    heliosHostState: hostState,
    heliosGuestState: guestState,
    heliosShmHandshakeOk: shmHandshakeOk,
    heliosActiveClients: guestState !== null ? (isGuestStateAttached(guestState) ? 1 : 0) : null,
    heliosAgentState:
      strOrNull(l5Agt?.evidence.helios_agent_state) ??
      strOrNull(l5Off?.evidence.helios_agent_state) ??
      strOrNull(offChecks?.helios_agent_state),
    heliosShmDriver:
      strOrNull(l5Off?.evidence.helios_shm_driver) ??
      strOrNull(offChecks?.helios_shm_driver),
    heliosShmLoaded:
      boolOrNull(l5Off?.evidence.helios_shm_loaded) ??
      boolOrNull(offChecks?.helios_shm_loaded),
    heliosKmdDriver:
      strOrNull(l5Off?.evidence.helios_kmd_driver) ??
      strOrNull(offChecks?.helios_kmd_driver),
    wddmVersion:
      strOrNull(l5Off?.evidence.wddm_version) ??
      strOrNull(offChecks?.wddm_version),
    umd11Loaded:
      boolOrNull(l5Off?.evidence.umd11_loaded) ??
      boolOrNull(offChecks?.umd11_loaded),
    umd12Loaded:
      boolOrNull(l5Off?.evidence.umd12_loaded) ??
      boolOrNull(offChecks?.umd12_loaded),
    oglLoaded:
      boolOrNull(l5Off?.evidence.ogl_loaded) ??
      boolOrNull(offChecks?.ogl_loaded),
    tdr4101Count:
      finiteNum(l5Off?.evidence.tdr_4101_count) ??
      finiteNum(offChecks?.tdr_4101_count),
    minidumpCount:
      finiteNum(l5Off?.evidence.minidump_count) ??
      finiteNum(offChecks?.minidump_count),
    dxdiagD3dAccel:
      strOrNull(l5Off?.evidence.dxdiag_d3d_accel) ??
      strOrNull(offChecks?.dxdiag_d3d_accel),
    khronosRegOk:
      boolOrNull(l5Off?.evidence.khronos_reg_ok) ??
      boolOrNull(offChecks?.khronos_reg_ok),
    dxvkPresent:
      boolOrNull(l5Off?.evidence.dxvk_present) ??
      boolOrNull(offChecks?.dxvk_present),
    defaultGpuAccelOk:
      boolOrNull(l5Gpu?.evidence.default_gpu_accel_ok) ??
      boolOrNull(offChecks?.default_gpu_accel_ok),
    gpuAccelMode:
      strOrNull(l5Gpu?.evidence.gpu_accel_mode) ??
      strOrNull(offChecks?.gpu_accel_mode),
    gpuAccelSoftwareFallback:
      boolOrNull(l5Gpu?.evidence.gpu_accel_software_fallback) ??
      boolOrNull(offChecks?.gpu_accel_software_fallback),
    wddmAllowlistRestrictingDefaults:
      boolOrNull(l5Gpu?.evidence.wddm_allowlist_restricting_defaults) ??
      boolOrNull(offChecks?.wddm_allowlist_restricting_defaults),

    // Stage 2
    heliosActiveProbeMs: finiteNum(l3E2e?.evidence.probe_duration_ms),
    heliosActiveProbeOk: boolOrNull(l3E2e?.evidence.probe_ok),
    stickyDeviceLost: boolOrNull(l3Shm?.evidence.sticky_device_lost),
    asyncErrorCount: finiteNum(l3Shm?.evidence.async_error_count),
    pendingSyncSlots: finiteNum(l3Sync?.evidence.stalled_odd_slot_count) ?? finiteNum(l3Sync?.evidence.odd_sync_slot_count),
    stalledSyncSlots: boolOrNull(l3Sync?.evidence.stalled_sync_slots),
    q0CmdStuck: boolOrNull(l3Shm?.evidence.q0_cmd_stuck),
    q0CmdPendingBytes: finiteNum(l3Shm?.evidence.q0_cmd_pending_bytes),

    // Stage 3
    hostGpuUtilizationPct: sharedGpuTelem?.utilizationPct ?? null,
    hostGpuTemperatureC: sharedGpuTelem?.temperatureC ?? null,
    hostGpuVramUsedMb: sharedGpuTelem?.vramUsedMb ?? null,
    hostGpuVramUsableMb: sharedGpuTelem?.vramUsableMb ?? null,
    hostGpuVramBurstFreeMb: sharedGpuTelem?.vramBurstFreeMb ?? null,
    hostGpuActiveVms: sharedGpuTelem?.activeVms ?? null,
    heliosVramUsedMb: finiteNum(l3Vram?.evidence.vram_used_mb),
    heliosVramHardLimitMb: finiteNum(l3Vram?.evidence.vram_hard_limit_mb),
    heliosVramPressureLevel: finiteNum(l3Vram?.evidence.vram_pressure_level),

    // Stage 4
    hprsSocketExists: boolOrNull(l4Hprs?.evidence.hprs_socket_exists),
    hprsActiveSurfaces: sharedHprs?.activeSurfaces ?? finiteNum(l4Hprs?.evidence.active_surfaces),
    hprsZeroCopySurfaces: sharedHprs?.zeroCopySurfaces ?? finiteNum(l4Hprs?.evidence.zero_copy_surfaces),
    hprsFramesPresented: sharedHprs?.framesPresented ?? finiteNum(l4Hprs?.evidence.frames_presented),
    hprsFramesZeroCopy: sharedHprs?.framesZeroCopy ?? finiteNum(l4Hprs?.evidence.frames_zero_copy),
    hprsFramesFallbackStaging: sharedHprs?.framesFallbackStaging ?? finiteNum(l4Hprs?.evidence.frames_fallback_staging),
    hprsInFlightPresents: sharedHprs?.inFlightPresents ?? finiteNum(l4Hprs?.evidence.in_flight_presents),
    hprsDemoteDesktopEvents: sharedHprs?.demoteDesktopEvents ?? finiteNum(l4Hprs?.evidence.demote_desktop_events),
    wddmActive: boolOrNull(l3Wddm?.evidence.wddm_active),
    kmdActivePrimarySurfaceId: finiteNum(l3Wddm?.evidence.kmd_active_primary_surface_id),
    kmdVsyncSeq: finiteNum(l3Wddm?.evidence.kmd_vsync_seq),
    kmdFenceCompleted: finiteNum(l3Wddm?.evidence.kmd_fence_completed),

    // Stage 5
    avgEncodeUs,
    minEncodeUs: sharedEnc?.minEncodeUs ?? null,
    maxEncodeUs: sharedEnc?.maxEncodeUs ?? null,
    nvencAvailable: sharedEnc?.nvencAvailable ?? boolOrNull(l4Enc?.evidence.nvenc_available),
    vaapiAvailable: sharedEnc?.vaapiAvailable ?? boolOrNull(l4Enc?.evidence.vaapi_available),
    softwareFallback: sharedEnc?.softwareFallback ?? boolOrNull(l4Enc?.evidence.software_fallback),
    encoderBackend: sharedEnc?.backend ?? strOrNull(l4Enc?.evidence.encoder_backend),
    framesEncoded: sharedEnc?.framesEncoded ?? finiteNum(l4Enc?.evidence.frames_encoded),
    streamBitrateMbps: sharedEnc?.streamBitrateMbps ?? null,

    // Stage 6
    pingRttMs: finiteNum(l4Probe?.evidence.ping_rtt_ms),
    measuredStreamFps: finiteNum(l4Probe?.evidence.measured_fps),
    clientDecoderBackend: clientSnap?.decoder_backend ?? strOrNull(l4Cli?.evidence.decoder_backend),
    clientHwdecActive: clientSnap?.hwdec_active ?? boolOrNull(l4Cli?.evidence.hwdec_active),
    clientDecodeP95Ms: clientSnap?.decode_p95_ms ?? finiteNum(l4Cli?.evidence.decode_p95_ms),
    clientRttP95Ms: clientSnap?.rtt_p95_ms ?? finiteNum(l4Cli?.evidence.rtt_p95_ms),
    clientJitterMs: clientSnap?.jitter_ms ?? finiteNum(l4Cli?.evidence.jitter_ms),
    clientTrappedFrames: clientSnap?.trapped_frames ?? finiteNum(l4Cli?.evidence.trapped_frames),
    clientPFrameDrops: clientSnap?.p_frame_drops ?? finiteNum(l4Cli?.evidence.p_frame_drops),
    clientAudioUnderruns: clientSnap?.audio_underruns ?? finiteNum(l4Cli?.evidence.audio_underruns),
    clientFps: clientSnap?.fps ?? finiteNum(l4Cli?.evidence.fps)
  }

  return analyzeGpuBottlenecks(signals)
}

/**
 * Converts a GpuBottleneckReport into canonical diagnostic check `L4-BNK-01`.
 */
export function buildGpuBottleneckCheck (report: GpuBottleneckReport): DiagnosticCheckResult {
  const allSkippedOrIdle = report.stages.every(s => s.status === 'skip' || s.status === 'idle')
  const hasCritical = report.overallRating === 'critical'
  const hasBottleneck = report.overallRating === 'bottlenecked'
  const bottleneckDetected = hasCritical || hasBottleneck

  const status = allSkippedOrIdle && !bottleneckDetected
    ? 'skip'
    : hasCritical
      ? 'fail'
      : hasBottleneck
        ? 'warn'
        : 'pass'

  const severity = hasCritical ? 'critical' : hasBottleneck ? 'warning' : 'info'
  const pb = report.primaryBottleneck

  const evidence: EvidenceMap = {
    overall_rating: report.overallRating,
    bottleneck_detected: bottleneckDetected,
    budget_ms: report.budgetMs,
    primary_bottleneck_stage: pb?.stageId ?? 'none',
    primary_bottleneck_component: pb?.component ?? 'none',
    stages_critical: report.stages.filter(s => s.status === 'critical_bottleneck').length,
    stages_bottleneck: report.stages.filter(s => s.status === 'bottleneck').length,
    stages_watch: report.stages.filter(s => s.status === 'watch').length
  }
  if (report.measuredCaptureFps !== null) evidence.measured_capture_fps = report.measuredCaptureFps
  if (report.measuredStreamFps !== null) evidence.measured_stream_fps = report.measuredStreamFps
  if (report.measuredBitrateMbps !== null) evidence.measured_bitrate_mbps = report.measuredBitrateMbps
  if (report.measuredEncodeMs !== null) evidence.measured_encode_ms = report.measuredEncodeMs
  if (report.measuredRttMs !== null) evidence.measured_rtt_ms = report.measuredRttMs
  if (pb?.latencyMs !== null && pb?.latencyMs !== undefined) evidence.primary_latency_ms = pb.latencyMs
  if (pb?.budgetPct !== null && pb?.budgetPct !== undefined) evidence.primary_budget_pct = pb.budgetPct

  const summary = status === 'skip'
    ? 'GPU pipeline bottleneck analysis skipped (desktop stopped or no live GPU telemetry collected).'
    : bottleneckDetected && pb
      ? `GPU pipeline bottleneck detected in ${pb.stageName} (${pb.component}): ${pb.summary}`
      : report.overallRating === 'watch' && pb
        ? `GPU pipeline within 60 FPS budget with watch item in ${pb.stageName}: ${pb.summary}`
        : `End-to-end GPU pipeline optimal within ${report.budgetMs} ms (60 FPS) frame budget.`

  return {
    id: 'L4-BNK-01',
    layer: 'L4',
    title: 'End-to-End GPU Pipeline Bottleneck Analysis',
    status,
    severity,
    summary,
    evidence,
    recommendation: bottleneckDetected && pb ? pb.recommendedAction : undefined,
    durationMs: report.durationMs
  }
}

// ----------------------------------------------------------------------------
// Live Standalone GPU Bottleneck Profiler (~1–3s) for POST /gpu-benchmark
// ----------------------------------------------------------------------------

interface LiveInfiniGpuTelemetry {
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
  attached_bridges?: Array<{
    vm_id?: string
    connected?: boolean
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

async function fetchJsonSafe (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  method: 'GET' | 'POST' = 'GET',
  body?: Record<string, unknown>
): Promise<{ ok: boolean; status: number; data?: unknown; elapsedMs: number }> {
  const t0 = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const reqHeaders: Record<string, string> = { ...headers }
  if (body) reqHeaders['Content-Type'] = 'application/json'
  try {
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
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
    return { ok: res.ok, status: res.status, data, elapsedMs: Date.now() - t0 }
  } catch {
    return { ok: false, status: 0, elapsedMs: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}

function readFirstBytesSafe (filePath: string, length: number): Buffer | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(length)
    const n = fs.readSync(fd, buf, 0, length, 0)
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

function resolveHfb0Path (vm: DiagnosticVmContext): string | null {
  const fbDir = (process.env.INFINIBAY_HYPERION_FB_DIR || '/dev/shm/hyperion').replace(/\/+$/, '')
  const candidates = [
    path.join(fbDir, `${vm.vmId}.fb`),
    path.join(fbDir, `${vm.vmId}.hfb0`),
    path.join(fbDir, `${vm.internalName}.fb`),
    path.join(fbDir, `${vm.internalName}.hfb0`)
  ]
  return candidates.find(p => fs.existsSync(p)) ?? null
}

function resolveHeliosShmPath (vm: DiagnosticVmContext): string | null {
  const shmDir = (process.env.HELIOS_SHM_DIR || '/dev/shm/helios').replace(/\/+$/, '')
  const candidates = [
    path.join(shmDir, `${vm.vmId}.shm`),
    path.join(shmDir, `${vm.internalName}.shm`)
  ]
  return candidates.find(p => fs.existsSync(p)) ?? null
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

function readHeliosShmSnapshot (shmPath: string | null): ParsedHeliosShmSnapshot | null {
  if (!shmPath) return null
  const buf = readFirstBytesSafe(shmPath, 16384)
  if (!buf) return null
  const parsed = parseHeliosShmHeader(buf)
  return parsed.magicOk ? parsed : null
}

function readHfb0FrameSeq (hfb0Path: string | null): number | null {
  if (!hfb0Path) return null
  const buf = readFirstBytesSafe(hfb0Path, 0x60)
  if (!buf) return null
  const parsed = parseHfb0Header(buf)
  return parsed.magicOk ? parsed.frameSeq : null
}

async function runHeadlessBenchmarkProbe (
  vm: DiagnosticVmContext,
  options: ProfileGpuBottlenecksOptions
): Promise<Record<string, unknown> | null> {
  const diagBin = findHeadlessDiagBinary()
  if (!diagBin) return null

  const tcpPort = Number.parseInt(process.env.INFINIGPU_TCP_PORT || '9443', 10) || 9443
  const session = getInfiniGpuSessionManager().createSession({
    machineId: vm.vmId,
    userId: null,
    renderNode: vm.configuration?.gpuRenderNode ?? null,
    ttlMs: 15_000
  })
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
        '--frames', String(HEADLESS_BENCH_FRAMES),
        '--timeout-ms', String(HEADLESS_BENCH_TIMEOUT_MS)
      ],
      { timeout: HEADLESS_BENCH_TIMEOUT_MS + 2000, maxBuffer: 256 * 1024 }
    )
    const parsed = JSON.parse(stdout.trim()) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch (err) {
    const execErr = err as { stdout?: string }
    if (typeof execErr.stdout === 'string' && execErr.stdout.trim()) {
      try {
        const parsed = JSON.parse(execErr.stdout.trim()) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // ignore
      }
    }
    return null
  } finally {
    getInfiniGpuSessionManager().revokeSession(session.ticket)
  }
}

async function quickHyperBusHeliosAgentProbe (vm: DiagnosticVmContext): Promise<string | null> {
  const watcher = getVirtioSocketWatcherServiceOrNull()
  if (!watcher || !watcher.isVmConnected(vm.vmId)) return null
  try {
    const resp = await watcher.sendSafeCommand(vm.vmId, { action: 'ServiceList' }, 1500)
    const rawServices = Array.isArray(resp.data) ? (resp.data as Array<Record<string, unknown>>) : []
    for (const svc of rawServices) {
      const rawName = String(svc?.name ?? svc?.Name ?? svc?.unit ?? '').trim().toLowerCase()
      const nameLower = rawName.endsWith('.service') ? rawName.slice(0, -'.service'.length) : rawName
      if (nameLower === 'heliosguestagent' || nameLower === 'helios-guest-agent') {
        const rawStatus = svc?.status ?? svc?.Status ?? svc?.sub ?? svc?.active ?? 'unknown'
        if (typeof rawStatus === 'number') {
          return rawStatus === 4 ? 'running' : rawStatus === 1 ? 'stopped' : `code_${rawStatus}`
        }
        return String(rawStatus).trim().toLowerCase()
      }
    }
  } catch {
    // non-fatal
  }
  return null
}

/**
 * Executes a fast (~1–3s) live end-to-end GPU pipeline benchmark & bottleneck profiler
 * across all 6 stages for a running VM.
 */
export async function profileGpuBottlenecks (
  vm: DiagnosticVmContext,
  options: ProfileGpuBottlenecksOptions = {}
): Promise<GpuBottleneckReport> {
  const tStart = Date.now()
  const isRunning = vm.status.toLowerCase() === 'running'
  const gpuMode = (vm.configuration?.gpuMode ?? 'none').toLowerCase()
  const protocol = (vm.configuration?.graphicProtocol ?? 'vnc').toLowerCase()

  if (!isRunning) {
    return analyzeGpuBottlenecks({
      vmRunning: false,
      gpuMode,
      os: vm.os,
      graphicProtocol: protocol,
      durationMs: Date.now() - tStart
    })
  }

  const heliosUrl = (process.env.HELIOS_HOST_HTTP_URL || 'http://127.0.0.1:9454').replace(/\/+$/, '')
  const infiniUrl = (process.env.INFINIGPU_HOST_HTTP_URL || 'http://127.0.0.1:9444').replace(/\/+$/, '')
  const heliosSecret = (process.env.HELIOS_CONTROL_SECRET || process.env.HELIOS_AUTH_SECRET || process.env.HELIOS_SECRET || '').trim()
  const infiniSecret = (process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim()
  const heliosHeaders: Record<string, string> = heliosSecret ? { 'X-Helios-Secret': heliosSecret } : {}
  const infiniHeaders: Record<string, string> = infiniSecret ? { 'X-InfiniGPU-Secret': infiniSecret } : {}

  const hfb0Path = resolveHfb0Path(vm)
  const shmPath = resolveHeliosShmPath(vm)
  const hprsSockPath = process.env.HELIOS_PRESENT_SOCK || '/run/helios/present.sock'
  const hprsSockExists = fs.existsSync(hprsSockPath)

  // Sample T0 in parallel
  const seq0 = readHfb0FrameSeq(hfb0Path)
  const shm0 = readHeliosShmSnapshot(shmPath)
  const tSample0 = Date.now()

  const [telem0Res, capsRes, heliosHealthRes, heliosProbeRes, agentStateLive] = await Promise.all([
    fetchJsonSafe(`${infiniUrl}/telemetry`, infiniHeaders, 1500),
    fetchJsonSafe(`${infiniUrl}/diag/gpu-caps`, infiniHeaders, 1500),
    fetchJsonSafe(`${heliosUrl}/v1/health`, heliosHeaders, 1500),
    fetchJsonSafe(`${heliosUrl}/v1/diag/active-probe`, heliosHeaders, 2500, 'POST', { vm_id: '__diag_ephemeral__' }),
    options.offlineGuestDiag?.checks.helios_agent_state
      ? Promise.resolve(strOrNull(options.offlineGuestDiag.checks.helios_agent_state))
      : quickHyperBusHeliosAgentProbe(vm)
  ])

  const sampleWindowMs = Math.max(100, Math.min(1000, options.sampleWindowMs ?? LIVE_SAMPLE_WINDOW_MS))
  const runHeadless = options.includeHeadlessBenchmark !== false && protocol === 'infinigpu'

  // Run 400ms live delta sampling window concurrently with headless stream benchmark
  const headlessPromise = runHeadless
    ? runHeadlessBenchmarkProbe(vm, options)
    : Promise.resolve(null)

  const elapsedSinceT0 = Date.now() - tSample0
  if (elapsedSinceT0 < sampleWindowMs) {
    await sleep(sampleWindowMs - elapsedSinceT0)
  }

  const tSample1 = Date.now()
  const seq1 = readHfb0FrameSeq(hfb0Path)
  const shm1 = readHeliosShmSnapshot(shmPath)
  const [telem1Res, headlessData] = await Promise.all([
    fetchJsonSafe(`${infiniUrl}/telemetry`, infiniHeaders, 1500),
    headlessPromise
  ])

  // If headless benchmark finished after T1, take one final quick telemetry read for bitrate delta
  const tSampleFinal = Date.now()
  const telemFinalRes = headlessData
    ? await fetchJsonSafe(`${infiniUrl}/telemetry`, infiniHeaders, 1000)
    : telem1Res

  const telem0 = (telem0Res.ok && telem0Res.data && typeof telem0Res.data === 'object')
    ? (telem0Res.data as LiveInfiniGpuTelemetry)
    : null
  const telem1 = (telem1Res.ok && telem1Res.data && typeof telem1Res.data === 'object')
    ? (telem1Res.data as LiveInfiniGpuTelemetry)
    : telem0
  const telemFinal = (telemFinalRes.ok && telemFinalRes.data && typeof telemFinalRes.data === 'object')
    ? (telemFinalRes.data as LiveInfiniGpuTelemetry)
    : telem1
  const infiniCaps = (capsRes.ok && capsRes.data && typeof capsRes.data === 'object')
    ? (capsRes.data as Record<string, unknown>)
    : null

  // Compute live capture FPS from HFB0 frame_seq delta
  const dtCaptureSec = Math.max(0.05, (tSample1 - tSample0) / 1000)
  let guestCaptureFps: number | null = null
  if (seq0 !== null && seq1 !== null && seq1 >= seq0) {
    guestCaptureFps = round1((seq1 - seq0) / dtCaptureSec)
  }

  // Compute bridge frames_captured delta
  const findBridge = (t: LiveInfiniGpuTelemetry | null) =>
    t?.attached_bridges?.find(b => b.vm_id === vm.vmId || b.vm_id === vm.internalName)
  const b0 = findBridge(telem0)
  const b1 = findBridge(telem1)
  let bridgeCaptureFps: number | null = null
  if (b0 && b1 && typeof b0.frames_captured === 'number' && typeof b1.frames_captured === 'number' && b1.frames_captured >= b0.frames_captured) {
    bridgeCaptureFps = round1((b1.frames_captured - b0.frames_captured) / dtCaptureSec)
  }

  // Compute real stream bitrate from encoder_stats.bytes_encoded delta
  const bytes0 = finiteNum(telem0?.encoder_stats?.bytes_encoded)
  const bytesFinal = finiteNum(telemFinal?.encoder_stats?.bytes_encoded)
  const dtBitrateSec = Math.max(0.1, (tSampleFinal - tSample0) / 1000)
  let streamBitrateMbps: number | null = null
  if (bytes0 !== null && bytesFinal !== null && bytesFinal > bytes0) {
    streamBitrateMbps = round2(((bytesFinal - bytes0) * 8) / (dtBitrateSec * 1_000_000))
  }

  // Pick matched GPU (by renderNode or GPU 0)
  const gpus = telemFinal?.gpus ?? []
  const targetRenderNode = vm.configuration?.gpuRenderNode
  const matchedGpu =
    (targetRenderNode ? gpus.find(g => g.render_node === targetRenderNode) : undefined) ??
    gpus[0] ??
    null

  // Parse Helios SHM delta
  const shmSnap = shm1 ?? shm0
  let stalledSyncSlots = false
  if (shm0 && shm1) {
    const m0 = new Map(shm0.nonZeroSyncSlots.map(s => [s.slot, s.value]))
    for (const s1 of shm1.nonZeroSyncSlots) {
      const isWsiTimelineSlot = s1.slot >= 448 && s1.slot < 480 && (s1.slot & 1) === 0
      if (isWsiTimelineSlot && (s1.value & 1) === 1 && m0.get(s1.slot) === s1.value) {
        stalledSyncSlots = true
        break
      }
    }
  }
  const q0s0 = shm0?.queues[0]
  const q0s1 = shmSnap?.queues[0]
  const q0CmdStuck = Boolean(
    q0s0 &&
    q0s1 &&
    q0s0.cmdPendingBytes > 0 &&
    q0s1.cmdPendingBytes > 0 &&
    q0s0.cmdTail === q0s1.cmdTail &&
    q0s0.consumedCmdSeq === q0s1.consumedCmdSeq
  )

  const probeData = (heliosProbeRes.ok && heliosProbeRes.data && typeof heliosProbeRes.data === 'object')
    ? (heliosProbeRes.data as Record<string, unknown>)
    : null
  const heliosActiveProbeMs = probeData
    ? (finiteNum(probeData.duration_ms) ?? heliosProbeRes.elapsedMs)
    : null
  const heliosActiveProbeOk = probeData
    ? (probeData.ok !== false && probeData.vulkan_ok !== false && probeData.cas_ok !== false)
    : null

  const encStats = telemFinal?.encoder_stats
  const nvencAvailable = boolOrNull(infiniCaps?.nvenc_available) ?? boolOrNull(encStats?.nvenc_active) ?? (finiteNum(encStats?.nvenc_encoders) !== null ? (encStats!.nvenc_encoders! > 0) : null)
  const vaapiAvailable = boolOrNull(infiniCaps?.vaapi_available) ?? boolOrNull(encStats?.vaapi_active)
  const rawBackend = strOrNull(encStats?.backend) ?? strOrNull(infiniCaps?.encoder_backend) ?? strOrNull(infiniCaps?.preferred_encoder)
  const encoderBackend =
    rawBackend ??
    (nvencAvailable ? 'nvenc' : vaapiAvailable ? 'vaapi' : infiniCaps ? 'software' : null)
  const softwareFallback =
    encStats?.software_fallback === true ||
    encStats?.hw_enabled === false ||
    (infiniCaps !== null && nvencAvailable === false && vaapiAvailable === false) ||
    (encoderBackend !== null && /soft|x264|raw|cpu/i.test(encoderBackend))

  const avgEncodeUs =
    finiteNum(headlessData?.avg_encode_us) ??
    finiteNum(encStats?.avg_encode_us) ??
    finiteNum(telemFinal?.helios_present?.last_encode_us) ??
    (shmSnap && shmSnap.lastEncodeUs > 0 ? shmSnap.lastEncodeUs : null)

  const hp = telemFinal?.helios_present
  const clientSnap = options.clientSnapshot?.snapshot
  const offChecks = options.offlineGuestDiag?.checks

  const hostState = shmSnap ? shmSnap.hostState : null
  const guestState = shmSnap ? shmSnap.guestState : null

  return analyzeGpuBottlenecks({
    vmRunning: true,
    gpuMode,
    os: vm.os,
    graphicProtocol: protocol,
    durationMs: Date.now() - tStart,

    // Stage 1
    heliosHostHealthy: heliosHealthRes.ok,
    heliosShmPresent: shmSnap !== null,
    heliosHostState: hostState,
    heliosGuestState: guestState,
    heliosShmHandshakeOk:
      shmSnap !== null
        ? isHostStateReady(shmSnap.hostState)
          ? (isGuestStateAttached(shmSnap.guestState) ? true : undefined)
          : false
        : (gpuMode === 'shared' ? false : null),
    heliosActiveClients: shmSnap ? (isGuestStateAttached(shmSnap.guestState) ? 1 : 0) : 0,
    heliosAgentState: agentStateLive,
    heliosShmDriver: strOrNull(offChecks?.helios_shm_driver),
    heliosShmLoaded: boolOrNull(offChecks?.helios_shm_loaded),
    heliosKmdDriver: strOrNull(offChecks?.helios_kmd_driver),
    wddmVersion: strOrNull(offChecks?.wddm_version),
    umd11Loaded: boolOrNull(offChecks?.umd11_loaded),
    umd12Loaded: boolOrNull(offChecks?.umd12_loaded),
    oglLoaded: boolOrNull(offChecks?.ogl_loaded),
    tdr4101Count: finiteNum(offChecks?.tdr_4101_count),
    minidumpCount: finiteNum(offChecks?.minidump_count),
    dxdiagD3dAccel: strOrNull(offChecks?.dxdiag_d3d_accel),
    khronosRegOk: boolOrNull(offChecks?.khronos_reg_ok),
    dxvkPresent: boolOrNull(offChecks?.dxvk_present),
    defaultGpuAccelOk: boolOrNull(offChecks?.default_gpu_accel_ok),
    gpuAccelMode: strOrNull(offChecks?.gpu_accel_mode),
    gpuAccelSoftwareFallback: boolOrNull(offChecks?.gpu_accel_software_fallback),
    wddmAllowlistRestrictingDefaults: boolOrNull(offChecks?.wddm_allowlist_restricting_defaults),

    // Stage 2
    heliosActiveProbeMs,
    heliosActiveProbeOk,
    stickyDeviceLost: shmSnap?.stickyDeviceLost ?? false,
    asyncErrorCount: shmSnap?.asyncErrorCount ?? 0,
    pendingSyncSlots: shmSnap?.oddSyncSlotCount ?? 0,
    stalledSyncSlots,
    q0CmdStuck,
    q0CmdPendingBytes: q0s1?.cmdPendingBytes ?? 0,

    // Stage 3
    hostGpuUtilizationPct: finiteNum(matchedGpu?.utilization_pct),
    hostGpuTemperatureC: finiteNum(matchedGpu?.temperature_c),
    hostGpuVramUsedMb: finiteNum(matchedGpu?.vram_used_mb),
    hostGpuVramUsableMb: finiteNum(matchedGpu?.vram_usable_mb),
    hostGpuVramBurstFreeMb: finiteNum(matchedGpu?.vram_burst_free_mb),
    hostGpuActiveVms: finiteNum(matchedGpu?.active_vms),
    heliosVramUsedMb: shmSnap ? shmSnap.vramUsedMb : null,
    heliosVramHardLimitMb: shmSnap ? shmSnap.vramHardLimitMb : null,
    heliosVramPressureLevel: shmSnap ? shmSnap.vramPressureLevel : null,

    // Stage 4
    guestCaptureFps,
    bridgeCaptureFps,
    hprsSocketExists: hprsSockExists,
    hprsActiveSurfaces: finiteNum(hp?.active_surfaces),
    hprsZeroCopySurfaces: finiteNum(hp?.zero_copy_surfaces),
    hprsFramesPresented: finiteNum(hp?.frames_presented),
    hprsFramesZeroCopy: finiteNum(hp?.frames_zero_copy),
    hprsFramesFallbackStaging: finiteNum(hp?.frames_fallback_staging),
    hprsInFlightPresents: finiteNum(hp?.in_flight_presents),
    hprsDemoteDesktopEvents: finiteNum(hp?.demote_desktop_events),
    wddmActive: shmSnap
      ? (shmSnap.kmdVsyncSeq > 0 || shmSnap.kmdActivePrimarySurfaceId > 0 || shmSnap.kmdFenceCompleted > 0 || shmSnap.kmdActivePresentId > 0)
      : null,
    kmdActivePrimarySurfaceId: shmSnap ? shmSnap.kmdActivePrimarySurfaceId : null,
    kmdVsyncSeq: shmSnap ? shmSnap.kmdVsyncSeq : null,
    kmdFenceCompleted: shmSnap ? shmSnap.kmdFenceCompleted : null,

    // Stage 5
    avgEncodeUs,
    minEncodeUs: finiteNum(headlessData?.min_encode_us),
    maxEncodeUs: finiteNum(headlessData?.max_encode_us),
    nvencAvailable,
    vaapiAvailable,
    softwareFallback,
    encoderBackend,
    framesEncoded: finiteNum(encStats?.frames_encoded),
    streamBitrateMbps,

    // Stage 6
    pingRttMs: finiteNum(headlessData?.ping_rtt_ms),
    measuredStreamFps: finiteNum(headlessData?.measured_fps),
    clientDecoderBackend: clientSnap?.decoder_backend ?? null,
    clientHwdecActive: clientSnap?.hwdec_active ?? null,
    clientDecodeP95Ms: clientSnap?.decode_p95_ms ?? null,
    clientRttP95Ms: clientSnap?.rtt_p95_ms ?? null,
    clientJitterMs: clientSnap?.jitter_ms ?? null,
    clientTrappedFrames: clientSnap?.trapped_frames ?? null,
    clientPFrameDrops: clientSnap?.p_frame_drops ?? null,
    clientAudioUnderruns: clientSnap?.audio_underruns ?? null,
    clientFps: clientSnap?.fps ?? null
  })
}
