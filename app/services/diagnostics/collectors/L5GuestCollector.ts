import { getVirtioSocketWatcherServiceOrNull } from '@services/VirtioSocketWatcherService'
import type { ServiceInfo } from '@services/socket-watcher/types'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

const ALLOWLISTED_GUEST_SERVICES = new Set([
  'infiniservice',
  'virtiosocketwsp',
  'heliosguestagent',
  'helios-guest-agent',
  'helios_shm',
  'helios_vga',
  'viosock'
])

export async function collectL5Guest (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []
  const isRunning = vm.status.toLowerCase() === 'running'
  const isWindows = /win/i.test(vm.os)
  const watcher = getVirtioSocketWatcherServiceOrNull()

  // 1. L5-HB-01: HyperBus / VirtioSocketWatcher connection & keepalive health
  const isConnected = watcher ? watcher.isVmConnected(vm.vmId) : false
  {
    const t0 = Date.now()
    if (!isRunning) {
      checks.push({
        id: 'L5-HB-01',
        layer: 'L5',
        title: 'HyperBus / Infiniservice Agent Connection',
        status: 'skip',
        severity: 'info',
        summary: `VM en estado '${vm.status}'; conexión de agente omitida.`,
        evidence: { vm_running: false, connected: false },
        durationMs: Date.now() - t0
      })
    } else if (!watcher) {
      checks.push({
        id: 'L5-HB-01',
        layer: 'L5',
        title: 'HyperBus / Infiniservice Agent Connection',
        status: 'warn',
        severity: 'warning',
        summary: 'VirtioSocketWatcherService no inicializado en este proceso backend.',
        evidence: { watcher_initialized: false, connected: false },
        durationMs: Date.now() - t0
      })
    } else {
      const details = watcher.getConnectionDetails(vm.vmId)
      const keepAlive = watcher.getKeepAliveMetrics(vm.vmId)
      const clockOffsetMs = watcher.getVmClockOffset(vm.vmId)
      const errorCount = Number(details?.errorCount ?? 0)
      const lastMsgAgeMs = details?.lastMessageTime
        ? Math.max(0, Date.now() - details.lastMessageTime.getTime())
        : -1
      const avgRttMs = keepAlive && typeof keepAlive.averageRtt === 'number' ? Math.round(keepAlive.averageRtt) : -1

      checks.push({
        id: 'L5-HB-01',
        layer: 'L5',
        title: 'HyperBus / Infiniservice Agent Connection',
        status: isConnected ? 'pass' : 'fail',
        severity: isConnected ? 'info' : 'critical',
        summary: isConnected
          ? `Agente conectado por HyperBus (RTT medio=${avgRttMs >= 0 ? `${avgRttMs} ms` : 'n/d'}, errores=${errorCount}).`
          : `Infiniservice no está conectado al backend (errores=${errorCount}).`,
        evidence: {
          watcher_initialized: true,
          connected: isConnected,
          last_message_age_ms: lastMsgAgeMs,
          error_count: errorCount,
          avg_rtt_ms: avgRttMs,
          clock_offset_ms: typeof clockOffsetMs === 'number' ? Math.round(clockOffsetMs) : 0
        },
        recommendation: !isConnected
          ? 'Verificar transporte virtio-vsock (L2-VSOCK-01), servicio Infiniservice en el guest y hyperbus-bridge en el host.'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 2. L5-GEOM-01: Window Geometry Cache (Harbor Privacy Cards — ZERO titles/icons!)
  {
    const t0 = Date.now()
    if (!isRunning || !watcher) {
      checks.push({
        id: 'L5-GEOM-01',
        layer: 'L5',
        title: 'Guest Window Geometry Telemetry (Privacy Cards)',
        status: 'skip',
        severity: 'info',
        summary: 'Telemetría de geometría omitida (VM detenida o watcher no inicializado).',
        evidence: { geom_cache_present: false },
        durationMs: Date.now() - t0
      })
    } else {
      const geom = watcher.getWindowGeometry(vm.vmId, 90_000)
      const present = Boolean(geom)
      const reliable = Boolean(geom?.reliable)
      const rectCount = Array.isArray(geom?.rects) ? geom.rects.length : 0
      const source = String(geom?.source ?? 'none')

      // Never emit window titles or base64 icons — only safe counts and booleans!
      const status = !present
        ? (isConnected ? 'warn' : 'fail')
        : reliable
          ? 'pass'
          : 'warn'

      checks.push({
        id: 'L5-GEOM-01',
        layer: 'L5',
        title: 'Guest Window Geometry Telemetry (Privacy Cards)',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: present
          ? `Geometría activa (reliable=${reliable}, rects=${rectCount}, source=${source}).`
          : 'Sin snapshot reciente de window_geometry; las vistas previas caerán a blur completo.',
        evidence: {
          geom_cache_present: present,
          geom_reliable: reliable,
          rect_count: rectCount,
          screen_width: Number(geom?.screen_width ?? 0),
          screen_height: Number(geom?.screen_height ?? 0),
          source_enum: source
        },
        recommendation:
          status !== 'pass'
            ? 'Verificar que el helper de sesión de usuario (Session-1 en Windows / Wayland-X11 en Linux) reporte window_geometry.'
            : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 3. L5-AGT-01: Safe Read-Only Guest Service Probe (bounded 4s timeout, allowlisted services ONLY!)
  if (options.includeGuestProbe && isRunning) {
    const t0 = Date.now()
    if (!watcher || !isConnected) {
      checks.push({
        id: 'L5-AGT-01',
        layer: 'L5',
        title: 'Guest Critical Services Probe (Infiniservice / HeliosGuestAgent)',
        status: 'fail',
        severity: 'critical',
        summary: 'Sonda en el guest omitida/fallida porque HyperBus no está conectado.',
        evidence: { guest_reachable: false, guest_os_windows: isWindows },
        durationMs: Date.now() - t0
      })
    } else {
      try {
        const resp = await watcher.sendSafeCommand(vm.vmId, { action: 'ServiceList' }, 4000)
        const rawServices = Array.isArray(resp.data) ? (resp.data as ServiceInfo[]) : []
        const found: Record<string, string> = {}
        for (const svc of rawServices) {
          const nameLower = String(svc?.name ?? '').trim().toLowerCase()
          if (ALLOWLISTED_GUEST_SERVICES.has(nameLower)) {
            found[nameLower] = String(svc.status ?? 'unknown').toLowerCase()
          }
        }

        const infiniOk = /run|active|start/i.test(found.infiniservice ?? '')
        const wspOk = !isWindows || !found.virtiosocketwsp || /run|active|start/i.test(found.virtiosocketwsp)
        const heliosSvcState = found.heliosguestagent ?? found['helios-guest-agent'] ?? 'not_reported'
        const heliosExpected = (vm.configuration?.gpuMode ?? 'none').toLowerCase() === 'shared'
        const heliosOk = !heliosExpected || heliosSvcState === 'not_reported' || /run|active|start/i.test(heliosSvcState)

        const status = !resp.success || !wspOk ? 'fail' : (!infiniOk || !heliosOk ? 'warn' : 'pass')

        checks.push({
          id: 'L5-AGT-01',
          layer: 'L5',
          title: 'Guest Critical Services Probe (Infiniservice / HeliosGuestAgent)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: resp.success
            ? `Sonda de servicios completada (infiniservice=${found.infiniservice ?? 'n/d'}, helios_agent=${heliosSvcState}${isWindows ? `, wsp=${found.virtiosocketwsp ?? 'n/d'}` : ''}).`
            : 'La consulta segura ServiceList al guest devolvió error.',
          evidence: {
            guest_reachable: true,
            probe_success: Boolean(resp.success),
            guest_os_windows: isWindows,
            infiniservice_state: found.infiniservice ?? 'not_reported',
            helios_agent_state: heliosSvcState,
            wsp_service_state: isWindows ? (found.virtiosocketwsp ?? 'not_reported') : 'n/a',
            allowlisted_services_matched: Object.keys(found).length
          },
          recommendation:
            status !== 'pass'
              ? 'Verificar el estado de los servicios Infiniservice, VirtioSocketWSP y HeliosGuestAgent dentro del guest.'
              : undefined,
          durationMs: Date.now() - t0
        })
      } catch (err) {
        checks.push({
          id: 'L5-AGT-01',
          layer: 'L5',
          title: 'Guest Critical Services Probe (Infiniservice / HeliosGuestAgent)',
          status: 'warn',
          severity: 'warning',
          summary: `Timeout o error consultando ServiceList en el guest (${err instanceof Error ? err.message : 'timeout'}).`,
          evidence: {
            guest_reachable: true,
            probe_success: false,
            guest_os_windows: isWindows
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 4. L5-OFFLINE-01: Tier 3 Offline Guest Diag Merge (uploaded via POST /vms/:id/offline-guest-diag, 15-min TTL)
  {
    const t0 = Date.now()
    const offline = options.offlineGuestDiag
    if (!offline) {
      checks.push({
        id: 'L5-OFFLINE-01',
        layer: 'L5',
        title: 'Tier 3 Offline Guest Diagnostic Report Merge',
        status: 'skip',
        severity: 'info',
        summary: 'No se cargó reporte offline del guest (Tier 3) en los últimos 15 minutos.',
        evidence: { offline_diag_present: false },
        durationMs: Date.now() - t0
      })
    } else {
      const c = offline.checks
      const expectsGpu = (vm.configuration?.gpuMode ?? 'none').toLowerCase() === 'shared'
      const offlineIsWin = /win/i.test(offline.os) || isWindows

      const viosockErr = typeof c.viosock_pnp_err === 'number' ? c.viosock_pnp_err : 0
      const wspState = typeof c.wsp_service_state === 'string' ? c.wsp_service_state.toLowerCase() : ''
      const infiniState = typeof c.infiniservice_state === 'string' ? c.infiniservice_state.toLowerCase() : ''
      const dependsOnWsp = c.infiniservice_depends_on_wsp
      const shmDriver = typeof c.helios_shm_driver === 'string' ? c.helios_shm_driver.toLowerCase() : ''
      const vgaHz = typeof c.helios_vga_hz === 'number' ? c.helios_vga_hz : 0
      const khronosOk = c.khronos_reg_ok
      const dxvkPresent = c.dxvk_present
      const hvciEnabled = c.hvci_enabled === true

      const viosockFail = viosockErr > 0
      const wspFail = offlineIsWin && wspState !== '' && !/run|active|start/i.test(wspState)
      const infiniFail = infiniState !== '' && !/run|active|start/i.test(infiniState)
      const gpuCriticalFail =
        expectsGpu &&
        (khronosOk === false || shmDriver === 'missing' || c.helios_shm_loaded === false)

      const isFail = viosockFail || wspFail || infiniFail || gpuCriticalFail
      const isWarn =
        !isFail &&
        (dependsOnWsp === false ||
          shmDriver === 'ivshmem.sys' ||
          hvciEnabled ||
          (expectsGpu && offlineIsWin && dxvkPresent === false) ||
          (expectsGpu && vgaHz > 0 && vgaHz < 60))

      const status = isFail ? 'fail' : isWarn ? 'warn' : 'pass'
      const issueTags: string[] = []
      if (viosockFail) issueTags.push(`viosock_pnp_err=${viosockErr}`)
      if (wspFail) issueTags.push(`wsp=${wspState}`)
      if (infiniFail) issueTags.push(`infiniservice=${infiniState}`)
      if (dependsOnWsp === false) issueTags.push('infiniservice_depends_on_wsp=false')
      if (shmDriver === 'ivshmem.sys' || shmDriver === 'missing') issueTags.push(`helios_shm_driver=${shmDriver}`)
      if (khronosOk === false) issueTags.push('khronos_reg_ok=false')
      if (hvciEnabled) issueTags.push('hvci_enabled=true')

      checks.push({
        id: 'L5-OFFLINE-01',
        layer: 'L5',
        title: 'Tier 3 Offline Guest Diagnostic Report Merge',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: status === 'pass'
          ? `Reporte offline Tier 3 (${offline.os}) fusionado sin anomalías (${offline.checksCount} campos verificados).`
          : `Reporte offline Tier 3 (${offline.os}) detectó anomalías en el guest: ${issueTags.join(', ') || 'revisar evidencia'}.`,
        evidence: {
          offline_diag_present: true,
          offline_os: offline.os,
          offline_os_version: offline.osVersion,
          offline_checks_count: offline.checksCount,
          ...c
        },
        recommendation: status !== 'pass'
          ? 'Corregir los drivers/servicios reportados por el script offline (VirtioSocketWSP, dependencia Infiniservice, helios_shm.sys, registro Khronos Vulkan).'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  return checks
}
