/**
 * Canonical TypeScript types for Infinibay VM Debug Mode &
 * Zero-PII Downloadable Diagnostic Bundle Engine.
 */

export type DiagnosticLayerId = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6'

export type DiagnosticStatus = 'pass' | 'warn' | 'fail' | 'skip'

export type DiagnosticSeverity = 'critical' | 'warning' | 'info'

export type RootCauseId =
  | 'RC-01'
  | 'RC-02'
  | 'RC-03'
  | 'RC-04'
  | 'RC-05'
  | 'RC-06'
  | 'RC-07'
  | 'RC-08'
  | 'RC-09'
  | 'RC-10'
  | 'RC-11'
  | 'RC-12'
  | 'RC-13'
  | 'RC-14'
  | 'RC-15'
  | 'RC-16'
  | 'RC-17'

export type GpuBottleneckStageId =
  | 'guest_api_routing'
  | 'helios_ipc_shm'
  | 'host_gpu_exec'
  | 'present_capture'
  | 'video_encode'
  | 'transport_client'

export type GpuBottleneckStageStatus =
  | 'healthy'
  | 'watch'
  | 'bottleneck'
  | 'critical_bottleneck'
  | 'idle'
  | 'skip'

export type GpuBottleneckComponent =
  | 'guest_driver'
  | 'helios'
  | 'host_gpu'
  | 'present_capture'
  | 'infinigpu_encoder'
  | 'network_transport'
  | 'client_decoder'
  | 'none'

export type GpuBottleneckOverallRating =
  | 'optimal'
  | 'watch'
  | 'bottlenecked'
  | 'critical'

export interface GpuBottleneckStage {
  id: GpuBottleneckStageId
  name: string
  component: Exclude<GpuBottleneckComponent, 'none'>
  status: GpuBottleneckStageStatus
  latencyMs: number | null
  budgetPct: number | null
  estimatedFpsCeiling: number | null
  metrics: EvidenceMap
  finding: string
  recommendation?: string
}

export interface GpuPrimaryBottleneck {
  stageId: GpuBottleneckStageId
  stageName: string
  component: GpuBottleneckComponent
  status: 'watch' | 'bottleneck' | 'critical_bottleneck'
  latencyMs: number | null
  budgetPct: number | null
  summary: string
  recommendedAction: string
}

export interface GpuBottleneckReport {
  schemaVersion: 'infinibay.gpu-bottleneck.v1'
  generatedAtIso: string
  durationMs: number
  budgetMs: number
  targetFps: number
  overallRating: GpuBottleneckOverallRating
  primaryBottleneck: GpuPrimaryBottleneck | null
  measuredCaptureFps: number | null
  measuredStreamFps: number | null
  measuredBitrateMbps: number | null
  measuredEncodeMs: number | null
  measuredRttMs: number | null
  stages: GpuBottleneckStage[]
}

export type EvidenceValue = string | number | boolean

export type EvidenceMap = Record<string, EvidenceValue>

export interface DiagnosticCheckResult {
  id: string
  layer: DiagnosticLayerId
  title: string
  status: DiagnosticStatus
  severity: DiagnosticSeverity
  summary: string
  evidence: EvidenceMap
  recommendation?: string
  durationMs: number
}

export interface RootCauseFinding {
  id: RootCauseId
  severity: DiagnosticSeverity
  title: string
  summary: string
  affectedLayers: DiagnosticLayerId[]
  checkIds: string[]
  evidence: EvidenceMap
  recommendedAction: string
  suppressedCascadeIds: string[]
}

export interface LayerReport {
  layer: DiagnosticLayerId
  canonicalKey: string
  title: string
  status: DiagnosticStatus
  counts: {
    total: number
    pass: number
    warn: number
    fail: number
    skip: number
  }
  durationMs: number
  checks: DiagnosticCheckResult[]
  error?: string
}

export interface CanaryGateReport {
  passed: boolean
  hitsCount: number
  checkedBytes: number
  categoriesScanned: number
  categoriesHit: string[]
}

