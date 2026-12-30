import * as fs from 'fs'
import * as net from 'net'
import * as path from 'path'
import type { DiagnosticCheckResult, DiagnosticRunOptions, DiagnosticVmContext } from '../types'

const HFB0_MAGIC_LE = 0x48464230 // "HFB0"
const HAU0_MAGIC_BE = 0x48415530 // "HAU0" numeric constant
const HAU0_MAGIC_ASCII_LE = 0x30554148 // "HAU0" LE ASCII bytes

export interface ParsedHau0Header {
  magicOk: boolean
  version: number
  flags: number
  pbSampleRate: number
  pbChannels: number
  pbRingSize: number
  pbWritePos: number
  pbReadPos: number
  pbBufferedBytes: number
  pbOverrun: boolean
  capSampleRate: number
  capChannels: number
  capRingSize: number
  capWritePos: number
  capReadPos: number
  capBufferedBytes: number
  capOverrun: boolean
  shutdownFlag: boolean
}

/**
 * Pure read-only parser for the HAU0 audio shared memory header (bytes 0x00..0x148 ONLY).
 * ZERO audio PCM samples are ever read (rings start at >= 0x1000).
 */
export function parseHau0Header (buf: Buffer): ParsedHau0Header {
  if (buf.length < 0x148) {
    return {
      magicOk: false,
      version: 0,
      flags: 0,
      pbSampleRate: 0,
      pbChannels: 0,
      pbRingSize: 0,
      pbWritePos: 0,
      pbReadPos: 0,
      pbBufferedBytes: 0,
      pbOverrun: false,
      capSampleRate: 0,
      capChannels: 0,
      capRingSize: 0,
      capWritePos: 0,
      capReadPos: 0,
      capBufferedBytes: 0,
      capOverrun: false,
      shutdownFlag: false
    }
  }
  const magic = buf.readUInt32LE(0x00)
  const magicOk = magic === HAU0_MAGIC_BE || magic === HAU0_MAGIC_ASCII_LE
  const version = buf.readUInt32LE(0x04)
  const flags = buf.readUInt32LE(0x08)
  const pbSampleRate = buf.readUInt32LE(0x10)
  const pbChannels = buf.readUInt32LE(0x14)
  const pbRingSize = Number(buf.readBigUInt64LE(0x28))
  const pbWritePos = Number(buf.readBigUInt64LE(0x40))
  const pbReadPos = Number(buf.readBigUInt64LE(0x80))
  const pbBufferedBytes = pbWritePos >= pbReadPos ? pbWritePos - pbReadPos : 0
  const pbOverrun = pbRingSize > 0 && pbBufferedBytes > pbRingSize

  const capSampleRate = buf.readUInt32LE(0xc0)
  const capChannels = buf.readUInt32LE(0xc4)
  const capRingSize = Number(buf.readBigUInt64LE(0xd8))
  const capWritePos = Number(buf.readBigUInt64LE(0x100))
  const capReadPos = Number(buf.readBigUInt64LE(0x140))
  const capBufferedBytes = capWritePos >= capReadPos ? capWritePos - capReadPos : 0
  const capOverrun = capRingSize > 0 && capBufferedBytes > capRingSize

  return {
    magicOk,
    version,
    flags,
    pbSampleRate,
    pbChannels,
    pbRingSize,
    pbWritePos,
    pbReadPos,
    pbBufferedBytes,
    pbOverrun,
    capSampleRate,
    capChannels,
    capRingSize,
    capWritePos,
    capReadPos,
    capBufferedBytes,
    capOverrun,
    shutdownFlag: (flags & 4) !== 0
  }
}

export interface HyperionDebugDeviceEntry {
  name: string
  reads?: number
  writes?: number
  irqs?: number
  last_off?: number
  last_val?: number
  last_ts_ms?: number
}

export interface ParsedHfb0Header {
  magicOk: boolean
  version: number
  width: number
  height: number
  stride: number
  pixelFormat: string
  activeIndex: number
  frameSeq: number
  flags: number
}

