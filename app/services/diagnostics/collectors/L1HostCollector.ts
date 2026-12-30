import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import { execFile } from 'child_process'
import { promisify } from 'util'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

const execFileAsync = promisify(execFile)

function parseKernelTuple (release: string): { major: number; minor: number; patch: number } {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(release.trim())
  if (!m) return { major: 0, minor: 0, patch: 0 }
  return {
    major: Number.parseInt(m[1], 10) || 0,
    minor: Number.parseInt(m[2], 10) || 0,
    patch: Number.parseInt(m[3] ?? '0', 10) || 0
  }
}

function readProcMeminfo (): { totalMb: number; availMb: number; availPct: number } | null {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8')
    let totalKb = 0
    let availKb = 0
    for (const line of raw.split('\n')) {
      if (line.startsWith('MemTotal:')) {
        totalKb = Number.parseInt(line.replace(/[^0-9]/g, ''), 10) || 0
      } else if (line.startsWith('MemAvailable:')) {
        availKb = Number.parseInt(line.replace(/[^0-9]/g, ''), 10) || 0
      }
    }
    if (totalKb <= 0) return null
    const totalMb = Math.round(totalKb / 1024)
    const availMb = Math.round(availKb / 1024)
    const availPct = Math.round((availKb / totalKb) * 1000) / 10
    return { totalMb, availMb, availPct }
  } catch {
    return null
  }
}

function readLoadAvg (): { load1: number; load5: number; load15: number } {
  const [l1, l5, l15] = os.loadavg()
  return {
    load1: Math.round((l1 || 0) * 100) / 100,
    load5: Math.round((l5 || 0) * 100) / 100,
    load15: Math.round((l15 || 0) * 100) / 100
  }
}

function checkDiskFreePct (targetPath: string): { freeGb: number; totalGb: number; freePct: number } | null {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(targetPath)
      const bsize = Number(st.bsize) || 4096
      const blocks = Number(st.blocks) || 0
      const bavail = Number(st.bavail) || 0
      if (blocks <= 0) return null
      const totalGb = Math.round(((blocks * bsize) / (1024 ** 3)) * 10) / 10
      const freeGb = Math.round(((bavail * bsize) / (1024 ** 3)) * 10) / 10
      const freePct = Math.round((bavail / blocks) * 1000) / 10
      return { freeGb, totalGb, freePct }
    }
  } catch {
    // Fallback below
  }
  return null
}