export interface DiagnosticFileEntry {
  path: string
  content: string
  bytes: number
  sha256: string
  contentType: 'application/json' | 'text/markdown' | 'text/plain'
}

export interface SanitizationCounts {
  pseudonymizedEntities: number
  secretsRedacted: number
  emailsRedacted: number
  ipsRedacted: number
  macsRedacted: number
  pathsRedacted: number
  windowTitlesRedacted: number
}

export interface DiagnosticBundleSubject {
  vmPseudo: string
  nodePseudo: string
  os: string
  status: string
  hypervisor: 'hyperion' | 'qemu'
  vcpuCount: number
  ramGb: number
  gpuMode: string
  graphicProtocol: string
  debugModeActive: boolean
  debugModeRemainingSec: number
}

export interface DiagnosticBundleResult {
  bundleId: string
  vmPseudo: string
  nodePseudo: string
  generatedDateUtc: string
  generatedAtIso: string
  expiresAtIso: string
  overallStatus: DiagnosticStatus
  durationMs: number
  counts: {
    total: number
    pass: number
    warn: number
    fail: number
    skip: number
  }
  subject: DiagnosticBundleSubject
  rootCauses: RootCauseFinding[]
  standaloneFindings: DiagnosticCheckResult[]
  layers: LayerReport[]
  canaryGate: CanaryGateReport
  sanitizationCounts: SanitizationCounts
  summaryMarkdown: string
  files: DiagnosticFileEntry[]
  archiveSizeBytes: number
  archiveSha256: string
  downloadFilename: string
  clientSnapshotPresent: boolean
  offlineGuestDiagPresent: boolean
  gpuBottleneck?: GpuBottleneckReport
}

export interface ClientTelemetrySnapshot {
  client_type: string
  client_os: string
  client_version: string
  protocol_version: number
  decoder_backend: string
  hwdec_active: boolean
  cuvid_pipe_enabled: boolean
  rtt_p50_ms: number
  rtt_p95_ms: number
  jitter_ms: number
  decode_p95_ms: number
  trapped_frames: number
  p_frame_drops: number
  pacer_wired: boolean
  audio_underruns: number
  fps: number
  usb_err: number
}

export interface CachedClientSnapshot {
  vmId: string
  snapshot: ClientTelemetrySnapshot
  uploadedAtIso: string
  expiresAtMs: number
  expiresAtIso: string
}

export interface CachedOfflineGuestDiag {
  vmId: string
  os: string
  osVersion: string
  checks: Record<string, EvidenceValue>
  checksCount: number
  uploadedAtIso: string
  expiresAtMs: number
  expiresAtIso: string
}

export interface DebugModeState {
  vmId: string
  enabled: boolean
  ttlMinutes: number
  enabledAtIso: string | null
  expiresAtIso: string | null
  remainingSeconds: number
  targetsNotified: {
    hyperion: 'ok' | 'unsupported' | 'skipped' | 'error'
    heliosHost: 'ok' | 'unsupported' | 'skipped' | 'error'
    infiniGpuHost: 'ok' | 'unsupported' | 'skipped' | 'error'
  }
}

export interface DiagnosticVmContext {
  vmId: string
  vmName: string
  internalName: string
  status: string
  os: string
  cpuCores: number
  ramGB: number
  diskSizeGB: number
  userId: string | null
  ownerEmail: string | null
  ownerName: string | null
  nodeId: string | null
  nodeName: string | null
  departmentId: string | null
  departmentName: string | null
  configuration: {
    graphicProtocol: string | null
    graphicPort: number | null
    gpuMode: string
    gpuRenderNode: string | null
    gpuVramMinMb: number | null
    gpuVramMaxMb: number | null
    qmpSocketPath: string | null
    qemuPid: number | null
    setupComplete: boolean | null
    secureboot: boolean | null
    uefiFirmware: string | null
    enableAudio: boolean | null
    enableUsbTablet: boolean | null
  } | null
}

