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

function readDaemonMetaSafe (metaPath: string): { version?: string; proto_ver?: number } | null {
  try {
    if (!fs.existsSync(metaPath)) return null
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { version?: string; proto_ver?: number }
  } catch {
    return null
  }
}

async function fetchQuickJson (
  url: string,
  secretHeader: string,
  secretValue: string,
  timeoutMs = 1000
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = {}
  if (secretValue) headers[secretHeader] = secretValue
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal })
    if (!res.ok) return null
    const data = await res.json()
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function detectImageMagicFormat (buf: Buffer): 'jpeg' | 'png' | 'webp' | 'unknown' {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg'
  if (
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'png'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp'
  }
  return 'unknown'
}

export async function collectL6ControlPlane (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []

  // 1. L6-DB-01: Prisma / PostgreSQL ping + _prisma_migrations + pg_stat_activity
  {
    const t0 = Date.now()
    try {
      await prisma.$queryRaw`SELECT 1`
      const latencyMs = Date.now() - t0

      let failedMigrations = -1
      let pgConnUsed = -1
      let pgWaitingLocks = -1

      try {
        const migRows = await prisma.$queryRaw<Array<{ failed_migrations?: number | bigint | string }>>`
          SELECT COUNT(*)::int AS failed_migrations
          FROM "_prisma_migrations"
          WHERE finished_at IS NULL AND rolled_back_at IS NULL
        `
        if (Array.isArray(migRows) && migRows[0] && migRows[0].failed_migrations !== undefined) {
          failedMigrations = Number(migRows[0].failed_migrations)
        }
      } catch {
        failedMigrations = -1
      }

      try {
        const actRows = await prisma.$queryRaw<
          Array<{ pg_conn_used?: number | bigint | string; pg_waiting_locks?: number | bigint | string }>
        >`
          SELECT
            COUNT(*)::int AS pg_conn_used,
            COUNT(*) FILTER (WHERE wait_event_type = 'Lock')::int AS pg_waiting_locks
          FROM pg_stat_activity
          WHERE datname = current_database()
        `
        if (Array.isArray(actRows) && actRows[0]) {
          if (actRows[0].pg_conn_used !== undefined) pgConnUsed = Number(actRows[0].pg_conn_used)
          if (actRows[0].pg_waiting_locks !== undefined) pgWaitingLocks = Number(actRows[0].pg_waiting_locks)
        }
      } catch {
        pgConnUsed = -1
        pgWaitingLocks = -1
      }

      const migFail = failedMigrations > 0
      const warnCond = !migFail && (latencyMs > 250 || pgWaitingLocks > 5)
      const status = migFail ? 'fail' : warnCond ? 'warn' : 'pass'

      checks.push({
        id: 'L6-DB-01',
        layer: 'L6',
        title: 'PostgreSQL / Prisma Connectivity, Migrations & Lock Contention',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: migFail
          ? `PostgreSQL accesible (${latencyMs} ms), pero existen ${failedMigrations} migración(es) Prisma fallidas.`
          : `PostgreSQL accesible (latencia=${latencyMs} ms, conexiones=${pgConnUsed >= 0 ? pgConnUsed : 'n/d'}, locks_esperando=${pgWaitingLocks >= 0 ? pgWaitingLocks : 'n/d'}).`,
        evidence: {
          pg_reachable: true,
          pg_ping_ms: latencyMs,
          failed_migrations: failedMigrations,
          pg_conn_used: pgConnUsed,
          pg_waiting_locks: pgWaitingLocks
        },
        recommendation: migFail
          ? 'Resolver migraciones Prisma pendientes/fallidas con `npx prisma migrate status`.'
          : warnCond
            ? 'Inspeccionar bloqueos en `pg_stat_activity` o latencia de PostgreSQL.'
            : undefined,
        durationMs: Date.now() - t0
      })
    } catch (err) {
      checks.push({
        id: 'L6-DB-01',
        layer: 'L6',
        title: 'PostgreSQL / Prisma Connectivity, Migrations & Lock Contention',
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

  // 5. L6-IGPU-03: InfiniGPU Thumbnail Endpoint Probe (magic bytes verified, buffer immediately zeroized!)
  {
    const t0 = Date.now()
    const isRunning = vm.status.toLowerCase() === 'running'
    const protocol = (vm.configuration?.graphicProtocol || 'vnc').toLowerCase()
    if (!isRunning || protocol !== 'infinigpu') {
      checks.push({
        id: 'L6-IGPU-03',
        layer: 'L6',
        title: 'InfiniGPU Thumbnail Endpoint Probe (Zeroized In-RAM)',
        status: 'skip',
        severity: 'info',
        summary: !isRunning
          ? 'VM detenida; sonda de miniatura omitida.'
          : 'El escritorio no usa protocolo infinigpu; sonda de miniatura omitida.',
        evidence: { vm_running: isRunning, protocol },
        durationMs: Date.now() - t0
      })
    } else {
      const infiniUrl = (process.env.INFINIGPU_HOST_HTTP_URL || 'http://127.0.0.1:9444').replace(/\/+$/, '')
      const secret = (process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2500)
      let rawBuf: Buffer | null = null
      try {
        const headers: Record<string, string> = {}
        if (secret) headers['X-InfiniGPU-Secret'] = secret
        const res = await fetch(`${infiniUrl}/vm/${encodeURIComponent(vm.vmId)}/thumbnail`, {
          method: 'POST',
          headers,
          signal: controller.signal
        })
        const contentType = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim()
        const ab = await res.arrayBuffer()
        rawBuf = Buffer.from(ab)
        const payloadSizeKb = Math.round((rawBuf.length / 1024) * 10) / 10
        const magicFormat = detectImageMagicFormat(rawBuf)
        const contentTypeMatches =
          (magicFormat === 'jpeg' && (contentType === 'image/jpeg' || contentType === 'image/jpg')) ||
          (magicFormat === 'png' && contentType === 'image/png') ||
          (magicFormat === 'webp' && contentType === 'image/webp')

        // Immediately zeroize and discard the image buffer before creating check result!
        rawBuf.fill(0)
        rawBuf = null

        const status = !res.ok
          ? (res.status === 404 || res.status === 503 ? 'warn' : 'fail')
          : (magicFormat === 'unknown' ? 'fail' : (!contentTypeMatches ? 'warn' : 'pass'))

        checks.push({
          id: 'L6-IGPU-03',
          layer: 'L6',
          title: 'InfiniGPU Thumbnail Endpoint Probe (Zeroized In-RAM)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: status === 'pass'
            ? `Endpoint /thumbnail OK (${magicFormat.toUpperCase()}, ${payloadSizeKb} KiB, buffer zeroizado en RAM).`
            : `Anomalía en /thumbnail (HTTP ${res.status}, content_type=${contentType || 'none'}, magic=${magicFormat}, ${payloadSizeKb} KiB).`,
          evidence: {
            http_status: res.status,
            content_type: contentType || 'none',
            magic_format: magicFormat,
            content_type_matches_magic: contentTypeMatches,
            payload_size_kb: payloadSizeKb,
            buffer_zeroized: true
          },
          recommendation: status !== 'pass'
            ? 'Verificar captura HFB0/HPRS en infinigpu-host y el encabezado Content-Type de /vm/:id/thumbnail.'
            : undefined,
          durationMs: Date.now() - t0
        })
      } catch (err) {
        checks.push({
          id: 'L6-IGPU-03',
          layer: 'L6',
          title: 'InfiniGPU Thumbnail Endpoint Probe (Zeroized In-RAM)',
          status: 'fail',
          severity: 'critical',
          summary: `No se pudo contactar POST /vm/:id/thumbnail (${err instanceof Error ? err.message : 'fetch_error'}).`,
          evidence: { http_status: 0, buffer_zeroized: true },
          durationMs: Date.now() - t0
        })
      } finally {
        clearTimeout(timer)
        if (rawBuf) {
          rawBuf.fill(0)
          rawBuf = null
        }
      }
    }
  }

  // 6. L6-OPS-01: Cross-Daemon Version & Protocol Parity (backend vs infinigpu-host vs helios-host)
  {
    const t0 = Date.now()
    const backendVersion = readBackendVersion()
    const infiniMeta = readDaemonMetaSafe(process.env.INFINIGPU_DAEMON_META_PATH || '/run/infinigpu-dbus/daemon-meta.json')
    const heliosMeta = readDaemonMetaSafe(process.env.HELIOS_DAEMON_META_PATH || '/run/helios/daemon-meta.json')

    const infiniUrl = (process.env.INFINIGPU_HOST_HTTP_URL || 'http://127.0.0.1:9444').replace(/\/+$/, '')
    const heliosUrl = (process.env.HELIOS_HOST_HTTP_URL || 'http://127.0.0.1:9454').replace(/\/+$/, '')

    let infiniVer = options.sharedState?.infiniGpuVersion || infiniMeta?.version || null
    let infiniProto = options.sharedState?.infiniGpuProtoVer || infiniMeta?.proto_ver || 0
    let heliosVer = options.sharedState?.heliosVersion || heliosMeta?.version || null
    let heliosProto = options.sharedState?.heliosProtoVer || heliosMeta?.proto_ver || 0

    const [infiniCaps, heliosCaps] = await Promise.all([
      !infiniVer || !infiniProto
        ? fetchQuickJson(
            `${infiniUrl}/diag/gpu-caps`,
            'X-InfiniGPU-Secret',
            (process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || '').trim()
          )
        : Promise.resolve(null),
      !heliosVer || !heliosProto
        ? fetchQuickJson(
            `${heliosUrl}/v1/diag/gpu-caps`,
            'X-Helios-Secret',
            (process.env.HELIOS_CONTROL_SECRET || process.env.HELIOS_AUTH_SECRET || process.env.HELIOS_SECRET || '').trim()
          )
        : Promise.resolve(null)
    ])

    if (!infiniVer && typeof infiniCaps?.version === 'string') infiniVer = infiniCaps.version
    if (!infiniProto && typeof infiniCaps?.proto_ver === 'number') infiniProto = infiniCaps.proto_ver
    if (!heliosVer && typeof heliosCaps?.version === 'string') heliosVer = heliosCaps.version
    if (!heliosProto && typeof heliosCaps?.proto_ver === 'number') heliosProto = heliosCaps.proto_ver

    const clientProto = options.clientSnapshot?.snapshot.protocol_version ?? 0
    const expectedInfiniProto = Number.parseInt(process.env.INFINIGPU_EXPECTED_PROTO_VER || '0', 10) || 0
    const clientMismatch = clientProto > 0 && infiniProto > 0 && clientProto !== infiniProto
    const expectedMismatch = expectedInfiniProto > 0 && infiniProto > 0 && expectedInfiniProto !== infiniProto
    const protoMismatch = clientMismatch || expectedMismatch

    const status = protoMismatch ? 'fail' : 'pass'
    checks.push({
      id: 'L6-OPS-01',
      layer: 'L6',
      title: 'Cross-Daemon Version & Protocol Parity (Backend / InfiniGPU / Helios)',
      status,
      severity: status === 'fail' ? 'critical' : 'info',
      summary: protoMismatch
        ? `Desajuste de proto_ver detectado (infinigpu_proto=${infiniProto}, client_proto=${clientProto}, expected=${expectedInfiniProto}).`
        : `Paridad de versiones OK (backend=${backendVersion}, infinigpu=${infiniVer ?? 'n/d'}/p${infiniProto}, helios=${heliosVer ?? 'n/d'}/p${heliosProto}).`,
      evidence: {
        backend_version: backendVersion,
        infinigpu_version: infiniVer ?? 'unknown',
        infinigpu_proto_ver: infiniProto,
        helios_version: heliosVer ?? 'unknown',
        helios_proto_ver: heliosProto,
        client_proto_ver: clientProto,
        proto_ver_mismatch: protoMismatch
      },
      recommendation: protoMismatch
        ? 'Recompilar/desplegar infinigpu-host, helios-host e infinigpu-client desde el mismo commit.'
        : undefined,
      durationMs: Date.now() - t0
    })
  }

  return checks
}
