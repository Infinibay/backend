import * as fs from 'fs'
import * as path from 'path'
import prisma from '@utils/database'
import { getVirtioSocketWatcherServiceOrNull } from '@services/VirtioSocketWatcherService'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

function readBackendVersion (): string {
  try {
    const pkgPath = path.resolve(__dirname, '../../../../package.json')
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string }
      if (parsed.version) return parsed.version
    }
  } catch {
    // ignore
  }
  return process.env.npm_package_version || 'unknown'
}

function isPidAlive (pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function collectL6ControlPlane (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []

  // 1. L6-DB-01: Prisma / PostgreSQL ping + latency
  {
    const t0 = Date.now()
    try {
      await prisma.$queryRaw`SELECT 1`
      const latencyMs = Date.now() - t0
      const status = latencyMs > 250 ? 'warn' : 'pass'
      checks.push({
        id: 'L6-DB-01',
        layer: 'L6',
        title: 'PostgreSQL / Prisma Control-Plane Connectivity',
        status,
        severity: status === 'warn' ? 'warning' : 'info',
        summary: `PostgreSQL accesible (latencia=${latencyMs} ms).`,
        evidence: {
          pg_reachable: true,
          pg_ping_ms: latencyMs
        },
        durationMs: latencyMs
      })
    } catch (err) {
      checks.push({
        id: 'L6-DB-01',
        layer: 'L6',
        title: 'PostgreSQL / Prisma Control-Plane Connectivity',
        status: 'fail',
        severity: 'critical',
        summary: `Error al consultar PostgreSQL (${err instanceof Error ? err.message : 'db_error'}).`,
        evidence: { pg_reachable: false },
        recommendation: 'Verificar salud de infinibay-postgres y conectividad DATABASE_URL.',
        durationMs: Date.now() - t0
      })
    }
  }

  // 2. L6-STATE-01: VM DB Record & DB-vs-Runtime Drift
  {
    const t0 = Date.now()
    const dbStatus = vm.status.toLowerCase()
    const runtimeState = options.sharedState?.hyperionRuntimeState ?? null
    const pidAlive = isPidAlive(vm.configuration?.qemuPid)
    const cfg = vm.configuration

    const driftDetected =
      (dbStatus === 'running' && runtimeState === 'unreachable') ||
      (dbStatus === 'running' && runtimeState === 'shutdown') ||
      (dbStatus === 'off' && runtimeState === 'running')

    const missingConfig = !cfg
    const status = missingConfig || driftDetected ? 'fail' : (dbStatus === 'running' && cfg?.setupComplete === false ? 'warn' : 'pass')

    checks.push({
      id: 'L6-STATE-01',
      layer: 'L6',
      title: 'VM Control-Plane Record & DB-vs-Runtime Drift',
      status,
      severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
      summary: missingConfig
        ? 'La VM no posee registro MachineConfiguration asociado.'
        : driftDetected
          ? `Deriva detectada entre DB (status=${dbStatus}) y VMM en ejecución (runtime=${runtimeState}).`
          : `Registro DB consistente (status=${dbStatus}, protocol=${cfg.graphicProtocol ?? 'vnc'}, gpuMode=${cfg.gpuMode}, setupComplete=${Boolean(cfg.setupComplete)}).`,
      evidence: {
        db_status: dbStatus,
        runtime_state: runtimeState ?? 'unknown',
        drift_detected: driftDetected,
        vmm_pid_alive: pidAlive,
        graphic_protocol: cfg?.graphicProtocol ?? 'vnc',
        gpu_mode: cfg?.gpuMode ?? 'none',
        vram_min_mb: cfg?.gpuVramMinMb ?? 0,
        vram_max_mb: cfg?.gpuVramMaxMb ?? 0,
        setup_complete: Boolean(cfg?.setupComplete)
      },
      recommendation: driftDetected
        ? 'Sincronizar estado del escritorio o reiniciar limpiamente el proceso VMM.'
        : undefined,
      durationMs: Date.now() - t0
    })
  }

  // 3. L6-PRV-01: Desktop Preview / Privacy Card Pipeline Readiness
  {
    const t0 = Date.now()
    const isRunning = vm.status.toLowerCase() === 'running'
    if (!isRunning) {
      checks.push({
        id: 'L6-PRV-01',
        layer: 'L6',
        title: 'Desktop Preview & Privacy Card Telemetry Pipeline',
        status: 'skip',
        severity: 'info',
        summary: 'VM detenida; pipeline de vistas previas no activo.',
        evidence: { vm_running: false },
        durationMs: Date.now() - t0
      })
    } else {
      const watcher = getVirtioSocketWatcherServiceOrNull()
      const geom = watcher ? watcher.getWindowGeometry(vm.vmId, 90_000) : null
      const hfb0Exists = Boolean(options.sharedState?.hfb0Path && fs.existsSync(options.sharedState.hfb0Path))
      const geomReady = Boolean(geom && geom.reliable)
      const status = !hfb0Exists && !geomReady ? 'warn' : (!geomReady ? 'warn' : 'pass')

      checks.push({
        id: 'L6-PRV-01',
        layer: 'L6',
        title: 'Desktop Preview & Privacy Card Telemetry Pipeline',
        status,
        severity: status === 'warn' ? 'warning' : 'info',
        summary:
          status === 'pass'
            ? 'Pipeline de vistas previas y tarjetas de privacidad listo (HFB0 + window_geometry reliable).'
            : `Pipeline de vistas previas parcial (hfb0_present=${hfb0Exists}, geom_reliable=${geomReady}).`,
        evidence: {
          hfb0_present: hfb0Exists,
          geom_cache_present: Boolean(geom),
          geom_reliable: geomReady
        },
        recommendation:
          status !== 'pass'
            ? 'Confirmar que Infiniservice reporta window_geometry y que infinigpu-host puede leer el framebuffer HFB0.'
            : undefined,
        durationMs: Date.now() - t0
      })
    }
  }

  // 4. L6-META-01: Backend Build & Runtime Metadata
  {
    const t0 = Date.now()
    const backendVersion = readBackendVersion()
    const gitSha = (process.env.INFINIBAY_GIT_SHA || process.env.GIT_SHA || 'unknown').slice(0, 12)
    checks.push({
      id: 'L6-META-01',
      layer: 'L6',
      title: 'Backend Version & Runtime Metadata',
      status: 'pass',
      severity: 'info',
      summary: `Backend v${backendVersion} (node ${process.version}, hypervisor=${process.env.INFINIBAY_HYPERVISOR || 'hyperion'}).`,
      evidence: {
        backend_version: backendVersion,
        git_sha: gitSha,
        node_version: process.version,
        hypervisor_env: process.env.INFINIBAY_HYPERVISOR || 'hyperion',
        infinigpu_enabled: (process.env.INFINIGPU_ENABLED ?? 'false').toLowerCase() === 'true'
      },
      durationMs: Date.now() - t0
    })
  }

  return checks
}
