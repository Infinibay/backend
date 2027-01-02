import type {
  DiagnosticCheckResult,
  DiagnosticLayerId,
  EvidenceMap,
  RootCauseFinding
} from './types'

export interface CorrelationOutput {
  rootCauses: RootCauseFinding[]
  standaloneFindings: DiagnosticCheckResult[]
  suppressedCheckIds: string[]
}

function getById (checks: DiagnosticCheckResult[], id: string): DiagnosticCheckResult | undefined {
  return checks.find(c => c.id === id)
}

function pickEvidence (checks: Array<DiagnosticCheckResult | undefined>, maxKeys = 12): EvidenceMap {
  const out: EvidenceMap = {}
  let count = 0
  for (const c of checks) {
    if (!c) continue
    for (const [k, v] of Object.entries(c.evidence)) {
      if (count >= maxKeys) return out
      if (!(k in out)) {
        out[k] = v
        count++
      }
    }
  }
  return out
}

function uniqueLayers (checks: Array<DiagnosticCheckResult | undefined>, fallback: DiagnosticLayerId[]): DiagnosticLayerId[] {
  const set = new Set<DiagnosticLayerId>()
  for (const c of checks) {
    if (c) set.add(c.layer)
  }
  if (set.size === 0) {
    for (const l of fallback) set.add(l)
  }
  return Array.from(set).sort()
}

/**
 * Deterministic cross-layer Root-Cause Correlation Engine (`RC-01..RC-17`).
 *
 * Synthesizes actionable root causes from L1..L6 check results and suppresses
 * predictable downstream cascade noise while ensuring NO standalone failure
 * or warning is ever hidden.
 */
