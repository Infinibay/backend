import { getVirtioSocketWatcherServiceOrNull } from '@services/VirtioSocketWatcherService'
import type { ServiceInfo } from '@services/socket-watcher/types'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

const ALLOWLISTED_GUEST_SERVICES = new Set([
  'infiniservice',
  'virtiosocketwsp',
  'heliosguestagent',
  'helios-guest-agent',
  'helios_shm',
  'helios_kmd',
  'helios_vga',
  'viosock'
])

export async function collectL5Guest (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {},
  watcherOverride?: ReturnType<typeof getVirtioSocketWatcherServiceOrNull>
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []
  const isRunning = vm.status.toLowerCase() === 'running'
  const isWindows = /win/i.test(vm.os)
  const watcher = watcherOverride !== undefined ? watcherOverride : getVirtioSocketWatcherServiceOrNull()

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
        summary: `VM is in '${vm.status}' state; guest agent connection check skipped.`,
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
        summary: 'VirtioSocketWatcherService is not initialized in this backend process.',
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
          ? `Guest agent connected over HyperBus (avg RTT=${avgRttMs >= 0 ? `${avgRttMs} ms` : 'n/a'}, errors=${errorCount}).`
          : `Infiniservice is not connected to backend (errors=${errorCount}).`,
        evidence: {
          watcher_initialized: true,
          connected: isConnected,
          last_message_age_ms: lastMsgAgeMs,
          error_count: errorCount,
          avg_rtt_ms: avgRttMs,
          clock_offset_ms: typeof clockOffsetMs === 'number' ? Math.round(clockOffsetMs) : 0
        },
        recommendation: !isConnected
          ? 'Check virtio-vsock transport (L2-VSOCK-01), the Infiniservice guest service, and hyperbus-bridge on the host.'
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
        summary: 'Window geometry telemetry skipped (VM stopped or watcher not initialized).',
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
          ? `Window geometry active (reliable=${reliable}, rects=${rectCount}, source=${source}).`
          : 'No recent window_geometry snapshot; desktop previews will fall back to full blur.',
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
            ? 'Verify that the user-session helper (Session-1 on Windows / Wayland-X11 on Linux) reports window_geometry.'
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
        summary: 'Guest service probe skipped/failed because HyperBus is not connected.',
        evidence: { guest_reachable: false, guest_os_windows: isWindows },
        durationMs: Date.now() - t0
      })
    } else {
      try {
        const resp = await watcher.sendSafeCommand(vm.vmId, { action: 'ServiceList' }, 4000)
        const rawServices = Array.isArray(resp.data) ? (resp.data as Array<Record<string, unknown>>) : []
        const normalizeServiceStatus = (raw: unknown): string => {
          // Windows PowerShell `Get-Service | ConvertTo-Json` serializes ServiceControllerStatus
          // as integer enum (1=Stopped, 2=StartPending, 3=StopPending, 4=Running, 5=ContinuePending,
          // 6=PausePending, 7=Paused).
          if (typeof raw === 'number') {
            const winMap: Record<number, string> = {
              1: 'stopped',
              2: 'start_pending',
              3: 'stop_pending',
              4: 'running',
              5: 'continue_pending',
              6: 'pause_pending',
              7: 'paused'
            }
            return winMap[raw] ?? `code_${raw}`
          }
          return String(raw ?? 'unknown').trim().toLowerCase()
        }
        const found: Record<string, string> = {}
        for (const svc of rawServices) {
          const rawName = String(svc?.name ?? svc?.Name ?? svc?.unit ?? '').trim().toLowerCase()
          const nameLower = rawName.endsWith('.service') ? rawName.slice(0, -'.service'.length) : rawName
          if (ALLOWLISTED_GUEST_SERVICES.has(nameLower)) {
            const rawStatus = svc?.status ?? svc?.Status ?? svc?.sub ?? svc?.active ?? 'unknown'
            found[nameLower] = normalizeServiceStatus(rawStatus)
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
            ? `Guest service probe completed (infiniservice=${found.infiniservice ?? 'n/a'}, helios_agent=${heliosSvcState}${isWindows ? `, wsp=${found.virtiosocketwsp ?? 'n/a'}` : ''}).`
            : 'Safe ServiceList query to guest returned an error.',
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
              ? 'Check the status of Infiniservice, VirtioSocketWSP, and HeliosGuestAgent inside the guest.'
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
          summary: `Timeout or error querying ServiceList in guest (${err instanceof Error ? err.message : 'timeout'}).`,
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
        summary: 'No Tier 3 offline guest report uploaded in the last 15 minutes.',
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
      const kmdDriver = typeof c.helios_kmd_driver === 'string' ? c.helios_kmd_driver.toLowerCase() : ''
      const wddmVersion = typeof c.wddm_version === 'string' ? c.wddm_version.toLowerCase() : ''
      const umd11Loaded = c.umd11_loaded
      const umd12Loaded = c.umd12_loaded
      const oglLoaded = c.ogl_loaded
      const tdr4101Count = typeof c.tdr_4101_count === 'number' ? c.tdr_4101_count : 0
      const minidumpCount = typeof c.minidump_count === 'number' ? c.minidump_count : 0
      const dxdiagD3dAccel = typeof c.dxdiag_d3d_accel === 'string' ? c.dxdiag_d3d_accel.toLowerCase() : ''
      const vgaHz = typeof c.helios_vga_hz === 'number' ? c.helios_vga_hz : 0
      const khronosOk = c.khronos_reg_ok
      const dxvkPresent = c.dxvk_present
      const hvciEnabled = c.hvci_enabled === true

      // Unified WDDM 2.x KMD (`helios_kmd.sys`) owns BOTH display and BAR4 SHM,
      // so legacy `helios_shm.sys` absence is expected and MUST NOT false-fail!
      const unifiedWddmActive =
        kmdDriver === 'helios_kmd.sys' ||
        kmdDriver === 'helios_kmd' ||
        shmDriver === 'helios_kmd.sys' ||
        shmDriver === 'helios_kmd'
      const wddmNativeUmdActive = unifiedWddmActive && (umd11Loaded === true || umd12Loaded === true || oglLoaded === true)
      const wddmFallbackFail =
        expectsGpu &&
        offlineIsWin &&
        (kmdDriver === 'basicdisplay.sys' ||
          kmdDriver === 'basicdisplay' ||
          dxdiagD3dAccel === 'disabled' ||
          dxdiagD3dAccel === 'warp')
      const wddmTdrFail = tdr4101Count > 0 || minidumpCount > 0
      const wddmUmdMissingWarn =
        expectsGpu &&
        unifiedWddmActive &&
        umd11Loaded === false &&
        umd12Loaded === false &&
        oglLoaded === false

      const viosockFail = viosockErr > 0
      const wspFail = offlineIsWin && wspState !== '' && !/run|active|start/i.test(wspState)
      const infiniFail = infiniState !== '' && !/run|active|start/i.test(infiniState)
      const legacyShmMissingFail =
        !unifiedWddmActive && (shmDriver === 'missing' || c.helios_shm_loaded === false)
      const gpuCriticalFail =
        expectsGpu &&
        ((khronosOk === false && !unifiedWddmActive) || legacyShmMissingFail || wddmFallbackFail || wddmTdrFail)

      const isFail = viosockFail || wspFail || infiniFail || gpuCriticalFail
      const isWarn =
        !isFail &&
        (dependsOnWsp === false ||
          (!unifiedWddmActive && shmDriver === 'ivshmem.sys') ||
          hvciEnabled ||
          wddmUmdMissingWarn ||
          (expectsGpu && unifiedWddmActive && khronosOk === false) ||
          (expectsGpu && offlineIsWin && !unifiedWddmActive && !wddmNativeUmdActive && dxvkPresent === false) ||
          (expectsGpu && vgaHz > 0 && vgaHz < 60))

      const status = isFail ? 'fail' : isWarn ? 'warn' : 'pass'
      const issueTags: string[] = []
      if (viosockFail) issueTags.push(`viosock_pnp_err=${viosockErr}`)
      if (wspFail) issueTags.push(`wsp=${wspState}`)
      if (infiniFail) issueTags.push(`infiniservice=${infiniState}`)
      if (dependsOnWsp === false) issueTags.push('infiniservice_depends_on_wsp=false')
      if (!unifiedWddmActive && (shmDriver === 'ivshmem.sys' || shmDriver === 'missing')) issueTags.push(`helios_shm_driver=${shmDriver}`)
      if (wddmFallbackFail) issueTags.push(`helios_kmd_driver=${kmdDriver || 'fallback'}`, `dxdiag_d3d_accel=${dxdiagD3dAccel || 'unknown'}`)
      if (tdr4101Count > 0) issueTags.push(`tdr_4101_count=${tdr4101Count}`)
      if (minidumpCount > 0) issueTags.push(`minidump_count=${minidumpCount}`)
      if (wddmUmdMissingWarn) issueTags.push('wddm_umds_loaded=none')
      if (khronosOk === false) issueTags.push('khronos_reg_ok=false')
      if (hvciEnabled) issueTags.push('hvci_enabled=true')

      checks.push({
        id: 'L5-OFFLINE-01',
        layer: 'L5',
        title: 'Tier 3 Offline Guest Diagnostic Report Merge',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: status === 'pass'
          ? `Tier 3 offline report (${offline.os}${unifiedWddmActive ? `, WDDM ${wddmVersion || '2.x'} helios_kmd.sys` : ''}) merged with no anomalies (${offline.checksCount} fields verified).`
          : `Tier 3 offline report (${offline.os}) detected guest anomalies: ${issueTags.join(', ') || 'check evidence'}.`,
        evidence: {
          offline_diag_present: true,
          offline_os: offline.os,
          offline_os_version: offline.osVersion,
          offline_checks_count: offline.checksCount,
          unified_wddm_active: unifiedWddmActive,
          ...c
        },
        recommendation: status !== 'pass'
          ? unifiedWddmActive || wddmFallbackFail || wddmTdrFail
            ? 'Inspect helios_kmd.sys WDDM 2.x driver state, UMD registrations (helios_umd11/12/ogl), Event ID 4101 TDR logs, and C:\\Windows\\Minidump inside the guest.'
            : 'Fix the guest drivers/services flagged by the offline script (VirtioSocketWSP, Infiniservice dependency, helios_shm.sys, Khronos Vulkan registry).'
          : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  return checks
}
