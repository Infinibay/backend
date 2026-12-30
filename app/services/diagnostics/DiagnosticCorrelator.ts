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
 * Deterministic cross-layer Root-Cause Correlation Engine (`RC-01..RC-08`).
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
    const l3Health = getById(checks, 'L3-HOST-01')
    const l3Shm = getById(checks, 'L3-SHM-01')
    const l3Sync = getById(checks, 'L3-SYNC-01')
    const l3Vram = getById(checks, 'L3-VRAM-01')
    const l4Health = getById(checks, 'L4-HOST-01')
    const l4Enc = getById(checks, 'L4-ENC-01')
    const l4EncProbe = getById(checks, 'L4-ENC-02')
    const l4Ver = getById(checks, 'L4-VER-01')
    const l4Probe = getById(checks, 'L4-PROBE-01')
    const l4Cli = getById(checks, 'L4-CLI-01')
    const l5Hyperbus = getById(checks, 'L5-HB-01')
    const l5Agent = getById(checks, 'L5-AGT-01')
    const l5Geom = getById(checks, 'L5-GEOM-01')
    const l5Offline = getById(checks, 'L5-OFFLINE-01')
    const l6Preview = getById(checks, 'L6-PRV-01')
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
    const vsockStuck =
      (l2Vsock?.status === 'fail' &&
        (l2Vsock.evidence.vsock_driver_ok === false || (vsockStatusHex !== '' && vsockStatusHex !== '0X0F'))) ||
      offlineVsockBroken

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
        title: `virtio-vsock atascado antes de 0x0F (${vsockStatusHex || 'viosock/WSP fallido'}) — HyperBus caído`,
        summary:
          'El dispositivo PCI virtio-vsock del guest (o VirtioSocketWSP en Windows) no alcanzó DRIVER_OK (0x0F), impidiendo que Infiniservice establezca la sesión HyperBus y dejando sin telemetría de ventanas a las tarjetas de privacidad.',
        affectedLayers: uniqueLayers(related, ['L2', 'L5', 'L6']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l2Vsock, l5Offline, l5Hyperbus, l5Agent]),
        recommendedAction:
          'En Windows 11, verificar el servicio VirtioSocketWSP, configurar dependencia `sc config Infiniservice depend= VirtioSocketWSP`, revisar MSI-X shared vector 0 (MessageNumberLimit=1) y confirmar que viosock.sys complete la transición 0x0B -> 0x0F.',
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
      if (heliosDown) reasonParts.push('helios-host (:9454) inalcanzable')
      if (stickyLost) reasonParts.push('sticky_device_lost activo')
      if (shmBadHandshake) reasonParts.push(`handshake SHM incompleto (host_state=${shmHostState}, guest_state=${shmGuestState})`)
      if (q0Stuck) reasonParts.push('cola Q0 cmd con backlog atascado (head != tail)')
      if (syncStall) reasonParts.push('sync_slots WSI/DXVK atascados o en valor impar')

      rootCauses.push({
        id: 'RC-02',
        severity: 'critical',
        title: `Bloqueo o degradación en Helios vGPU SHM / WSI (${reasonParts.join('; ')})`,
        summary:
          'Se detectó un fallo en el plano de datos Helios vGPU (superblock SHM, cola Q0 o tabla sync_slots de HostStatusBlock en 0x1100), lo cual explica congelamientos de renderizado 3D/DXVK o pérdida de frames presentados.',
        affectedLayers: uniqueLayers(related, ['L3']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l3Shm, l3Sync, l3Health]),
        recommendedAction:
          'Inspeccionar el estado de helios-host (`docker logs infinibay-helios-host`), verificar `sticky_device_lost` / `sync_slots` en `/dev/shm/helios/<vm>.shm` y confirmar que el ICD guest y helios-host comparten el mismo `session_epoch` y avance de `encode_done_val`.',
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
        title: 'InfiniGPU Host inaccesible o namespace de red `service:backend` huérfano (:9443/:9444)',
        summary:
          'infinigpu-host no responde en loopback (:9444/:9443) o divergió su netns respecto a infinibay-backend, provocando resets TCP (ECONNRESET) y bloqueando streaming y vistas previas.',
        affectedLayers: uniqueLayers(related, ['L1', 'L4']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l1Net, l4Health, l4Probe]),
        recommendedAction:
          'Recrear los sidecars sin reiniciar backend de forma aislada: `docker compose up -d --no-deps --force-recreate infinigpu-host helios-host` (o `./dev.sh restart`).',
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
        title: 'Incompatibilidad de versión/protocolo entre infinigpu-client e infinigpu-host',
        summary:
          'Se detectó un desajuste de versión de protocolo (código de salida 3, snapshot de cliente o paridad entre daemons) entre el cliente nativo y el daemon infinigpu-host.',
        affectedLayers: uniqueLayers(related, ['L4']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l4Ver, l4Probe, l4Cli, l6Ops]),
        recommendedAction:
          'Alinear las versiones de `infinigpu-host` e `infinigpu-client` recompilando y desplegando ambos desde el mismo commit (`./dev.sh build`).',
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
        title: 'Codificador de video por hardware degradado (NVENC/VA-API en fallback por software)',
        summary:
          'infinigpu-host no dispone de codificación por hardware activa (NVENC/VA-API) o falló la sonda activa del pipeline de video, incrementando latencia y uso de CPU.',
        affectedLayers: ['L4'],
        checkIds: related.map(c => c.id),
        evidence: pickEvidence(related),
        recommendedAction:
          'Verificar librerías NVIDIA staged (`./infinigpu/scripts/stage-nvidia-egl.sh`), permisos de `/dev/dri/renderD*` y drivers VA-API (`mesa-va-drivers` / `intel-media-va-driver-non-free`).',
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
        title: 'Agente del guest (Infiniservice / HeliosGuestAgent) desconectado',
        summary:
          'El transporte VMM está sano (o no es el cuello de botella), pero Infiniservice no mantiene una conexión HyperBus activa con el backend.',
        affectedLayers: uniqueLayers(related, ['L5']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l5Hyperbus, l5Agent, l2Vsock]),
        recommendedAction:
          'Verificar dentro del guest que el servicio `Infiniservice` / `infiniservice` y `HeliosGuestAgent` estén en ejecución y que `hyperbus-bridge` esté activo en el host.',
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
        title: 'Presión o agotamiento de cuota VRAM de GPU',
        summary:
          'El uso de VRAM del escritorio alcanzó el umbral soft/hard configurado en el ledger de Helios/InfiniGPU, lo que puede provocar degradación de rendimiento o fallos de asignación.',
        affectedLayers: uniqueLayers(related, ['L3']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l3Vram, l3Shm]),
        recommendedAction:
          'Incrementar `gpuVramMaxMb` en la configuración del escritorio o reducir la concurrencia de escritorios 3D activos en la misma GPU.',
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
        title: 'Pipeline de vistas previas / tarjetas de privacidad sin geometría de ventanas',
        summary:
          'No se dispone de snapshot reciente de `window_geometry` o el endpoint de miniaturas no está listo, provocando fallback a blur completo o ausencia de vista previa.',
        affectedLayers: uniqueLayers(related, ['L5', 'L6']),
        checkIds: related.map(c => c.id),
        evidence: pickEvidence([l5Geom, l6Preview]),
        recommendedAction:
          'Verificar que el helper de geometría de ventanas en sesión de usuario (Session-1 en Windows / Wayland-X11 en Linux) envíe `window_geometry` con `reliable: true` y que el framebuffer HFB0 esté activo.',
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