export function parseHfb0Header (buf: Buffer): ParsedHfb0Header {
  if (buf.length < 0x54) {
    return {
      magicOk: false,
      version: 0,
      width: 0,
      height: 0,
      stride: 0,
      pixelFormat: 'unknown',
      activeIndex: 0,
      frameSeq: 0,
      flags: 0
    }
  }
  const magic = buf.readUInt32LE(0x00)
  const version = buf.readUInt32LE(0x04)
  const width = buf.readUInt32LE(0x08)
  const height = buf.readUInt32LE(0x0c)
  const stride = buf.readUInt32LE(0x10)
  const fmtRaw = buf.readUInt32LE(0x14)
  const activeIndex = buf.readUInt32LE(0x1c)
  const frameSeq = Number(buf.readBigUInt64LE(0x20))
  const flags = buf.readUInt32LE(0x50)
  const pixelFormat = fmtRaw === 1 ? 'bgra' : fmtRaw === 2 ? 'rgba' : `fmt_${fmtRaw}`

  return {
    magicOk: magic === HFB0_MAGIC_LE,
    version,
    width,
    height,
    stride,
    pixelFormat,
    activeIndex,
    frameSeq,
    flags
  }
}

function resolveHyperionCtlSocket (vm: DiagnosticVmContext): string | null {
  const runDir = (process.env.INFINIBAY_HYPERION_RUN_DIR || '/run/hyperion').replace(/\/+$/, '')
  const candidates = [
    vm.configuration?.qmpSocketPath || '',
    path.join(runDir, `${vm.vmId}.ctl`),
    path.join(runDir, `${vm.vmId}.sock`),
    path.join(runDir, `${vm.internalName}.ctl`),
    path.join(runDir, `${vm.internalName}.sock`)
  ].filter(Boolean)

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      // continue
    }
  }

  // Fallback scan of /run/hyperion/*.ctl matching vmId or internalName
  try {
    if (fs.existsSync(runDir)) {
      const files = fs.readdirSync(runDir)
      for (const f of files) {
        if ((f.endsWith('.ctl') || f.endsWith('.sock')) && (f.includes(vm.vmId) || f.includes(vm.internalName))) {
          return path.join(runDir, f)
        }
      }
    }
  } catch {
    // ignore
  }
  return null
}

/**
 * Lightweight one-shot NDJSON RPC over HyperionCtl Unix socket (`hyperionctl/1.0`).
 */
function callHyperionCtl (
  socketPath: string,
  op: string,
  timeoutMs = 1500,
  extraPayload: Record<string, unknown> = {},
  customId?: string | number
): Promise<{
  ok: boolean
  result?: Record<string, unknown>
  error?: string
  rttMs: number
  echoedId?: string | number
}> {
  return new Promise((resolve) => {
    const start = Date.now()
    const reqId: string | number = customId !== undefined ? customId : `diag-${op}-${Date.now()}`
    const sock = net.createConnection({ path: socketPath })
    let buffer = ''
    let settled = false

    const finish = (payload: {
      ok: boolean
      result?: Record<string, unknown>
      error?: string
      echoedId?: string | number
    }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve({ ...payload, rttMs: Date.now() - start })
    }

    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)

    sock.once('connect', () => {
      sock.write(JSON.stringify({ id: reqId, op, ...extraPayload }) + '\n')
    })

    sock.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) {
          try {
            const msg = JSON.parse(line) as {
              id?: string | number
              event?: string
              ok?: boolean
              result?: Record<string, unknown>
              error?: string
            }
            // Ignore unsolicited HELLO / async events
            if (msg.event && msg.id === undefined) {
              nl = buffer.indexOf('\n')
              continue
            }
            if (String(msg.id) === String(reqId) || msg.id === '0' || msg.ok !== undefined) {
              finish({
                ok: Boolean(msg.ok),
                result: msg.result,
                error: msg.error,
                echoedId: msg.id
              })
              return
            }
          } catch {
            // ignore malformed line
          }
        }
        nl = buffer.indexOf('\n')
      }
    })

    sock.once('error', (err: Error) => {
      finish({ ok: false, error: err.message })
    })
  })
}