function checkCharDeviceRw (devPath: string): boolean {
  try {
    fs.accessSync(devPath, fs.constants.R_OK | fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

function probeLoopbackTcp (port: number, timeoutMs = 400): Promise<{ ok: boolean; errCode: string }> {
  return new Promise((resolve) => {
    const sock = new net.Socket()
    let settled = false
    const done = (ok: boolean, errCode: string): void => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve({ ok, errCode })
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true, ''))
    sock.once('timeout', () => done(false, 'ETIMEDOUT'))
    sock.once('error', (err: NodeJS.ErrnoException) => done(false, err.code || 'ERR'))
    sock.connect(port, '127.0.0.1')
  })
}

function readNamespaceInode (nsPath: string): string | null {
  try {
    const link = fs.readlinkSync(nsPath)
    const m = /\[(\d+)\]/.exec(link)
    return m ? m[1] : link
  } catch {
    return null
  }
}

interface DaemonMeta {
  netns_inode?: string | number
  pidns_inode?: string | number
  ts_unix?: number
}

function readDaemonMeta (metaPath: string): DaemonMeta | null {
  try {
    if (!fs.existsSync(metaPath)) return null
    const raw = fs.readFileSync(metaPath, 'utf8')
    return JSON.parse(raw) as DaemonMeta
  } catch {
    return null
  }
}

export async function collectL1Host (
  _vm: DiagnosticVmContext,
  _options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []

  // 1. L1-OS-01: Kernel, KVM, vhost-vsock & /dev/dri/renderD*
  {
    const t0 = Date.now()
    const tuple = parseKernelTuple(os.release())
    const kvmRw = checkCharDeviceRw('/dev/kvm')
    const vhostVsockRw = checkCharDeviceRw('/dev/vhost-vsock')
    const tunRw = checkCharDeviceRw('/dev/net/tun')
    let renderNodes: string[] = []
    try {
      if (fs.existsSync('/dev/dri')) {
        renderNodes = fs.readdirSync('/dev/dri').filter(n => /^renderD\d+$/.test(n)).sort()
      }
    } catch {
      renderNodes = []
    }

    const status = !kvmRw ? 'fail' : (!vhostVsockRw ? 'warn' : 'pass')
    checks.push({
      id: 'L1-OS-01',
      layer: 'L1',
      title: 'Host Kernel, KVM, vhost-vsock & DRM Render Nodes',
      status,
      severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
      summary:
        status === 'pass'
          ? `Kernel ${tuple.major}.${tuple.minor}.${tuple.patch}; /dev/kvm y /dev/vhost-vsock accesibles; ${renderNodes.length} nodo(s) DRM render.`
          : !kvmRw
            ? '/dev/kvm no es accesible en lectura/escritura dentro de infinibay-backend.'
            : '/dev/vhost-vsock no está disponible (HyperBus/vsock degradado).',
      evidence: {
        kernel_major: tuple.major,
        kernel_minor: tuple.minor,
        kernel_patch: tuple.patch,
        kvm_rw: kvmRw,
        vhost_vsock_rw: vhostVsockRw,
        tun_rw: tunRw,
        dri_render_count: renderNodes.length,
        dri_render_nodes: renderNodes.join(',')
      },
      recommendation:
        status !== 'pass'
          ? 'Verificar módulos kvm_intel/kvm_amd y vhost_vsock en el host y el mapeo de dispositivos en docker-compose.'
          : undefined,
      durationMs: Date.now() - t0
    })
  }

  // 2. L1-MEM-01: Host RAM, Load Average & Persistent Disk Space
  {
    const t0 = Date.now()
    const mem = readProcMeminfo()
    const load = readLoadAvg()
    const cpuCount = os.cpus().length || 1
    const diskDir = fs.existsSync('/var/lib/infinibay') ? '/var/lib/infinibay' : '/'
    const disk = checkDiskFreePct(diskDir)
    const shmDisk = checkDiskFreePct('/dev/shm/helios') ?? checkDiskFreePct('/dev/shm')

    const lowMem = mem !== null && mem.availPct < 5
    const warnMem = mem !== null && mem.availPct < 15
    const lowDisk = disk !== null && disk.freePct < 5
    const warnDisk = disk !== null && disk.freePct < 15
    const lowShm = shmDisk !== null && shmDisk.freePct < 10

    const status = (lowMem || lowDisk || lowShm)
      ? 'fail'
      : (warnMem || warnDisk)
        ? 'warn'
        : 'pass'

    checks.push({
      id: 'L1-MEM-01',
      layer: 'L1',
      title: 'Host Memory, CPU Load & Disk/SHM Capacity',
      status,
      severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
      summary:
        status === 'pass'
          ? `Memoria disponible ${mem?.availPct ?? 0}%, carga 1m=${load.load1}/${cpuCount} CPUs, disco libre ${disk?.freePct ?? 0}%.`
          : 'Presión de memoria, disco o tmpfs SHM en el host.',
      evidence: {
        cpu_count: cpuCount,
        load_1m: load.load1,
        load_5m: load.load5,
        load_15m: load.load15,
        mem_total_mb: mem?.totalMb ?? 0,
        mem_avail_mb: mem?.availMb ?? 0,
        mem_avail_pct: mem?.availPct ?? 0,
        disk_total_gb: disk?.totalGb ?? 0,
        disk_free_gb: disk?.freeGb ?? 0,
        disk_free_pct: disk?.freePct ?? 0,
        shm_free_pct: shmDisk?.freePct ?? 0
      },
      recommendation:
        status !== 'pass'
          ? 'Liberar espacio en disco/snapshots o incrementar memoria/tmpfs SHM del host.'
          : undefined,
      durationMs: Date.now() - t0
    })
  }

  // 3. L1-GPU-01: NVIDIA GPU Telemetry (bounded 2s nvidia-smi, graceful skip on non-NVIDIA)
  {
    const t0 = Date.now()
    const hasNvidiaDev = fs.existsSync('/dev/nvidiactl')
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        [
          '--query-gpu=name,driver_version,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu',
          '--format=csv,noheader,nounits'
        ],
        { timeout: 2000, maxBuffer: 64 * 1024 }
      )
      const lines = stdout.trim().split('\n').map(l => l.trim()).filter(Boolean)
      if (lines.length === 0) {
        checks.push({
          id: 'L1-GPU-01',
          layer: 'L1',
          title: 'Host Hardware GPU Status (nvidia-smi)',
          status: 'warn',
          severity: 'warning',
          summary: 'nvidia-smi respondió sin GPUs enumeradas.',
          evidence: { nvidia_dev_present: hasNvidiaDev, gpu_count: 0 },
          durationMs: Date.now() - t0
        })
      } else {
        const firstParts = lines[0].split(',').map(p => p.trim())
        const gpuName = firstParts[0] || 'NVIDIA GPU'
        const driverVer = firstParts[1] || 'unknown'
        const vramTotalMb = Number.parseInt(firstParts[2] || '0', 10) || 0
        const vramUsedMb = Number.parseInt(firstParts[3] || '0', 10) || 0
        const vramFreeMb = Number.parseInt(firstParts[4] || '0', 10) || 0
        const utilPct = Number.parseInt(firstParts[5] || '0', 10) || 0
        const tempC = Number.parseInt(firstParts[6] || '0', 10) || 0
        const highTemp = tempC >= 90
        const warnTemp = tempC >= 82
        const status = highTemp ? 'fail' : warnTemp ? 'warn' : 'pass'

        checks.push({
          id: 'L1-GPU-01',
          layer: 'L1',
          title: 'Host Hardware GPU Status (nvidia-smi)',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: `${lines.length} GPU(s) NVIDIA (${gpuName}), driver ${driverVer}, VRAM ${vramUsedMb}/${vramTotalMb} MiB, ${tempC}°C.`,
          evidence: {
            gpu_vendor: 'nvidia',
            gpu_count: lines.length,
            gpu_model: gpuName,
            driver_version: driverVer,
            vram_total_mb: vramTotalMb,
            vram_used_mb: vramUsedMb,
            vram_free_mb: vramFreeMb,
            gpu_util_pct: utilPct,
            gpu_temp_c: tempC
          },
          recommendation: highTemp ? 'Temperatura crítica de GPU: revisar refrigeración/throttling térmico.' : undefined,
          durationMs: Date.now() - t0
        })
      }
    } catch {
      checks.push({
        id: 'L1-GPU-01',
        layer: 'L1',
        title: 'Host Hardware GPU Status (nvidia-smi)',
        status: 'skip',
        severity: 'info',
        summary: hasNvidiaDev
          ? 'nvidia-smi no disponible dentro del contenedor backend (verificar telemetría en L3/L4).'
          : 'No se detectó GPU NVIDIA (/dev/nvidiactl ausente); check omitido (AMD/Intel/sin GPU).',
        evidence: {
          nvidia_dev_present: hasNvidiaDev,
          nvidia_smi_available: false
        },
        durationMs: Date.now() - t0
      })
    }
  }

  // 4. L1-NET-01: Sidecar netns/pidns parity & loopback ports (9443, 9444, 9454)
  {
    const t0 = Date.now()
    const selfNetns = readNamespaceInode('/proc/self/ns/net')
    const selfPidns = readNamespaceInode('/proc/self/ns/pid')
    const infiniMeta = readDaemonMeta('/run/infinigpu-dbus/daemon-meta.json')
    const heliosMeta = readDaemonMeta('/run/helios/daemon-meta.json')

    const [p9443, p9444, p9454] = await Promise.all([
      probeLoopbackTcp(9443),
      probeLoopbackTcp(9444),
      probeLoopbackTcp(9454)
    ])

    const netnsMatchInfini =
      infiniMeta?.netns_inode != null && selfNetns !== null
        ? String(infiniMeta.netns_inode) === selfNetns
        : true
    const netnsMatchHelios =
      heliosMeta?.netns_inode != null && selfNetns !== null
        ? String(heliosMeta.netns_inode) === selfNetns
        : true
    const pidnsMatchInfini =
      infiniMeta?.pidns_inode != null && selfPidns !== null
        ? String(infiniMeta.pidns_inode) === selfPidns
        : true
    const pidnsMatchHelios =
      heliosMeta?.pidns_inode != null && selfPidns !== null
        ? String(heliosMeta.pidns_inode) === selfPidns
        : true

    const infiniGpuEnabled = (process.env.INFINIGPU_ENABLED ?? 'false').toLowerCase() === 'true'
    const anyOrphan = !netnsMatchInfini || !netnsMatchHelios || !pidnsMatchInfini || !pidnsMatchHelios
    const portsDown = infiniGpuEnabled && (!p9444.ok || !p9443.ok)

    const status = anyOrphan || portsDown ? 'fail' : (!p9444.ok && !p9454.ok ? 'warn' : 'pass')

    checks.push({
      id: 'L1-NET-01',
      layer: 'L1',
      title: 'Sidecar Netns/Pidns Parity & Loopback Control Ports',
      status,
      severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
      summary:
        anyOrphan
          ? 'Divergencia de netns/pidns detectada entre infinibay-backend y los sidecars GPU (service:backend huérfano).'
          : portsDown
            ? `Puerto(s) InfiniGPU loopback cerrados (9443=${p9443.ok}, 9444=${p9444.ok}).`
            : `Loopback sidecars: :9443=${p9443.ok}, :9444=${p9444.ok}, :9454=${p9454.ok}.`,
      evidence: {
        netns_match_infinigpu: netnsMatchInfini,
        pidns_match_infinigpu: pidnsMatchInfini,
        netns_match_helios: netnsMatchHelios,
        pidns_match_helios: pidnsMatchHelios,
        port_9443_ok: p9443.ok,
        port_9444_ok: p9444.ok,
        port_9454_ok: p9454.ok,
        port_9443_err: p9443.errCode,
        port_9444_err: p9444.errCode,
        port_9454_err: p9454.errCode
      },
      recommendation:
        status === 'fail'
          ? 'Recrear los sidecars: `docker compose up -d --no-deps --force-recreate infinigpu-host helios-host`.'
          : undefined,
      durationMs: Date.now() - t0
    })
  }

  // 5. L1-CLK-01: Host Clock Sanity
  {
    const t0 = Date.now()
    const nowMs = Date.now()
    const plausible = nowMs > Date.UTC(2024, 0, 1) && nowMs < Date.UTC(2040, 0, 1)
    let clocksource = 'unknown'
    try {
      clocksource = fs
        .readFileSync('/sys/devices/system/clocksource/clocksource0/current_clocksource', 'utf8')
        .trim()
    } catch {
      clocksource = 'unavailable'
    }

    checks.push({
      id: 'L1-CLK-01',
      layer: 'L1',
      title: 'Host Clock & Clocksource Sanity',
      status: plausible ? 'pass' : 'fail',
      severity: plausible ? 'info' : 'critical',
      summary: plausible
        ? `Reloj del host consistente (clocksource=${clocksource}).`
        : 'El reloj del sistema está fuera de rango válido (puede invalidar tickets HMAC y TLS).',
      evidence: {
        clock_plausible: plausible,
        clocksource,
        uptime_sec: Math.round(os.uptime())
      },
      durationMs: Date.now() - t0
    })
  }

  return checks
}
