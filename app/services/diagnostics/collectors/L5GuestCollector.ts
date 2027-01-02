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

  // 5. L5-GPU-01: Default Guest GPU Acceleration (Zero-Override) — Linux & Windows
  {
    const t0 = Date.now()
    const gpuMode = (vm.configuration?.gpuMode ?? 'none').toLowerCase()
    const expectsGpu = gpuMode !== 'none' && gpuMode !== ''
    const offline = options.offlineGuestDiag

    if (!isRunning || !expectsGpu) {
      checks.push({
        id: 'L5-GPU-01',
        layer: 'L5',
        title: 'Default Guest GPU Acceleration (Zero-Override)',
        status: 'skip',
        severity: 'info',
        summary: !isRunning
          ? `VM is in '${vm.status}' state; default guest GPU acceleration check skipped.`
          : `VM has gpu_mode='${gpuMode}'; default guest GPU acceleration check skipped.`,
        evidence: {
          vm_running: isRunning,
          gpu_mode: gpuMode,
          default_gpu_accel_ok: false,
          gpu_accel_mode: 'skipped'
        },
        durationMs: Date.now() - t0
      })
    } else if (!offline) {
      checks.push({
        id: 'L5-GPU-01',
        layer: 'L5',
        title: 'Default Guest GPU Acceleration (Zero-Override)',
        status: 'skip',
        severity: 'info',
        summary: 'Guest GPU acceleration telemetry not yet collected; run Guest Diagnostics or upload an offline guest report to verify zero-override acceleration.',
        evidence: {
          guest_diag_present: false,
          gpu_mode: gpuMode,
          gpu_accel_mode: 'unknown'
        },
        durationMs: Date.now() - t0
      })
    } else {
      const c = offline.checks
      const offlineIsWin = /win/i.test(offline.os) || isWindows

      const kmdDriver = typeof c.helios_kmd_driver === 'string' ? c.helios_kmd_driver.toLowerCase() : ''
      const shmDriver = typeof c.helios_shm_driver === 'string' ? c.helios_shm_driver.toLowerCase() : ''
      const dxdiagAccel = typeof c.dxdiag_d3d_accel === 'string' ? c.dxdiag_d3d_accel.toLowerCase() : ''
      const wddmVersion = typeof c.wddm_version === 'string' ? c.wddm_version : 'unknown'
      const tdr4101Count = typeof c.tdr_4101_count === 'number' ? c.tdr_4101_count : 0
      const minidumpCount = typeof c.minidump_count === 'number' ? c.minidump_count : 0

      const unifiedWddmActive =
        kmdDriver === 'helios_kmd.sys' ||
        kmdDriver === 'helios_kmd' ||
        shmDriver === 'helios_kmd.sys' ||
        shmDriver === 'helios_kmd'

      const explicitDefaultOk = typeof c.default_gpu_accel_ok === 'boolean' ? c.default_gpu_accel_ok : null
      const explicitMode = typeof c.gpu_accel_mode === 'string' && c.gpu_accel_mode.trim()
        ? c.gpu_accel_mode.trim().toLowerCase()
        : null
      const explicitSwFallback = typeof c.gpu_accel_software_fallback === 'boolean' ? c.gpu_accel_software_fallback : null

      if (offlineIsWin) {
        const wddmPciOk = typeof c.wddm_pci_device_ok === 'boolean'
          ? c.wddm_pci_device_ok
          : unifiedWddmActive && dxdiagAccel !== 'disabled' && dxdiagAccel !== 'warp'
        const wddmMajor = typeof c.wddm_driver_version_major === 'number'
          ? c.wddm_driver_version_major
          : (/^(\d+)/.exec(wddmVersion)?.[1] ? Number(/^(\d+)/.exec(wddmVersion)![1]) : (unifiedWddmActive ? 2 : 0))
        const apiD3d11 = typeof c.gpu_accel_api_d3d11 === 'boolean' ? c.gpu_accel_api_d3d11 : c.umd11_loaded === true
        const apiOpengl = typeof c.gpu_accel_api_opengl === 'boolean' ? c.gpu_accel_api_opengl : c.ogl_loaded === true
        const apiD3d12 = typeof c.gpu_accel_api_d3d12 === 'boolean' ? c.gpu_accel_api_d3d12 : c.umd12_loaded === true
        const apiVulkan = typeof c.gpu_accel_api_vulkan === 'boolean' ? c.gpu_accel_api_vulkan : c.khronos_reg_ok === true
        const allowlistRestrict = c.wddm_allowlist_restricting_defaults === true
        const d3d11RpcFlushMs = typeof c.d3d11_rpc_flush_ms === 'number' && Number.isFinite(c.d3d11_rpc_flush_ms) && c.d3d11_rpc_flush_ms >= 0
          ? Number(c.d3d11_rpc_flush_ms.toFixed(2))
          : null
        const rpcLatencyStall = d3d11RpcFlushMs !== null && d3d11RpcFlushMs > 5

        const swFallback = explicitSwFallback !== null
          ? explicitSwFallback
          : (kmdDriver === 'basicdisplay.sys' || kmdDriver === 'basicdisplay' || dxdiagAccel === 'disabled' || dxdiagAccel === 'warp')

        const gpuAccelMode = explicitMode ?? (
          swFallback
            ? 'software'
            : wddmPciOk && wddmMajor >= 2 && (apiD3d11 || apiOpengl || apiD3d12)
              ? 'helios-wddm2'
              : !wddmPciOk && apiVulkan
                ? 'legacy-vk-only'
                : 'unavailable'
        )

        const defaultOk = explicitDefaultOk !== null
          ? explicitDefaultOk
          : (wddmPciOk && wddmMajor >= 2 && apiD3d11 && apiOpengl && apiD3d12 && apiVulkan && !allowlistRestrict && !swFallback && tdr4101Count === 0 && minidumpCount === 0)

        const isHardFail =
          swFallback ||
          gpuAccelMode === 'software' ||
          gpuAccelMode === 'unavailable' ||
          tdr4101Count > 0 ||
          minidumpCount > 0 ||
          (!wddmPciOk && gpuAccelMode !== 'legacy-vk-only')

        const isWarn =
          !isHardFail &&
          (gpuAccelMode === 'legacy-vk-only' || allowlistRestrict || rpcLatencyStall || !defaultOk)

        const status = isHardFail ? 'fail' : isWarn ? 'warn' : 'pass'
        const reasons: string[] = []
        if (swFallback) reasons.push('software fallback (BasicDisplay/WARP)')
        if (!wddmPciOk && gpuAccelMode !== 'legacy-vk-only') reasons.push('PCI 4859:0201 helios_kmd.sys not healthy (Code 43 or unbound)')
        if (gpuAccelMode === 'legacy-vk-only') reasons.push('legacy Vulkan-only mode (WDDM 2.x not active)')
        if (allowlistRestrict) reasons.push('UmdAllowList restricting default DWM/browser acceleration')
        if (rpcLatencyStall) reasons.push(`high D3D11 SHM RPC flush latency (${d3d11RpcFlushMs} ms > 5 ms)`)
        if (!apiD3d11) reasons.push('D3D11 UMD missing/unsigned')
        if (!apiOpengl) reasons.push('OpenGL ICD missing/unsigned')
        if (!apiD3d12) reasons.push('D3D12 UMD missing/unsigned')
        if (!apiVulkan) reasons.push('Vulkan ICD unregistered')
        if (tdr4101Count > 0) reasons.push(`tdr_4101_count=${tdr4101Count}`)
        if (minidumpCount > 0) reasons.push(`minidump_count=${minidumpCount}`)

        checks.push({
          id: 'L5-GPU-01',
          layer: 'L5',
          title: 'Default Guest GPU Acceleration (Zero-Override)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: status === 'pass'
            ? `Windows default zero-override WDDM ${wddmMajor}.x GPU acceleration active (mode=${gpuAccelMode}, D3D11/D3D12/OpenGL/Vulkan all signed & active${d3d11RpcFlushMs !== null ? `, flush=${d3d11RpcFlushMs} ms` : ''}).`
            : `Windows default GPU acceleration ${status === 'fail' ? 'failed' : 'degraded'} (mode=${gpuAccelMode}): ${reasons.join('; ') || 'check evidence'}.`,
          evidence: {
            guest_diag_present: true,
            guest_os: 'windows',
            default_gpu_accel_ok: defaultOk,
            gpu_accel_mode: gpuAccelMode,
            gpu_accel_software_fallback: swFallback,
            wddm_pci_device_ok: wddmPciOk,
            wddm_driver_version_major: wddmMajor,
            wddm_allowlist_restricting_defaults: allowlistRestrict,
            gpu_accel_api_d3d11: apiD3d11,
            gpu_accel_api_opengl: apiOpengl,
            gpu_accel_api_d3d12: apiD3d12,
            gpu_accel_api_vulkan: apiVulkan,
            ...(d3d11RpcFlushMs !== null ? { d3d11_rpc_flush_ms: d3d11RpcFlushMs } : {})
          },
          recommendation: status !== 'pass'
            ? rpcLatencyStall
              ? `Guest D3D11 Clear+Flush SHM RPC latency is ${d3d11RpcFlushMs} ms (expected < 2 ms), indicating Win32 Sleep(1) timer-tick stalls in helios_umd11.dll / dwm.exe. Update helios_umd11.dll + helios_umd11_32.dll to a build with adaptive QPC SHM wait backoff.`
              : allowlistRestrict
                ? 'Clear HKLM\\SOFTWARE\\Infinibay\\Helios\\UmdAllowList (or re-run install-helios-guest.ps1 -WddmMode without -UmdAllowList) so DWM and browsers use hardware acceleration by default.'
                : 'Switch the VM to WDDM 2.x mode (gpuDriverMode=helios-wddm) and run install-helios-guest.ps1 -WddmMode so helios_kmd.sys and all 6 signed UMD DLLs provide default acceleration.'
            : undefined,
          durationMs: Date.now() - t0
        })
      } else {
        // Linux guest default zero-override GPU acceleration (Helios Vulkan + Mesa Zink + EGL + browser policy)
        const vkRenderer = typeof c.linux_vk_renderer === 'string'
          ? c.linux_vk_renderer
          : (typeof c.vulkan_driver_name === 'string' ? c.vulkan_driver_name : 'unavailable')
        const glRenderer = typeof c.linux_gl_renderer === 'string' ? c.linux_gl_renderer : 'unavailable'
        const isSwRenderer = (r: string): boolean => /llvmpipe|lavapipe|softpipe|swrast/i.test(r)

        const apiVulkan = typeof c.gpu_accel_api_vulkan === 'boolean'
          ? c.gpu_accel_api_vulkan
          : (c.linux_helios_icd_ok === true || (c.khronos_reg_ok === true && vkRenderer !== 'unavailable' && !isSwRenderer(vkRenderer)))
        const zinkActive = typeof c.linux_zink_active === 'boolean' ? c.linux_zink_active : /zink/i.test(glRenderer)
        const apiOpengl = typeof c.gpu_accel_api_opengl === 'boolean' ? c.gpu_accel_api_opengl : (zinkActive && !isSwRenderer(glRenderer))
        const eglOk = typeof c.gpu_accel_egl_ok === 'boolean' ? c.gpu_accel_egl_ok : apiOpengl
        const browserPolicyOk = typeof c.gpu_accel_browser_policy_ok === 'boolean' ? c.gpu_accel_browser_policy_ok : true
        const mesaOverrideAbsent = typeof c.linux_mesa_override_absent === 'boolean' ? c.linux_mesa_override_absent : true

        const swFallback = explicitSwFallback !== null
          ? explicitSwFallback
          : (isSwRenderer(vkRenderer) || isSwRenderer(glRenderer))

        const gpuAccelMode = explicitMode ?? (
          swFallback
            ? 'software'
            : (apiVulkan && apiOpengl)
              ? 'helios-zink'
              : 'unavailable'
        )

        const defaultOk = explicitDefaultOk !== null
          ? explicitDefaultOk
          : (apiVulkan && apiOpengl && eglOk && browserPolicyOk && mesaOverrideAbsent && !swFallback)

        const isHardFail =
          swFallback ||
          gpuAccelMode === 'software' ||
          gpuAccelMode === 'unavailable' ||
          !apiVulkan ||
          !apiOpengl

        const isWarn =
          !isHardFail &&
          (!browserPolicyOk || !eglOk || !mesaOverrideAbsent || !defaultOk)

        const status = isHardFail ? 'fail' : isWarn ? 'warn' : 'pass'
        const reasons: string[] = []
        if (swFallback) reasons.push(`software fallback detected (vk=${vkRenderer}, gl=${glRenderer})`)
        if (!apiVulkan) reasons.push('Helios Vulkan discrete ICD not active')
        if (!apiOpengl) reasons.push('Mesa Zink OpenGL >= 4.5 not active')
        if (!eglOk) reasons.push('EGL Kopper Zink initialization failed')
        if (!browserPolicyOk) reasons.push('Firefox/Chromium/Brave GPU policies missing')
        if (!mesaOverrideAbsent) reasons.push('MESA_LOADER_DRIVER_OVERRIDE=zink present (violates Combo B hygiene)')

        checks.push({
          id: 'L5-GPU-01',
          layer: 'L5',
          title: 'Default Guest GPU Acceleration (Zero-Override)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: status === 'pass'
            ? `Linux default zero-override Helios + Mesa Zink GPU acceleration active (mode=${gpuAccelMode}, vk=${vkRenderer}, gl=${glRenderer}).`
            : `Linux default GPU acceleration ${status === 'fail' ? 'failed' : 'degraded'} (mode=${gpuAccelMode}): ${reasons.join('; ') || 'check evidence'}.`,
          evidence: {
            guest_diag_present: true,
            guest_os: 'linux',
            default_gpu_accel_ok: defaultOk,
            gpu_accel_mode: gpuAccelMode,
            gpu_accel_software_fallback: swFallback,
            gpu_accel_api_vulkan: apiVulkan,
            gpu_accel_api_opengl: apiOpengl,
            gpu_accel_egl_ok: eglOk,
            gpu_accel_browser_policy_ok: browserPolicyOk,
            linux_mesa_override_absent: mesaOverrideAbsent,
            linux_vk_renderer: vkRenderer,
            linux_gl_renderer: glRenderer
          },
          recommendation: status !== 'pass'
            ? 'Re-run install-helios-guest.sh inside the Linux guest to configure default Mesa Zink (GALLIUM_DRIVER=zink, LIBGL_KOPPER_DRI2=1, without MESA_LOADER_DRIVER_OVERRIDE=zink), Helios Vulkan ICD, and Firefox/Chromium/Brave GPU policies, then re-log into the desktop session.'
            : undefined,
          durationMs: Date.now() - t0
        })
      }
    }
  }

  return checks
}