export interface DiagnosticRunOptions {
  includeHeadlessProbe?: boolean
  includeGuestProbe?: boolean
  includeActiveProbes?: boolean
  bypassRateLimit?: boolean
  /** True when bounded Debug Mode is currently active for this VM. */
  debugModeActive?: boolean
  /** Cached Zero-PII client telemetry snapshot (10-min RAM TTL) for L4-CLI-01. */
  clientSnapshot?: CachedClientSnapshot | null
  /** Cached Tier 3 offline guest diag report (15-min RAM TTL) for L5-OFFLINE-01. */
  offlineGuestDiag?: CachedOfflineGuestDiag | null
  /** Callback used by collectors to register transient secrets (e.g. minted tickets) as dynamic canaries. */
  registerDynamicCanary?: (secret: string, label?: string) => void
  /** Cross-layer shared runtime signals populated during collection (optional). */
  sharedState?: {
    hyperionRuntimeState?: string | null
    hyperionVsockStatusHex?: string | null
    heliosShmPath?: string | null
    hfb0Path?: string | null
    heliosVersion?: string | null
    heliosProtoVer?: number | null
    infiniGpuVersion?: string | null
    infiniGpuProtoVer?: number | null
    hostGpuTelemetry?: {
      utilizationPct: number | null
      temperatureC: number | null
      vramUsedMb: number | null
      vramUsableMb: number | null
      vramBurstFreeMb: number | null
      activeVms: number | null
    } | null
    hprsTelemetry?: {
      activeSurfaces: number
      zeroCopySurfaces: number
      framesPresented: number
      framesZeroCopy: number
      framesFallbackStaging: number
      inFlightPresents: number
      demoteDesktopEvents: number
    } | null
    encoderTelemetry?: {
      avgEncodeUs: number | null
      minEncodeUs: number | null
      maxEncodeUs: number | null
      bytesEncoded: number | null
      framesEncoded: number | null
      nvencAvailable: boolean | null
      vaapiAvailable: boolean | null
      softwareFallback: boolean | null
      backend: string | null
      streamBitrateMbps: number | null
    } | null
  }
}

export const LAYER_METADATA: Record<
  DiagnosticLayerId,
  { canonicalKey: string; title: string; domain: string }
> = {
  L1: {
    canonicalKey: 'L1_host_os_gpu_runtime',
    title: 'Host OS, Kernel, Hardware GPUs & Container Runtime',
    domain: 'Host OS, Kernel, GPUs, Storage & Netns'
  },
  L2: {
    canonicalKey: 'L2_vmm_hyperion_qemu',
    title: 'VMM Layer (Hyperion / QEMU), VirtIO-Vsock & Shared Memory',
    domain: 'VMM (Hyperion / QEMU), Vsock & HFB0'
  },
  L3: {
    canonicalKey: 'L3_helios_vgpu',
    title: 'Helios Virtual GPU (helios-host, SHM Superblock, Queues & sync_slots)',
    domain: 'Helios vGPU (helios-host, SHM & WSI)'
  },
  L4: {
    canonicalKey: 'L4_infinigpu_streaming',
    title: 'InfiniGPU Streaming Host, Encoder, HPRS & Headless Probe',
    domain: 'InfiniGPU Streaming (NVENC/VA-API, HPRS)'
  },
  L5: {
    canonicalKey: 'L5_guest_agents_hyperbus',
    title: 'Guest OS Agents (Infiniservice / HeliosGuestAgent) & HyperBus',
    domain: 'Guest Agents (Infiniservice) & HyperBus'
  },
  L6: {
    canonicalKey: 'L6_control_plane_contracts',
    title: 'Control Plane, DB State, Preview Pipeline & Metadata',
    domain: 'Control Plane, DB & Preview Pipeline'
  }
}

export const CANONICAL_LAYER_ORDER: readonly DiagnosticLayerId[] = [
  'L1',
  'L2',
  'L3',
  'L4',
  'L5',
  'L6'
] as const