function readFirstBytes (filePath: string, length: number): Buffer | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(length)
    const bytesRead = fs.readSync(fd, buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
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

export async function collectL2Vmm (
  vm: DiagnosticVmContext,
  options: DiagnosticRunOptions = {}
): Promise<DiagnosticCheckResult[]> {
  const checks: DiagnosticCheckResult[] = []
  const isRunning = vm.status.toLowerCase() === 'running'
  const isHyperion = (process.env.INFINIBAY_HYPERVISOR ?? 'hyperion').trim().toLowerCase() === 'hyperion'

  // 1. L2-VMM-01: HyperionCtl vm.status
  const ctlSock = resolveHyperionCtlSocket(vm)
  let debugDevicesResp: Record<string, unknown> | null = null

  {
    const t0 = Date.now()
    if (!isRunning) {
      checks.push({
        id: 'L2-VMM-01',
        layer: 'L2',
        title: 'Hyperion VMM Control Socket & Runtime Status',
        status: 'skip',
        severity: 'info',
        summary: `El escritorio está en estado '${vm.status}'; se omite consulta HyperionCtl en vivo.`,
        evidence: { vm_status: vm.status, hypervisor: isHyperion ? 'hyperion' : 'qemu' },
        durationMs: Date.now() - t0
      })
    } else if (!ctlSock) {
      checks.push({
        id: 'L2-VMM-01',
        layer: 'L2',
        title: 'Hyperion VMM Control Socket & Runtime Status',
        status: isHyperion ? 'fail' : 'skip',
        severity: isHyperion ? 'critical' : 'info',
        summary: isHyperion
          ? 'No se encontró el socket HyperionCtl (.ctl/.sock) para un escritorio en estado running.'
          : 'Hypervisor QEMU activo; HyperionCtl omitido.',
        evidence: {
          hypervisor: isHyperion ? 'hyperion' : 'qemu',
          ctl_socket_found: false
        },
        recommendation: isHyperion
          ? 'Verificar si el proceso Hyperion sigue vivo y si `/run/hyperion` está compartido correctamente.'
          : undefined,
        durationMs: Date.now() - t0
      })
    } else {
      const statusResp = await callHyperionCtl(ctlSock, 'vm.status', 1500, {}, 42)
      const runtimeState = String(statusResp.result?.state ?? (statusResp.result?.running ? 'running' : 'unknown'))
      if (options.sharedState) {
        options.sharedState.hyperionRuntimeState = statusResp.ok ? runtimeState : 'unreachable'
      }

      checks.push({
        id: 'L2-VMM-01',
        layer: 'L2',
        title: 'Hyperion VMM Control Socket & Runtime Status',
        status: statusResp.ok ? 'pass' : 'fail',
        severity: statusResp.ok ? 'info' : 'critical',
        summary: statusResp.ok
          ? `HyperionCtl operativo (estado=${runtimeState}, RTT=${statusResp.rttMs} ms).`
          : `Error consultando vm.status en HyperionCtl (${statusResp.error ?? 'unknown'}).`,
        evidence: {
          ctl_socket_found: true,
          ctl_ok: statusResp.ok,
          ctl_rtt_ms: statusResp.rttMs,
          vm_state: runtimeState
        },
        durationMs: Date.now() - t0
      })

      // L2-CTL-01: Verify HyperionCtl echoes numeric id: 42 on vm.status
      const numericExactMatch = typeof statusResp.echoedId === 'number' && statusResp.echoedId === 42
      const stringCoercedMatch = typeof statusResp.echoedId === 'string' && statusResp.echoedId === '42'
      const ctlIdStatus = !statusResp.ok
        ? 'fail'
        : numericExactMatch
          ? 'pass'
          : stringCoercedMatch
            ? 'warn'
            : 'fail'

      checks.push({
        id: 'L2-CTL-01',
        layer: 'L2',
        title: 'HyperionCtl Numeric Request-ID Echo Contract (id: 42)',
        status: ctlIdStatus,
        severity: ctlIdStatus === 'fail' ? 'critical' : ctlIdStatus === 'warn' ? 'warning' : 'info',
        summary: numericExactMatch
          ? `HyperionCtl devolvió exactamente id numérico 42 (RTT=${statusResp.rttMs} ms).`
          : stringCoercedMatch
            ? 'HyperionCtl devolvió id="42" como string en lugar de número 42.'
            : `HyperionCtl no respetó el eco de id numérico 42 (recibido=${String(statusResp.echoedId ?? 'undefined')}).`,
        evidence: {
          numeric_id_sent: 42,
          echoed_id_type: typeof statusResp.echoedId,
          echoed_id_exact_match: numericExactMatch,
          echoed_id_string_match: stringCoercedMatch,
          ctl_rtt_ms: statusResp.rttMs
        },
        durationMs: statusResp.rttMs
      })

      if (statusResp.ok) {
        const devResp = await callHyperionCtl(ctlSock, 'vm.debug.devices')
        if (devResp.ok && devResp.result) {
          debugDevicesResp = devResp.result
        }
      }
    }
  }

  // 2. L2-VSOCK-01: virtio-vsock status (0x0B stuck vs 0x0F DRIVER_OK) & PCI/MMIO health
  {
    const t0 = Date.now()
    if (!isRunning || !debugDevicesResp) {
      checks.push({
        id: 'L2-VSOCK-01',
        layer: 'L2',
        title: 'VirtIO-Vsock Driver Status & PCI/MMIO Device Health',
        status: 'skip',
        severity: 'info',
        summary: 'Telemetría vm.debug.devices no disponible (VM detenida o HyperionCtl no soportado).',
        evidence: { debug_devices_available: false },
        durationMs: Date.now() - t0
      })
    } else {
      const devices = Array.isArray(debugDevicesResp.devices)
        ? (debugDevicesResp.devices as HyperionDebugDeviceEntry[])
        : []
      const unmappedMmio = Number(debugDevicesResp.unmapped_mmio_count ?? 0) || 0
      const resetCount = Number(debugDevicesResp.reset_count ?? 0) || 0
      const uptimeMs = Number(debugDevicesResp.uptime_ms ?? 0) || 0

      const vsockDev = devices.find(d => typeof d.name === 'string' && d.name.toLowerCase().includes('vsock'))
      if (!vsockDev) {
        checks.push({
          id: 'L2-VSOCK-01',
          layer: 'L2',
          title: 'VirtIO-Vsock Driver Status & PCI/MMIO Device Health',
          status: 'warn',
          severity: 'warning',
          summary: `vm.debug.devices reportó ${devices.length} dispositivos pero sin actividad registrada para virtio-vsock.`,
          evidence: {
            device_count: devices.length,
            vsock_device_seen: false,
            unmapped_mmio_count: unmappedMmio,
            reset_count: resetCount,
            uptime_ms: uptimeMs
          },
          durationMs: Date.now() - t0
        })
      } else {
        const lastVal = Number(vsockDev.last_val ?? 0)
        const lastOff = Number(vsockDev.last_off ?? 0)
        const statusHex = `0x${lastVal.toString(16).toUpperCase().padStart(2, '0')}`
        const isDriverOk = (lastVal & 0x0f) === 0x0f && (lastVal & 0x80) === 0
        const isFailedBit = (lastVal & 0x80) !== 0
        // Stuck at 0x0B (ACKNOWLEDGE|DRIVER|FEATURES_OK) after boot > 20s
        const isStuckPreDriverOk = !isDriverOk && (lastVal === 0x0b || isFailedBit || uptimeMs > 20_000)

        if (options.sharedState) {
          options.sharedState.hyperionVsockStatusHex = statusHex
        }

        const status = isStuckPreDriverOk ? 'fail' : isDriverOk ? 'pass' : 'warn'
        checks.push({
          id: 'L2-VSOCK-01',
          layer: 'L2',
          title: 'VirtIO-Vsock Driver Status & PCI/MMIO Device Health',
          status,
          severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
          summary: isDriverOk
            ? `virtio-vsock operativo (last_val=${statusHex} DRIVER_OK, irqs=${vsockDev.irqs ?? 0}).`
            : `virtio-vsock atascado en ${statusHex} (esperado 0x0F DRIVER_OK; reads=${vsockDev.reads ?? 0}, writes=${vsockDev.writes ?? 0}, irqs=${vsockDev.irqs ?? 0}).`,
          evidence: {
            vsock_device_seen: true,
            vsock_status_hex: statusHex,
            vsock_driver_ok: isDriverOk,
            vsock_reads: Number(vsockDev.reads ?? 0),
            vsock_writes: Number(vsockDev.writes ?? 0),
            vsock_irqs: Number(vsockDev.irqs ?? 0),
            vsock_last_off_hex: `0x${lastOff.toString(16).toUpperCase()}`,
            unmapped_mmio_count: unmappedMmio,
            reset_count: resetCount,
            uptime_ms: uptimeMs
          },
          recommendation:
            status === 'fail'
              ? 'Verificar VirtioSocketWSP y viosock.sys dentro del guest Windows 11, así como asignación de vector MSI-X 0 en Hyperion.'
              : undefined,
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 2b. L2-VSOCK-02: HyperionCtl vm.debug.trace_tail (when Debug Mode is active)
  {
    const t0 = Date.now()
    if (!options.debugModeActive || !isRunning || !ctlSock) {
      checks.push({
        id: 'L2-VSOCK-02',
        layer: 'L2',
        title: 'Hyperion Debug Trace Tail (vm.debug.trace_tail)',
        status: 'skip',
        severity: 'info',
        summary: !options.debugModeActive
          ? 'Debug Mode inactivo; recolección vm.debug.trace_tail omitida.'
          : 'VM detenida o socket HyperionCtl ausente; trace_tail omitido.',
        evidence: { debug_mode_active: Boolean(options.debugModeActive), ctl_available: Boolean(ctlSock) },
        durationMs: Date.now() - t0
      })
    } else {
      const traceResp = await callHyperionCtl(ctlSock, 'vm.debug.trace_tail', 1500, { limit: 64 })
      if (!traceResp.ok || !traceResp.result) {
        const unsupported = String(traceResp.error ?? '').toLowerCase().includes('unknown')
        checks.push({
          id: 'L2-VSOCK-02',
          layer: 'L2',
          title: 'Hyperion Debug Trace Tail (vm.debug.trace_tail)',
          status: unsupported ? 'skip' : 'warn',
          severity: unsupported ? 'info' : 'warning',
          summary: unsupported
            ? 'HyperionCtl no soporta vm.debug.trace_tail en esta versión.'
            : `Error consultando vm.debug.trace_tail (${traceResp.error ?? 'unknown'}).`,
          evidence: { trace_tail_ok: false, ctl_rtt_ms: traceResp.rttMs },
          durationMs: Date.now() - t0
        })
      } else {
        const events = Array.isArray(traceResp.result.events)
          ? (traceResp.result.events as Array<Record<string, unknown>>)
          : []
        const totalEvents = Number(traceResp.result.total_events ?? events.length) || 0
        const resetCount = Number(traceResp.result.reset_count ?? 0) || 0
        const unmappedMmio = Number(traceResp.result.unmapped_mmio_count ?? 0) || 0

        const statusTransitions: string[] = []
        let vsockEvents = 0
        for (const ev of events) {
          const dev = String(ev.dev ?? ev.device ?? '').toLowerCase()
          const kind = String(ev.kind ?? ev.op ?? '').toLowerCase()
          if (dev.includes('vsock')) {
            vsockEvents++
            const val = ev.val ?? ev.value ?? ev.a
            if (typeof val === 'number') {
              statusTransitions.push(`0x${val.toString(16).toUpperCase().padStart(2, '0')}`)
            }
          } else if (kind.includes('status') || kind.includes('reset')) {
            statusTransitions.push(`${dev || 'vmm'}:${kind}`)
          }
        }

        const dedupTransitions = statusTransitions.slice(-12).join('->')
        const status = resetCount > 0 ? 'warn' : 'pass'
        checks.push({
          id: 'L2-VSOCK-02',
          layer: 'L2',
          title: 'Hyperion Debug Trace Tail (vm.debug.trace_tail)',
          status,
          severity: status === 'warn' ? 'warning' : 'info',
          summary: `Trace tail recolectado (${events.length} entradas, total=${totalEvents}, vsock_events=${vsockEvents}, resets=${resetCount}).`,
          evidence: {
            trace_tail_ok: true,
            trace_entries_count: events.length,
            total_events: totalEvents,
            vsock_trace_events: vsockEvents,
            reset_count: resetCount,
            unmapped_mmio_count: unmappedMmio,
            status_transitions: dedupTransitions || 'none'
          },
          durationMs: Date.now() - t0
        })
      }
    }
  }

  // 3. L2-HFB0-01: Shared Framebuffer HFB0 header (read-only metadata ONLY, zero pixel reads!)
  {
    const t0 = Date.now()
    const fbDir = (process.env.INFINIBAY_HYPERION_FB_DIR || '/dev/shm/hyperion').replace(/\/+$/, '')
    const fbCandidates = [
      path.join(fbDir, `${vm.vmId}.fb`),
      path.join(fbDir, `${vm.vmId}.hfb0`),
      path.join(fbDir, `${vm.internalName}.fb`)
    ]
    const fbPath = fbCandidates.find(p => fs.existsSync(p)) ?? null

    if (options.sharedState) {
      options.sharedState.hfb0Path = fbPath
    }

    if (!isRunning) {
      checks.push({
        id: 'L2-HFB0-01',
        layer: 'L2',
        title: 'HFB0 Shared Framebuffer Header Integrity',
        status: 'skip',
        severity: 'info',
        summary: 'VM detenida; verificación HFB0 omitida.',
        evidence: { hfb0_exists: Boolean(fbPath) },
        durationMs: Date.now() - t0
      })
    } else if (!fbPath) {
      checks.push({
        id: 'L2-HFB0-01',
        layer: 'L2',
        title: 'HFB0 Shared Framebuffer Header Integrity',
        status: isHyperion ? 'warn' : 'skip',
        severity: isHyperion ? 'warning' : 'info',
        summary: isHyperion
          ? 'No se encontró el archivo SHM HFB0 del framebuffer en /dev/shm/hyperion.'
          : 'No aplica a QEMU sin HFB0.',
        evidence: { hfb0_exists: false },
        durationMs: Date.now() - t0
      })
    } else {
      const hdrBuf = readFirstBytes(fbPath, 128)
      const parsed = hdrBuf ? parseHfb0Header(hdrBuf) : null
      const validGeom = Boolean(parsed && parsed.magicOk && parsed.width > 0 && parsed.height > 0 && parsed.stride >= parsed.width * 4)
      const shutdownFlag = Boolean(parsed && (parsed.flags & 4) !== 0)
      const status = !parsed || !parsed.magicOk || shutdownFlag ? 'fail' : validGeom ? 'pass' : 'warn'

      checks.push({
        id: 'L2-HFB0-01',
        layer: 'L2',
        title: 'HFB0 Shared Framebuffer Header Integrity',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: validGeom && !shutdownFlag
          ? `HFB0 válido (${parsed!.width}x${parsed!.height}, stride=${parsed!.stride}, fmt=${parsed!.pixelFormat}, seq=${parsed!.frameSeq}).`
          : 'Cabecera HFB0 inválida, sin geometría o marcada con flag SHUTDOWN.',
        evidence: {
          hfb0_exists: true,
          hfb0_magic_ok: parsed?.magicOk ?? false,
          hfb0_version: parsed?.version ?? 0,
          width: parsed?.width ?? 0,
          height: parsed?.height ?? 0,
          stride: parsed?.stride ?? 0,
          pixel_format: parsed?.pixelFormat ?? 'unknown',
          active_slot: parsed?.activeIndex ?? 0,
          frame_seq: parsed?.frameSeq ?? 0,
          shutdown_flag: shutdownFlag
        },
        durationMs: Date.now() - t0
      })
    }
  }

  // 4. L2-IVSHM-01: Helios SHM backing file existence & size
  {
    const t0 = Date.now()
    const shmDir = (process.env.HELIOS_SHM_DIR || '/dev/shm/helios').replace(/\/+$/, '')
    const shmCandidates = [
      path.join(shmDir, `${vm.vmId}.shm`),
      path.join(shmDir, `${vm.internalName}.shm`)
    ]
    const shmPath = shmCandidates.find(p => fs.existsSync(p)) ?? null
    if (options.sharedState) {
      options.sharedState.heliosShmPath = shmPath
    }

    const expectsGpu = (vm.configuration?.gpuMode ?? 'none').toLowerCase() === 'shared'
    if (!expectsGpu && !shmPath) {
      checks.push({
        id: 'L2-IVSHM-01',
        layer: 'L2',
        title: 'Helios IVSHMEM BAR2 Backing File',
        status: 'skip',
        severity: 'info',
        summary: 'El escritorio no tiene GPU compartida Helios habilitada.',
        evidence: { gpu_mode: vm.configuration?.gpuMode ?? 'none', shm_exists: false },
        durationMs: Date.now() - t0
      })
    } else if (!shmPath) {
      checks.push({
        id: 'L2-IVSHM-01',
        layer: 'L2',
        title: 'Helios IVSHMEM BAR2 Backing File',
        status: isRunning ? 'fail' : 'skip',
        severity: isRunning ? 'critical' : 'info',
        summary: isRunning
          ? 'Archivo SHM de Helios no encontrado en /dev/shm/helios para VM con gpuMode=shared.'
          : 'VM detenida; archivo SHM no activo.',
        evidence: { gpu_mode: vm.configuration?.gpuMode ?? 'none', shm_exists: false },
        recommendation: isRunning
          ? 'Confirmar que helios-host registró la VM y que `/dev/shm/helios` está compartido entre contenedores.'
          : undefined,
        durationMs: Date.now() - t0
      })
    } else {
      let sizeMb = 0
      try {
        const st = fs.statSync(shmPath)
        sizeMb = Math.round(st.size / (1024 * 1024))
      } catch {
        sizeMb = 0
      }
      const validSize = sizeMb >= 64
      checks.push({
        id: 'L2-IVSHM-01',
        layer: 'L2',
        title: 'Helios IVSHMEM BAR2 Backing File',
        status: validSize ? 'pass' : 'fail',
        severity: validSize ? 'info' : 'critical',
        summary: validSize
          ? `Archivo Helios SHM presente (${sizeMb} MiB).`
          : `Tamaño de archivo Helios SHM insuficiente (${sizeMb} MiB < 64 MiB).`,
        evidence: {
          shm_exists: true,
          shm_size_mb: sizeMb,
          size_valid: validSize
        },
        durationMs: Date.now() - t0
      })
    }
  }

  // 5. L2-HDA-01: HAU0 Audio Shared Memory Header Check (metadata ONLY — ZERO audio samples read!)
  {
    const t0 = Date.now()
    const shmDir = (process.env.INFINIBAY_HYPERION_FB_DIR || '/dev/shm/hyperion').replace(/\/+$/, '')
    const audioCandidates = [
      path.join(shmDir, `hyperion-audio-${vm.vmId}`),
      path.join(shmDir, `${vm.vmId}.audio`),
      path.join(shmDir, `hyperion-audio-${vm.internalName}`),
      path.join(shmDir, `${vm.internalName}.audio`)
    ]
    const audioPath = audioCandidates.find(p => fs.existsSync(p)) ?? null
    const audioEnabled = vm.configuration?.enableAudio !== false

    if (!isRunning || (!audioEnabled && !audioPath)) {
      checks.push({
        id: 'L2-HDA-01',
        layer: 'L2',
        title: 'Hyperion HAU0 Audio SHM Header Integrity (Zero Samples Read)',
        status: 'skip',
        severity: 'info',
        summary: !isRunning
          ? 'VM detenida; verificación de cabecera HAU0 omitida.'
          : 'Audio virtual deshabilitado en la configuración de la VM.',
        evidence: { audio_enabled: audioEnabled, hau0_exists: Boolean(audioPath) },
        durationMs: Date.now() - t0
      })
    } else if (!audioPath) {
      checks.push({
        id: 'L2-HDA-01',
        layer: 'L2',
        title: 'Hyperion HAU0 Audio SHM Header Integrity (Zero Samples Read)',
        status: isHyperion ? 'warn' : 'skip',
        severity: isHyperion ? 'warning' : 'info',
        summary: isHyperion
          ? 'Archivo SHM de audio HAU0 no encontrado en /dev/shm/hyperion.'
          : 'No aplica a hypervisor QEMU sin HAU0.',
        evidence: { audio_enabled: audioEnabled, hau0_exists: false },
        durationMs: Date.now() - t0
      })
    } else {
      // Read ONLY bytes 0x00..0x160 (strictly inside header; rings start at 0x1000)
      const hdrBuf = readFirstBytes(audioPath, 0x160)
      const parsed = hdrBuf ? parseHau0Header(hdrBuf) : null
      const badMagic = !parsed || !parsed.magicOk || parsed.shutdownFlag
      const hasOverrun = Boolean(parsed && (parsed.pbOverrun || parsed.capOverrun))
      const validRate = Boolean(parsed && parsed.pbSampleRate > 0 && parsed.pbChannels > 0)
      const status = badMagic ? 'fail' : (hasOverrun || !validRate ? 'warn' : 'pass')

      checks.push({
        id: 'L2-HDA-01',
        layer: 'L2',
        title: 'Hyperion HAU0 Audio SHM Header Integrity (Zero Samples Read)',
        status,
        severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
        summary: badMagic
          ? 'Cabecera HAU0 inválida o marcada con flag SHUTDOWN.'
          : hasOverrun
            ? `Overrun detectado en anillo HAU0 (pb_overrun=${parsed!.pbOverrun}, cap_overrun=${parsed!.capOverrun}).`
            : `HAU0 válido (pb=${parsed!.pbSampleRate}Hz/${parsed!.pbChannels}ch, cap=${parsed!.capSampleRate}Hz/${parsed!.capChannels}ch, overruns=0).`,
        evidence: {
          hau0_exists: true,
          hau0_magic_ok: parsed?.magicOk ?? false,
          hau0_version: parsed?.version ?? 0,
          pb_sample_rate: parsed?.pbSampleRate ?? 0,
          pb_channels: parsed?.pbChannels ?? 0,
          pb_buffered_bytes: parsed?.pbBufferedBytes ?? 0,
          pb_overrun: parsed?.pbOverrun ?? false,
          cap_sample_rate: parsed?.capSampleRate ?? 0,
          cap_channels: parsed?.capChannels ?? 0,
          cap_buffered_bytes: parsed?.capBufferedBytes ?? 0,
          cap_overrun: parsed?.capOverrun ?? false,
          shutdown_flag: parsed?.shutdownFlag ?? false
        },
        durationMs: Date.now() - t0
      })
    }
  }

  // 6. L2-BOOT-01: UEFI Firmware & virtio-win.iso Readability
  {
    const t0 = Date.now()
    const isReadable = (p: string): boolean => {
      try {
        fs.accessSync(p, fs.constants.R_OK)
        return true
      } catch {
        return false
      }
    }

    const configuredFirmware = vm.configuration?.uefiFirmware?.trim() || ''
    const defaultFirmwareCandidates = [
      '/usr/share/OVMF/OVMF_CODE.fd',
      '/usr/share/OVMF/OVMF_CODE_4M.fd',
      '/usr/share/OVMF/OVMF_CODE_4M.secboot.fd',
      '/usr/share/edk2/ovmf/OVMF_CODE.fd',
      '/usr/share/qemu/OVMF.fd'
    ]
    const configuredFirmwareReadable = configuredFirmware ? isReadable(configuredFirmware) : null
    const fallbackFirmwareFound = defaultFirmwareCandidates.some(isReadable)
    const uefiOk = configuredFirmware ? Boolean(configuredFirmwareReadable) : fallbackFirmwareFound

    const isWindows = /win/i.test(vm.os)
    const virtioWinCandidates = [
      process.env.VIRTIO_WIN_ISO_PATH || '',
      '/var/lib/infinibay/isos/virtio-win.iso',
      '/opt/infinibay/virtio-win.iso',
      '/usr/share/virtio-win/virtio-win.iso'
    ].filter(Boolean)
    const virtioWinReadable = virtioWinCandidates.some(isReadable)

    const firmwareFail = Boolean(configuredFirmware && !configuredFirmwareReadable)
    const bootWarn = !firmwareFail && (!uefiOk || (isWindows && vm.configuration?.setupComplete === false && !virtioWinReadable))
    const status = firmwareFail ? 'fail' : bootWarn ? 'warn' : 'pass'

    checks.push({
      id: 'L2-BOOT-01',
      layer: 'L2',
      title: 'UEFI Firmware & VirtIO-Win ISO Readability',
      status,
      severity: status === 'fail' ? 'critical' : status === 'warn' ? 'warning' : 'info',
      summary: firmwareFail
        ? 'El firmware UEFI configurado en la VM no existe o no es legible.'
        : bootWarn
          ? `Artefacto de arranque faltante (uefi_readable=${uefiOk}, virtio_win_iso_readable=${virtioWinReadable}).`
          : `Artefactos de arranque accesibles (uefi_readable=${uefiOk}, virtio_win_iso_readable=${virtioWinReadable}).`,
      evidence: {
        uefi_configured: Boolean(configuredFirmware),
        uefi_readable: uefiOk,
        secureboot_enabled: Boolean(vm.configuration?.secureboot),
        guest_os_windows: isWindows,
        virtio_win_iso_readable: virtioWinReadable
      },
      recommendation: status !== 'pass'
        ? 'Verificar permisos de OVMF_CODE.fd y disponibilidad de virtio-win.iso en `/var/lib/infinibay/isos/`.'
        : undefined,
      durationMs: Date.now() - t0
    })
  }

  return checks
}