export class DiagnosticCorrelator {
  public correlate (checks: DiagnosticCheckResult[]): CorrelationOutput {
    const rootCauses: RootCauseFinding[] = []
    const coveredIds = new Set<string>()
    const suppressedIds = new Set<string>()

    const l1Net = getById(checks, 'L1-NET-01')
    const l2Vsock = getById(checks, 'L2-VSOCK-01')
    const l2Hda = getById(checks, 'L2-HDA-01')
    const l3Health = getById(checks, 'L3-HOST-01')
    const l3Shm = getById(checks, 'L3-SHM-01')
    const l3Sync = getById(checks, 'L3-SYNC-01')
    const l3Vram = getById(checks, 'L3-VRAM-01')
    const l3Wddm = getById(checks, 'L3-WDDM-01')
    const l4Health = getById(checks, 'L4-HOST-01')
    const l4Enc = getById(checks, 'L4-ENC-01')
    const l4EncProbe = getById(checks, 'L4-ENC-02')
    const l4Hprs = getById(checks, 'L4-HPRS-01')
    const l4Ver = getById(checks, 'L4-VER-01')
    const l4Probe = getById(checks, 'L4-PROBE-01')
    const l4Usb = getById(checks, 'L4-USB-01')
    const l4Aud = getById(checks, 'L4-AUD-01')
    const l4Abr = getById(checks, 'L4-ABR-01')
    const l4Cli = getById(checks, 'L4-CLI-01')
    const l4Bnk = getById(checks, 'L4-BNK-01')
    const l5Hyperbus = getById(checks, 'L5-HB-01')
    const l5Agent = getById(checks, 'L5-AGT-01')
    const l5Geom = getById(checks, 'L5-GEOM-01')
    const l5Offline = getById(checks, 'L5-OFFLINE-01')
    const l5Gpu = getById(checks, 'L5-GPU-01')
    const l6Preview = getById(checks, 'L6-PRV-01')
    const l6Thumb = getById(checks, 'L6-IGPU-03')
    const l6Ops = getById(checks, 'L6-OPS-01')

    // ------------------------------------------------------------------------
    // RC-01: Win11 HyperBus / virtio-vsock stuck before 0x0F (e.g. 0x0B)
    // Also correlates Tier 3 offline guest findings (viosock_pnp_err / VirtioSocketWSP).
    // Suppresses L5 agent offline & L6 privacy/telemetry pending cascade.
    // ------------------------------------------------------------------------
    const vsockStatusHex = String(l2Vsock?.evidence.vsock_status_hex ?? '').toUpperCase()
    const offlineVsockBroken =
      l5Offline?.status === 'fail' &&
      ((typeof l5Offline.evidence.viosock_pnp_err === 'number' && l5Offline.evidence.viosock_pnp_err > 0) ||
        (typeof l5Offline.evidence.wsp_service_state === 'string' &&
          l5Offline.evidence.wsp_service_state !== '' &&
          !/run|active|start/i.test(l5Offline.evidence.wsp_service_state)))
    const hyperbusActuallyOnline = l5Hyperbus?.status === 'pass'
    const vsockStuck =
      !hyperbusActuallyOnline &&
      ((l2Vsock?.status === 'fail' &&
        (l2Vsock.evidence.vsock_driver_ok === false || (vsockStatusHex !== '' && vsockStatusHex !== '0X0F'))) ||
        offlineVsockBroken)

    if (vsockStuck && (l2Vsock || l5Offline)) {
      const cascades: string[] = []
      for (const candidate of [l5Hyperbus, l5Agent, l5Geom, l6Preview]) {
        if (candidate && (candidate.status === 'fail' || candidate.status === 'warn')) {
          cascades.push(candidate.id)
          suppressedIds.add(candidate.id)
        }
      }
      const related = [l2Vsock, l5Offline, l5Hyperbus, l5Agent, l6Preview].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)

      rootCauses.push({
        id: 'RC-01',
        severity: 'critical',
        title: `virtio-vsock stuck before 0x0F (${vsockStatusHex || 'viosock/WSP failed'}) — HyperBus offline`,
        summary:
          'The guest virtio-vsock PCI device (or VirtioSocketWSP on Windows) did not reach DRIVER_OK (0x0F), preventing Infiniservice from establishing a HyperBus session and leaving privacy cards without window geometry telemetry.',
        affectedLayers: uniqueLayers(related, ['L2', 'L5', 'L6']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l2Vsock, l5Offline, l5Hyperbus, l5Agent]),
        recommendedAction:
          'On Windows 11, verify the VirtioSocketWSP service, configure the dependency `sc config Infiniservice depend= VirtioSocketWSP`, inspect MSI-X shared vector 0 (MessageNumberLimit=1), and confirm viosock.sys completes the 0x0B -> 0x0F transition.',
        suppressedCascadeIds: cascades
      })
    }

    // ------------------------------------------------------------------------
    // RC-02: Helios vGPU SHM / WSI sync_slots or ring stall (or helios-host down)
    // ------------------------------------------------------------------------
    const shmHostState = typeof l3Shm?.evidence.host_state === 'number' ? l3Shm.evidence.host_state : null
    const shmGuestState = typeof l3Shm?.evidence.guest_state === 'number' ? l3Shm.evidence.guest_state : null
    const q0Stuck = l3Shm?.evidence.q0_cmd_stuck === true || (typeof l3Shm?.evidence.q0_cmd_pending_bytes === 'number' && l3Shm.evidence.q0_cmd_pending_bytes > 0 && l3Shm.status === 'fail')
    const syncStall = l3Sync?.status === 'fail' || l3Sync?.evidence.odd_sync_slots_detected === true || l3Sync?.evidence.stalled_sync_slots === true
    const stickyLost = l3Shm?.evidence.sticky_device_lost === true || l3Shm?.evidence.sticky_device_lost === 1
    const heliosDown = l3Health?.status === 'fail'
    const shmBadHandshake =
      l3Shm?.status === 'fail' &&
      ((shmHostState !== null && shmHostState !== 2) || (shmGuestState !== null && shmGuestState !== 2))

    if (heliosDown || shmBadHandshake || q0Stuck || syncStall || stickyLost) {
      const related = [l3Health, l3Shm, l3Sync].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)

      const reasonParts: string[] = []
      if (heliosDown) reasonParts.push('helios-host (:9454) unreachable')
      if (stickyLost) reasonParts.push('sticky_device_lost active')
      if (shmBadHandshake) reasonParts.push(`incomplete SHM handshake (host_state=${shmHostState}, guest_state=${shmGuestState})`)
      if (q0Stuck) reasonParts.push('Q0 command queue backlog stalled (head != tail)')
      if (syncStall) reasonParts.push('WSI/DXVK sync_slots stalled or stuck at odd value')

      rootCauses.push({
        id: 'RC-02',
        severity: 'critical',
        title: `Helios vGPU SHM / WSI stall or degradation (${reasonParts.join('; ')})`,
        summary:
          'A fault was detected in the Helios vGPU data plane (SHM superblock, Q0 command ring, or HostStatusBlock sync_slots table at 0x1100), which causes 3D/DXVK rendering freezes or dropped presented frames.',
        affectedLayers: uniqueLayers(related, ['L3']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l3Shm, l3Sync, l3Health]),
        recommendedAction:
          'Inspect helios-host logs (`docker logs infinibay-helios-host`), verify `sticky_device_lost` / `sync_slots` in `/dev/shm/helios/<vm>.shm`, and confirm the guest ICD and helios-host share the same `session_epoch` and advance `encode_done_val`.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-03: InfiniGPU Host / service:backend netns orphan or TCP :9443 reset
    // ------------------------------------------------------------------------
    const netnsOrphan = l1Net?.status === 'fail' && (
      l1Net.evidence.netns_match_infinigpu === false ||
      l1Net.evidence.netns_match_helios === false ||
      l1Net.evidence.port_9443_ok === false ||
      l1Net.evidence.port_9444_ok === false
    )
    const infiniHostFail = l4Health?.status === 'fail'
    const probeTcpReset = l4Probe?.status === 'fail' && String(l4Probe.evidence.failure_reason ?? '').match(/reset|refused|104|connect/i) !== null

    if (netnsOrphan || infiniHostFail || probeTcpReset) {
      const cascades: string[] = []
      if (l6Preview && (l6Preview.status === 'fail' || l6Preview.status === 'warn') && !suppressedIds.has(l6Preview.id)) {
        cascades.push(l6Preview.id)
        suppressedIds.add(l6Preview.id)
      }
      const related = [l1Net, l4Health, l4Probe].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)

      rootCauses.push({
        id: 'RC-03',
        severity: 'critical',
        title: 'InfiniGPU Host unreachable or orphaned `service:backend` network namespace (:9443/:9444)',
        summary:
          'infinigpu-host is not responding on loopback (:9444/:9443) or its network namespace diverged from infinibay-backend, causing TCP resets (ECONNRESET) and blocking streaming and desktop previews.',
        affectedLayers: uniqueLayers(related, ['L1', 'L4']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l1Net, l4Health, l4Probe]),
        recommendedAction:
          'Recreate the GPU sidecars without restarting backend in isolation: `docker compose up -d --no-deps --force-recreate infinigpu-host helios-host` (or `./dev.sh restart`).',
        suppressedCascadeIds: cascades
      })
    }

    // ------------------------------------------------------------------------
    // RC-04: Protocol / Version Mismatch between infinigpu-client and infinigpu-host
    // ------------------------------------------------------------------------
    const versionMismatch =
      l4Ver?.status === 'fail' ||
      l4Ver?.evidence.version_mismatch === true ||
      l4Probe?.evidence.exit_code === 3 ||
      l4Cli?.evidence.protocol_mismatch === true ||
      l6Ops?.evidence.proto_ver_mismatch === true

    if (versionMismatch) {
      const related = [l4Ver, l4Probe, l4Cli, l6Ops].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)

      rootCauses.push({
        id: 'RC-04',
        severity: 'critical',
        title: 'Protocol/version mismatch between infinigpu-client and infinigpu-host',
        summary:
          'A protocol version mismatch was detected (headless probe exit code 3, client telemetry snapshot, or cross-daemon parity check) between the native client and the infinigpu-host daemon.',
        affectedLayers: uniqueLayers(related, ['L4']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l4Ver, l4Probe, l4Cli, l6Ops]),
        recommendedAction:
          'Align `infinigpu-host` and `infinigpu-client` versions by rebuilding and deploying both from the same commit (`./dev.sh build`).',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-05: Hardware Encoder degraded (NVENC/VA-API disabled or software fallback)
    // ------------------------------------------------------------------------
    const encDegraded =
      (l4Enc && (l4Enc.status === 'fail' || l4Enc.status === 'warn')) ||
      (l4EncProbe && (l4EncProbe.status === 'fail' || l4EncProbe.status === 'warn'))

    if (encDegraded) {
      const related = [l4Enc, l4EncProbe].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)
      rootCauses.push({
        id: 'RC-05',
        severity: related.some(c => c.status === 'fail') ? 'critical' : 'warning',
        title: 'Hardware video encoder degraded (NVENC/VA-API software fallback)',
        summary:
          'infinigpu-host does not have active hardware encoding (NVENC/VA-API) or the active video pipeline probe failed, increasing streaming latency and host CPU usage.',
        affectedLayers: ['L4'],
        checkIds: related.map(c => c.id),
        evidence: pickEvidence(related),
        recommendedAction:
          'Verify staged NVIDIA libraries (`./infinigpu/scripts/stage-nvidia-egl.sh`), `/dev/dri/renderD*` permissions, and VA-API drivers (`mesa-va-drivers` / `intel-media-va-driver-non-free`).',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-06: Guest Agent disconnected (when vsock IS 0x0F or non-Hyperion)
    // ------------------------------------------------------------------------
    const agentOfflineWithoutVsockBlock =
      !vsockStuck &&
      ((l5Hyperbus && l5Hyperbus.status === 'fail') || (l5Agent && l5Agent.status === 'fail'))

    if (agentOfflineWithoutVsockBlock) {
      const cascades: string[] = []
      for (const candidate of [l5Geom, l6Preview]) {
        if (candidate && (candidate.status === 'fail' || candidate.status === 'warn') && !suppressedIds.has(candidate.id)) {
          cascades.push(candidate.id)
          suppressedIds.add(candidate.id)
        }
      }
      const related = [l5Hyperbus, l5Agent].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)

      rootCauses.push({
        id: 'RC-06',
        severity: 'critical',
        title: 'Guest agent (Infiniservice / HeliosGuestAgent) disconnected',
        summary:
          'The VMM transport is healthy (or not the bottleneck), but Infiniservice does not maintain an active HyperBus connection to the backend.',
        affectedLayers: uniqueLayers(related, ['L5']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l5Hyperbus, l5Agent, l2Vsock]),
        recommendedAction:
          'Verify inside the guest that `Infiniservice` / `infiniservice` and `HeliosGuestAgent` are running and that `hyperbus-bridge` is active on the host.',
        suppressedCascadeIds: cascades
      })
    }

    // ------------------------------------------------------------------------
    // RC-07: GPU VRAM quota / ballooning pressure
    // ------------------------------------------------------------------------
    const vramPressure =
      (l3Vram && (l3Vram.status === 'fail' || l3Vram.status === 'warn')) ||
      (typeof l3Shm?.evidence.vram_pressure_level === 'number' && l3Shm.evidence.vram_pressure_level > 0)

    if (vramPressure) {
      const related = [l3Vram, l3Shm].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      if (l3Vram) coveredIds.add(l3Vram.id)

      rootCauses.push({
        id: 'RC-07',
        severity: l3Vram?.status === 'fail' || l3Shm?.evidence.vram_pressure_level === 2 ? 'critical' : 'warning',
        title: 'GPU VRAM quota pressure or exhaustion',
        summary:
          'Desktop VRAM usage reached the soft/hard threshold configured in the Helios/InfiniGPU ledger, which may cause performance degradation or allocation failures.',
        affectedLayers: uniqueLayers(related, ['L3']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l3Vram, l3Shm]),
        recommendedAction:
          'Increase `gpuVramMaxMb` in the desktop configuration or reduce concurrent active 3D desktops sharing the same GPU.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-08: Desktop preview / privacy card telemetry pipeline missing
    // ------------------------------------------------------------------------
    const previewPipelineMissing =
      !vsockStuck &&
      !agentOfflineWithoutVsockBlock &&
      !netnsOrphan &&
      !infiniHostFail &&
      ((l6Preview && (l6Preview.status === 'fail' || l6Preview.status === 'warn') && !suppressedIds.has(l6Preview.id)) ||
        (l5Geom && (l5Geom.status === 'fail' || l5Geom.status === 'warn') && !suppressedIds.has(l5Geom.id)))

    if (previewPipelineMissing) {
      const related = [l5Geom, l6Preview].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn') && !suppressedIds.has(c.id))
      )
      for (const c of related) coveredIds.add(c.id)

      rootCauses.push({
        id: 'RC-08',
        severity: related.some(c => c.status === 'fail') ? 'critical' : 'warning',
        title: 'Desktop preview / privacy card pipeline missing window geometry',
        summary:
          'No recent `window_geometry` snapshot is available or the thumbnail endpoint is not ready, causing full-blur fallback or missing desktop previews.',
        affectedLayers: uniqueLayers(related, ['L5', 'L6']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l5Geom, l6Preview]),
        recommendedAction:
          'Verify that the user-session window geometry helper (Session-1 on Windows / Wayland-X11 on Linux) reports `window_geometry` with `reliable: true` and that the HFB0 framebuffer is active.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-09: USB Redirection Unavailable — Missing xHCI / usbredir Socket or Handshake Failure
    // ------------------------------------------------------------------------
    const usbFailureStage = String(l4Usb?.evidence.usb_failure_stage ?? '')
    const usbUnavailable =
      !infiniHostFail &&
      !netnsOrphan &&
      Boolean(l4Usb) &&
      (l4Usb!.status === 'fail' || l4Usb!.status === 'warn') &&
      (l4Usb!.evidence.usb_sockets_present === false ||
        l4Usb!.evidence.usb_attach_ok === false ||
        l4Usb!.evidence.usb_hello_ok === false ||
        (usbFailureStage !== '' && usbFailureStage !== 'ok' && usbFailureStage !== 'skipped'))

    if (usbUnavailable && l4Usb) {
      coveredIds.add(l4Usb.id)
      rootCauses.push({
        id: 'RC-09',
        severity: l4Usb.status === 'fail' ? 'critical' : 'warning',
        title: 'USB Redirection Unavailable — Missing xHCI / usbredir Socket or Handshake Failure',
        summary:
          'The USB redirection channel could not attach to a guest usbredir Unix socket or complete the synthetic usbredir 0.7 virtual device handshake, preventing local USB peripherals from redirecting into the desktop.',
        affectedLayers: ['L4'],
        checkIds: [l4Usb.id],
        evidence: pickEvidence([l4Usb]),
        recommendedAction:
          'Confirm the desktop was launched with xHCI and usb-redir chardev sockets (`/run/infinigpu-dbus/<vm>-usb{0..3}.sock`), verify `/run/infinigpu-dbus` is shared between VMM and `infinigpu-host`, and inspect guest xHCI driver status.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-10: Audio Stream Distortion, Continuity Drop, or Playout Degradation
    // ------------------------------------------------------------------------
    const l4AudBad = Boolean(l4Aud && (l4Aud.status === 'fail' || l4Aud.status === 'warn'))
    const l2HdaBad = Boolean(l2Hda && (l2Hda.status === 'fail' || l2Hda.status === 'warn'))
    const cliAudioUnderruns = typeof l4Cli?.evidence.audio_underruns === 'number' ? l4Cli.evidence.audio_underruns : 0
    const l4CliAudioBad = Boolean(l4Cli && (l4Cli.status === 'fail' || l4Cli.status === 'warn') && cliAudioUnderruns > 5)
    const audioCorruptedOrDegraded =
      !infiniHostFail &&
      !netnsOrphan &&
      (l4AudBad || (l2HdaBad && Boolean(l4Aud)) || (l4CliAudioBad && (l4AudBad || l2HdaBad)))

    if (audioCorruptedOrDegraded) {
      const related = [l4Aud, l2Hda, l4CliAudioBad ? l4Cli : undefined].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)

      rootCauses.push({
        id: 'RC-10',
        severity: related.some(c => c.status === 'fail') ? 'critical' : 'warning',
        title: 'Audio Stream Distortion, Continuity Drop, or Playout Degradation',
        summary:
          'Streaming audio analysis detected packet-boundary waveform discontinuities, PCM frame misalignment, timestamp regressions, HAU0 ring overrun, or playout buffer underruns that cause audible clicks, distortion, or dropouts.',
        affectedLayers: uniqueLayers(related, ['L4']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l4Aud, l2Hda, l4CliAudioBad ? l4Cli : undefined]),
        recommendedAction:
          'Verify infinigpu-host SPMC HAU0 per-session read cursors (preventing multi-viewer slice stealing), PCM S16LE channel alignment, HAU0 ring headroom, and client AudioPlayoutController underrun pacing.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-11: GPU Pipeline Bottleneck Detected (L4-BNK-01)
    // ------------------------------------------------------------------------
    const gpuBottleneckDetected =
      Boolean(l4Bnk) &&
      (l4Bnk!.status === 'fail' || l4Bnk!.status === 'warn') &&
      (l4Bnk!.evidence.bottleneck_detected === true ||
        l4Bnk!.evidence.overall_rating === 'critical' ||
        l4Bnk!.evidence.overall_rating === 'bottlenecked')

    if (gpuBottleneckDetected && l4Bnk) {
      coveredIds.add(l4Bnk.id)
      const stageId = String(l4Bnk.evidence.primary_bottleneck_stage ?? 'unknown')
      const component = String(l4Bnk.evidence.primary_bottleneck_component ?? 'unknown')
      const affectedLayers: DiagnosticLayerId[] =
        stageId === 'guest_api_routing'
          ? ['L3', 'L4', 'L5']
          : stageId === 'helios_ipc_shm'
            ? ['L3', 'L4']
            : stageId === 'host_gpu_exec'
              ? ['L1', 'L3', 'L4']
              : ['L4']

      rootCauses.push({
        id: 'RC-11',
        severity: l4Bnk.status === 'fail' ? 'critical' : 'warning',
        title: `GPU Pipeline Bottleneck Detected (${component} / ${stageId})`,
        summary: l4Bnk.summary,
        affectedLayers,
        checkIds: [l4Bnk.id],
        evidence: pickEvidence([l4Bnk]),
        recommendedAction:
          l4Bnk.recommendation ||
          'Open the GPU Pipeline Bottleneck Profiler in the Diagnostics tab to inspect per-stage latency against the 16.67 ms (60 FPS) budget and resolve the highlighted component.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-12: WDDM 2.x KMD/UMD Fallback (BasicDisplay/WARP), Event 4101 TDR, or
    //        HPRS Persistent Desktop (0xFFFF_0001) Demoted to HFB0
    // ------------------------------------------------------------------------
    const wddmKmdDrv = String(l5Offline?.evidence.helios_kmd_driver ?? '').toLowerCase()
    const wddmDxdiag = String(l5Offline?.evidence.dxdiag_d3d_accel ?? '').toLowerCase()
    const wddmTdrCount = typeof l5Offline?.evidence.tdr_4101_count === 'number' ? l5Offline.evidence.tdr_4101_count : 0
    const wddmMinidumpCount = typeof l5Offline?.evidence.minidump_count === 'number' ? l5Offline.evidence.minidump_count : 0
    const wddmUmdsAllUnloaded =
      l5Offline?.evidence.unified_wddm_active === true &&
      l5Offline.evidence.umd11_loaded === false &&
      l5Offline.evidence.umd12_loaded === false &&
      l5Offline.evidence.ogl_loaded === false
    const wddmBasicDisplayFallback =
      wddmKmdDrv === 'basicdisplay.sys' ||
      wddmKmdDrv === 'basicdisplay' ||
      wddmDxdiag === 'disabled' ||
      wddmDxdiag === 'warp'
    const wddmTdrOrCrash = wddmTdrCount > 0 || wddmMinidumpCount > 0
    const wddmActiveAny = l3Wddm?.evidence.wddm_active === true || l5Offline?.evidence.unified_wddm_active === true
    const wddmHprsDemoted =
      wddmActiveAny &&
      ((typeof l4Hprs?.evidence.demote_desktop_events === 'number' && l4Hprs.evidence.demote_desktop_events > 0) ||
        (l3Wddm?.evidence.kmd_active_primary_surface_id === 0 &&
          typeof l3Wddm?.evidence.kmd_active_present_id === 'number' &&
          l3Wddm.evidence.kmd_active_present_id > 0))
    const l3WddmBad = Boolean(l3Wddm && (l3Wddm.status === 'fail' || l3Wddm.status === 'warn'))

    if (l3WddmBad || wddmBasicDisplayFallback || wddmTdrOrCrash || wddmUmdsAllUnloaded || wddmHprsDemoted) {
      const related = [l3Wddm, l5Offline, wddmHprsDemoted ? l4Hprs : undefined].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      if (l3Wddm && (l3Wddm.status === 'fail' || l3Wddm.status === 'warn')) coveredIds.add(l3Wddm.id)
      if (l5Offline && (wddmBasicDisplayFallback || wddmTdrOrCrash || wddmUmdsAllUnloaded)) coveredIds.add(l5Offline.id)
      if (l4Hprs && wddmHprsDemoted && (l4Hprs.status === 'fail' || l4Hprs.status === 'warn')) coveredIds.add(l4Hprs.id)

      const reasons: string[] = []
      if (wddmBasicDisplayFallback) reasons.push(`BasicDisplay/WARP fallback (kmd=${wddmKmdDrv || 'n/a'}, dxdiag=${wddmDxdiag || 'n/a'})`)
      if (wddmTdrCount > 0) reasons.push(`Event 4101 TDR count=${wddmTdrCount}`)
      if (wddmMinidumpCount > 0) reasons.push(`kernel minidumps=${wddmMinidumpCount}`)
      if (wddmUmdsAllUnloaded) reasons.push('no WDDM UMD loaded (D3D11/D3D12/OpenGL)')
      if (wddmHprsDemoted) reasons.push('HPRS persistent desktop (0xFFFF_0001) demoted to HFB0')
      if (l3WddmBad && reasons.length === 0) reasons.push('HostStatusBlock CL3 KMD scanout/VSync anomaly')

      const isCritical =
        wddmBasicDisplayFallback ||
        wddmTdrOrCrash ||
        l3Wddm?.status === 'fail' ||
        wddmHprsDemoted

      rootCauses.push({
        id: 'RC-12',
        severity: isCritical ? 'critical' : 'warning',
        title: `WDDM 2.x KMD/UMD Degradation (${reasons.join('; ')})`,
        summary:
          'Helios WDDM 2.x graphics pipeline reported a driver fallback to BasicDisplay/WARP, a Windows Display TDR (Event ID 4101) or kernel minidump, unloaded user-mode drivers, or HPRS persistent desktop scanout demotion to HFB0.',
        affectedLayers: uniqueLayers(related, ['L3', 'L4', 'L5']),
        checkIds: related.length > 0 ? related.map(c => c.id) : ['L3-WDDM-01'],
        evidence: pickEvidence([l3Wddm, l5Offline, l4Hprs]),
        recommendedAction:
          'Inspect PCI 4859:0201 `helios_kmd.sys` PnP status, `UmdAllowList` registry entries (`helios_umd11`/`12`/`ogl`), Windows Event Log Display Event ID 4101, `C:\\Windows\\Minidump`, and `/run/hyperion/<vm>.helios-irq.sock` + HPRS `0xFFFF_0001` persistent scanout.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-13: Default Guest GPU Acceleration Inactive / Software Fallback (L5-GPU-01)
    // ------------------------------------------------------------------------
    const l5GpuBad = Boolean(l5Gpu && (l5Gpu.status === 'fail' || l5Gpu.status === 'warn'))
    if (l5GpuBad && l5Gpu) {
      coveredIds.add(l5Gpu.id)
      const guestOs = String(l5Gpu.evidence.guest_os ?? '').toLowerCase()
      const mode = String(l5Gpu.evidence.gpu_accel_mode ?? 'unavailable')
      const swFallback = l5Gpu.evidence.gpu_accel_software_fallback === true
      const allowlistRestrict = l5Gpu.evidence.wddm_allowlist_restricting_defaults === true
      const isWinGuest = guestOs === 'windows'

      const recommendedAction = isWinGuest
        ? allowlistRestrict
          ? 'Clear `HKLM\\SOFTWARE\\Infinibay\\Helios\\UmdAllowList` (or re-run `install-helios-guest.ps1 -WddmMode` without `-UmdAllowList`) so DWM and browsers use hardware acceleration by default.'
          : 'Switch the VM to WDDM 2.x mode (`gpuDriverMode: "helios-wddm"`), run `install-helios-guest.ps1 -WddmMode` to install & sign `helios_kmd.sys` + all 6 UMD DLLs, and clear `UmdAllowList`.'
        : 'Re-run `install-helios-guest.sh` inside the Linux guest to configure default Mesa Zink (`GALLIUM_DRIVER=zink`, `LIBGL_KOPPER_DRI2=1`, without `MESA_LOADER_DRIVER_OVERRIDE=zink`), Helios Vulkan ICD, and Firefox/Chromium/Brave GPU policies, then re-log into the desktop session.'

      rootCauses.push({
        id: 'RC-13',
        severity: l5Gpu.status === 'fail' || swFallback ? 'critical' : 'warning',
        title: swFallback
          ? `Default Guest GPU Acceleration Inactive — Software Fallback (${mode})`
          : `Default Guest GPU Acceleration Incomplete (${mode})`,
        summary: l5Gpu.summary,
        affectedLayers: ['L3', 'L5'],
        checkIds: [l5Gpu.id],
        evidence: pickEvidence([l5Gpu]),
        recommendedAction,
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-14: Helios SHM Queue Quarantined, Stalled, or Context Pool Exhausted (Q0..Q15)
    // ------------------------------------------------------------------------
    const faultedMask = typeof l3Shm?.evidence.faulted_queues_mask === 'number' ? l3Shm.evidence.faulted_queues_mask : 0
    const quarantinedQueues = String(l3Shm?.evidence.quarantined_queues ?? '')
    const faultedQueueCount =
      typeof l3Shm?.evidence.faulted_queue_count === 'number'
        ? l3Shm.evidence.faulted_queue_count
        : typeof l3Shm?.evidence.quarantined_queue_count === 'number'
          ? l3Shm.evidence.quarantined_queue_count
          : (quarantinedQueues ? quarantinedQueues.split(',').filter(Boolean).length : 0)
    const stuckQueues = String(l3Shm?.evidence.stuck_queues ?? '')
    const stuckQueueCount = typeof l3Shm?.evidence.stuck_queue_count === 'number' ? l3Shm.evidence.stuck_queue_count : 0
    const contextPoolExhausted = l3Shm?.evidence.context_pool_exhausted === true
    const nonQ0Stuck = stuckQueueCount > 0 && !(stuckQueueCount === 1 && stuckQueues === '0')
    if (l3Shm && (faultedMask !== 0 || nonQ0Stuck || contextPoolExhausted)) {
      coveredIds.add(l3Shm.id)
      const parts: string[] = []
      if (contextPoolExhausted) {
        parts.push(`context pool exhausted (${String(l3Shm.evidence.active_contexts ?? '?')}/${String(l3Shm.evidence.max_contexts ?? '?')}, rejections=${String(l3Shm.evidence.context_cap_rejections ?? 0)})`)
      }
      if (faultedMask !== 0) parts.push(`quarantined queues=[${quarantinedQueues || `mask=${faultedMask}`}]`)
      if (stuckQueueCount > 0) parts.push(`stalled queues=[${stuckQueues}]`)
      const rc14Evidence: EvidenceMap = {
        ...(faultedMask !== 0 ? { faulted_queues_mask: faultedMask, faulted_queue_count: faultedQueueCount } : {}),
        ...(quarantinedQueues ? { quarantined_queues: quarantinedQueues } : {}),
        ...(stuckQueueCount > 0 ? { stuck_queue_count: stuckQueueCount, stuck_queues: stuckQueues } : {}),
        ...(contextPoolExhausted
          ? {
              context_pool_exhausted: true,
              active_contexts: l3Shm.evidence.active_contexts ?? -1,
              max_contexts: l3Shm.evidence.max_contexts ?? -1,
              context_cap_rejections: l3Shm.evidence.context_cap_rejections ?? 0
            }
          : {}),
        ...pickEvidence([l3Shm], 8)
      }
      rootCauses.push({
        id: 'RC-14',
        severity: 'critical',
        title: `Helios SHM Queue Quarantined, Stalled, or Context Exhausted (${parts.join('; ')})`,
        summary: contextPoolExhausted
          ? 'The Helios host VM context table reached its maximum capacity (leaked across guest soft reboots or terminated processes), causing new D3D11/DWM/Vulkan sessions to fail with HandleCapExceeded and render black screens.'
          : 'One or more Helios SHM queues (Q0..Q15) were quarantined by helios-host (e.g. BulkArena H2G/G2H packet spill overflow or guest driver mismatch) or stalled with unconsumed command bytes, causing blank browser windows, Explorer/DWM crashes, or frozen 3D submissions on those queues.',
        affectedLayers: ['L3'],
        checkIds: [l3Shm.id],
        evidence: rc14Evidence,
        recommendedAction: contextPoolExhausted
          ? 'Ensure `helios-host` and `helios_kmd.sys` include 512-context capacity, Q0 delegated process-exit queue reclamation, and full-session soft-reboot reset (`RECLAIM_ALL_VM_QUEUES_ID`), then reboot the guest.'
          : 'Inspect `docker logs infinibay-helios-host` for `quarantining q=` / `BulkArena` errors, verify guest UMD bulk I/O chunking fits within H2G arena headroom (<= 256 KiB), and ensure helios-host clears `faulted_queues_mask` on guest renegotiation.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-15: All-Black Live Desktop Frame / Zero-Draw WDDM Pipeline
    // ------------------------------------------------------------------------
    const allBlackFrame = l6Thumb?.evidence.all_black_frame === true
    const zeroDrawWddm = l3Wddm?.evidence.zero_draw_wddm_present === true
    if (allBlackFrame || zeroDrawWddm) {
      const related = [l6Thumb, l3Wddm, l3Shm].filter(
        (c): c is DiagnosticCheckResult => Boolean(c && (c.status === 'fail' || c.status === 'warn'))
      )
      for (const c of related) coveredIds.add(c.id)
      const isCritical = (allBlackFrame && (zeroDrawWddm || faultedMask !== 0 || nonQ0Stuck || contextPoolExhausted)) || (allBlackFrame && l3Wddm?.status === 'fail')
      const reasons: string[] = []
      if (allBlackFrame) {
        reasons.push(`all-black live frame (mean_luma=${String(l6Thumb?.evidence.frame_mean_luma ?? 0)}, non_black=${String(l6Thumb?.evidence.frame_non_black_pct ?? 0)}%)`)
      }
      if (zeroDrawWddm) {
        reasons.push(`WDDM presents=${String(l3Wddm?.evidence.wddm_presents_executed ?? 0)} with draws=0`)
      }
      rootCauses.push({
        id: 'RC-15',
        severity: isCritical ? 'critical' : 'warning',
        title: `Black-Screen / Zero-Draw Live Desktop Pipeline (${reasons.join('; ')})`,
        summary:
          'The live desktop capture returned an all-black frame or WDDM is presenting frames with zero host GPU draws executed, indicating a silent UMD11 draw/shader/swizzle failure, quarantined SHM queue, or blank HPRS scanout surface.',
        affectedLayers: uniqueLayers(related, ['L3', 'L6']),
        checkIds: related.length > 0 ? related.map(c => c.id) : [allBlackFrame ? 'L6-IGPU-03' : 'L3-WDDM-01'],
        evidence: pickEvidence([l6Thumb, l3Wddm, l3Shm]),
        recommendedAction:
          'Check `L3-SHM-01` for quarantined queues, `L3-WDDM-01` for `draws_executed`/`shaders_created` counts, and verify `helios_umd11.dll` + `infinigpu-host` CUDA HPRS readback.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-16: High Guest D3D11 SHM RPC Latency / DWM Present Stall (Bug G1)
    // ------------------------------------------------------------------------
    const d3d11RpcFlushMs = typeof l5Gpu?.evidence.d3d11_rpc_flush_ms === 'number'
      ? l5Gpu.evidence.d3d11_rpc_flush_ms
      : null
    if (d3d11RpcFlushMs !== null && d3d11RpcFlushMs > 5) {
      if (l5Gpu) coveredIds.add(l5Gpu.id)
      const isCritical = d3d11RpcFlushMs >= 15
      rootCauses.push({
        id: 'RC-16',
        severity: isCritical ? 'critical' : 'warning',
        title: `Guest D3D11 SHM RPC Stall / Low FPS (${d3d11RpcFlushMs} ms/flush)`,
        summary:
          `Guest D3D11 Clear+Flush SHM RPC latency measured ${d3d11RpcFlushMs} ms (healthy < 2 ms). This causes DWM composition and Present(1,0) to stall down to 1–15 FPS when guest UMD wait loops fall into Win32 15.6 ms Sleep(1) ticks.`,
        affectedLayers: ['L5', 'L3'],
        checkIds: ['L5-GPU-01'],
        evidence: pickEvidence([l5Gpu, l3Shm]),
        recommendedAction:
          'Update guest `helios_umd11.dll` and `helios_umd11_32.dll` (built with QPC-bounded adaptive SHM wait backoff in `helios-client-core`) and reboot the Windows guest so `dwm.exe` reloads the updated UMD.',
        suppressedCascadeIds: []
      })
    }

    // ------------------------------------------------------------------------
    // RC-17: Anomalous Sustained Stream Bitrate / Encoder VBV Overshoot
    // ------------------------------------------------------------------------
    const abrBitrateMbps = typeof l4Abr?.evidence.stream_bitrate_mbps === 'number'
      ? l4Abr.evidence.stream_bitrate_mbps
      : (typeof l4Bnk?.evidence.measured_bitrate_mbps === 'number' ? l4Bnk.evidence.measured_bitrate_mbps : null)
    const abrWidth = typeof l4Abr?.evidence.stream_width === 'number' ? l4Abr.evidence.stream_width : 0
    const abrHeight = typeof l4Abr?.evidence.stream_height === 'number' ? l4Abr.evidence.stream_height : 0
    const abrIs1080pOrLower = abrWidth > 0 && abrHeight > 0 && (abrWidth * abrHeight) <= 1920 * 1080
    const abrThresholdMbps = typeof l4Abr?.evidence.bitrate_threshold_mbps === 'number'
      ? l4Abr.evidence.bitrate_threshold_mbps
      : (abrIs1080pOrLower ? 35 : 55)
    const bitrateOvershoot =
      l4Abr?.evidence.bitrate_overshoot === true ||
      (abrBitrateMbps !== null && abrBitrateMbps > abrThresholdMbps)

    if (bitrateOvershoot && abrBitrateMbps !== null) {
      if (l4Abr) coveredIds.add(l4Abr.id)
      const resTag = abrWidth > 0 && abrHeight > 0 ? ` at ${abrWidth}x${abrHeight}` : ''
      const rc17Evidence: EvidenceMap = {
        stream_bitrate_mbps: abrBitrateMbps,
        bitrate_threshold_mbps: abrThresholdMbps,
        bitrate_overshoot: true,
        ...(abrWidth > 0 && abrHeight > 0 ? { stream_width: abrWidth, stream_height: abrHeight } : {}),
        ...(typeof l4Abr?.evidence.encoder_backend === 'string' ? { encoder_backend: l4Abr.evidence.encoder_backend } : {})
      }

      rootCauses.push({
        id: 'RC-17',
        severity: 'warning',
        title: `Anomalous Sustained Stream Bitrate / Encoder VBV Overshoot (${abrBitrateMbps} Mbps > ${abrThresholdMbps} Mbps${resTag})`,
        summary:
          `Sustained video stream bitrate reached ${abrBitrateMbps} Mbps (exceeding the ${abrThresholdMbps} Mbps envelope${resTag}), indicating unbounded encoder VBV/ABR rate control that can saturate network links, increase decode latency, and cause frame drops.`,
        affectedLayers: ['L4'],
        checkIds: [l4Abr ? l4Abr.id : 'L4-BNK-01'],
        evidence: rc17Evidence,
        recommendedAction:
          'Verify infinigpu-host encoder VBV buffer size, maxBitRate, and ABR rate-control enforcement across hardware backends (NVENC / AMD VCN VA-API / Intel QSV VA-API) and confirm rate-control caps are applied after dynamic reconfigure.',
        suppressedCascadeIds: []
      })
    }

    // Sort root causes: critical first, then warning, then info, then by RC id
    const sevRank: Record<string, number> = { critical: 0, warning: 1, info: 2 }
    rootCauses.sort((a, b) => {
      const diff = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9)
      return diff !== 0 ? diff : a.id.localeCompare(b.id)
    })

    // Surface all remaining standalone fail/warn checks not covered by an RC-* rule or suppressed cascade
    const standaloneFindings = checks
      .filter(c => (c.status === 'fail' || c.status === 'warn') && !coveredIds.has(c.id) && !suppressedIds.has(c.id))
      .sort((a, b) => {
        const statusRank = (a.status === 'fail' ? 0 : 1) - (b.status === 'fail' ? 0 : 1)
        return statusRank !== 0 ? statusRank : a.id.localeCompare(b.id)
      })

    return {
      rootCauses,
      standaloneFindings,
      suppressedCheckIds: Array.from(suppressedIds).sort()
    }
  }
}
