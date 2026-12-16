import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { PrismaClient } from '@prisma/client'
import { GpuPoolManager } from './gpu/GpuPoolManager'

export type ResourceDenialCode =
  | 'INSUFFICIENT_RAM'
  | 'INSUFFICIENT_VRAM'
  | 'GPU_IN_USE'
  | 'INSUFFICIENT_DISK'

export interface ResourceAdmissionResult {
  ok: boolean
  code?: ResourceDenialCode
  reason?: string
}

export interface HostMemorySnapshot {
  totalMb: number
  availableMb: number
}

const DEFAULT_HOST_RAM_RESERVE_MB = 1024
const DEFAULT_VM_VRAM_MIN_MB = 2048
const MIN_FREE_DISK_BYTES = 256 * 1024 * 1024 // 256 MiB

function formatGb (mb: number): string {
  const gb = mb / 1024
  return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(1)} GB`
}

/**
 * Reads real available RAM from Linux `/proc/meminfo` (`MemAvailable`),
 * which accurately accounts for reclaimable page cache unlike `os.freemem()`.
 * Falls back to `os.freemem()` on non-Linux hosts or if `/proc/meminfo` is unreadable.
 */
export function readHostMemoryMb (): HostMemorySnapshot {
  const fallbackTotal = Math.floor(os.totalmem() / (1024 * 1024))
  const fallbackAvail = Math.floor(os.freemem() / (1024 * 1024))
  try {
    const content = fs.readFileSync('/proc/meminfo', 'utf8')
    let totalKb: number | null = null
    let availKb: number | null = null
    for (const line of content.split('\n')) {
      if (line.startsWith('MemTotal:')) {
        const m = line.match(/(\d+)/)
        if (m) totalKb = Number.parseInt(m[1], 10)
      } else if (line.startsWith('MemAvailable:')) {
        const m = line.match(/(\d+)/)
        if (m) availKb = Number.parseInt(m[1], 10)
      }
      if (totalKb !== null && availKb !== null) break
    }
    if (totalKb !== null && availKb !== null) {
      return {
        totalMb: Math.floor(totalKb / 1024),
        availableMb: Math.floor(availKb / 1024)
      }
    }
  } catch {
    // Fall through to os.freemem()
  }
  return { totalMb: fallbackTotal, availableMb: fallbackAvail }
}

export interface PreStartCheckDeps {
  readMemory?: () => HostMemorySnapshot
  listSharedGpus?: () => Promise<Array<{
    renderNode: string
    model: string
    vramUsableMb: number
  }>>
  getFreeDiskBytes?: (dirPath: string) => number | null
}

function defaultGetFreeDiskBytes (dirPath: string): number | null {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(dirPath)
      return Number(stats.bavail) * Number(stats.bsize)
    }
  } catch {
    // Ignore if path does not exist or statfs is unavailable
  }
  return null
}

/**
 * Validates that the target host/node has sufficient RAM, guaranteed GPU VRAM
 * (or exclusive VFIO GPU), and disk headroom BEFORE spawning QEMU.
 * Returns `{ ok: true }` if the VM can safely start, or `{ ok: false, code, reason }`
 * with a clear operator-facing explanation.
 */
export async function checkResourcesForVmStart (
  prisma: PrismaClient,
  machineId: string,
  deps: PreStartCheckDeps = {}
): Promise<ResourceAdmissionResult> {
  if (process.env.INFINIBAY_DISABLE_RESOURCE_ADMISSION === 'true') {
    return { ok: true }
  }

  const machine = await prisma.machine.findUnique({
    where: { id: machineId },
    select: {
      id: true,
      name: true,
      status: true,
      ramGB: true,
      gpuPciAddress: true,
      nodeId: true,
      template: { select: { ram: true } },
      node: { select: { id: true, name: true, role: true, ram: true } },
      configuration: {
        select: {
          gpuMode: true,
          gpuRenderNode: true,
          gpuVramMinMb: true,
          graphicProtocol: true,
          diskPaths: true
        }
      }
    }
  })

  if (!machine) {
    return { ok: true }
  }

  // Idempotent: if already running, let startVM handle it.
  if (machine.status === 'running') {
    return { ok: true }
  }

  const hostReserveMb = Math.max(
    256,
    Number.parseInt(process.env.INFINIBAY_HOST_RAM_RESERVE_MB ?? String(DEFAULT_HOST_RAM_RESERVE_MB), 10) ||
      DEFAULT_HOST_RAM_RESERVE_MB
  )

  // 1. RAM admission check
  const isRemoteNode = Boolean(machine.node && machine.node.role !== 'master')
  const requiredRamGb = machine.ramGB ?? machine.template?.ram ?? 0
  const requiredRamMb = Math.round(requiredRamGb * 1024)
  if (requiredRamMb > 0) {
    let availableMb: number | null = null
    if (isRemoteNode && machine.node && machine.node.ram > 0) {
      const runningOnNode = await prisma.machine.findMany({
        where: {
          id: { not: machine.id },
          nodeId: machine.node.id,
          status: 'running'
        },
        select: { ramGB: true, template: { select: { ram: true } } }
      })
      const committedMb = runningOnNode.reduce(
        (sum, m) => sum + Math.round((m.ramGB ?? m.template?.ram ?? 0) * 1024),
        0
      )
      availableMb = Math.max(0, machine.node.ram * 1024 - committedMb)
    } else {
      const mem = (deps.readMemory ?? readHostMemoryMb)()
      availableMb = mem.availableMb
    }

    if (availableMb !== null) {
      const allocatableMb = Math.max(0, availableMb - hostReserveMb)
      if (requiredRamMb > allocatableMb) {
        return {
          ok: false,
          code: 'INSUFFICIENT_RAM',
          reason: `Insufficient host RAM to start "${machine.name}": requires ${formatGb(requiredRamMb)}, but only ${formatGb(allocatableMb)} is available (keeping ${formatGb(hostReserveMb)} reserved for the host OS). Stop another VM or reduce this VM's RAM.`
        }
      }
    }
  }

  // 2. Dedicated VFIO GPU conflict check
  if (machine.gpuPciAddress) {
    const holder = await prisma.machine.findFirst({
      where: {
        id: { not: machine.id },
        status: 'running',
        gpuPciAddress: machine.gpuPciAddress,
        ...(machine.nodeId ? { nodeId: machine.nodeId } : {})
      },
      select: { name: true }
    })
    if (holder) {
      return {
        ok: false,
        code: 'GPU_IN_USE',
        reason: `Dedicated GPU ${machine.gpuPciAddress} is currently in use by running VM "${holder.name}". Stop "${holder.name}" before starting "${machine.name}".`
      }
    }
  }

  // 3. InfiniGPU Shared elastic VRAM guaranteed-floor admission check
  const cfg = machine.configuration
  const isSharedGpu =
    cfg?.gpuMode === 'shared' || cfg?.graphicProtocol === 'infinigpu'
  if (isSharedGpu && cfg?.gpuRenderNode) {
    const requiredMinVramMb = cfg.gpuVramMinMb ?? DEFAULT_VM_VRAM_MIN_MB
    const listGpus = deps.listSharedGpus ?? (async () => {
      const pool = new GpuPoolManager(prisma)
      return pool.listSharedGpus()
    })

    try {
      const gpus = await listGpus()
      const targetGpu = gpus.find((g) => g.renderNode === cfg.gpuRenderNode)
      if (targetGpu && targetGpu.vramUsableMb > 0) {
        const runningPeers = await prisma.machine.findMany({
          where: {
            id: { not: machine.id },
            status: 'running',
            ...(machine.nodeId ? { nodeId: machine.nodeId } : {}),
            configuration: {
              gpuRenderNode: cfg.gpuRenderNode,
              OR: [
                { gpuMode: 'shared' },
                { graphicProtocol: 'infinigpu' }
              ]
            }
          },
          select: {
            configuration: { select: { gpuVramMinMb: true } }
          }
        })

        const peerReservedMinMb = runningPeers.reduce(
          (sum, peer) => sum + (peer.configuration?.gpuVramMinMb ?? DEFAULT_VM_VRAM_MIN_MB),
          0
        )
        const remainingMinMb = Math.max(0, targetGpu.vramUsableMb - peerReservedMinMb)

        if (requiredMinVramMb > remainingMinMb) {
          return {
            ok: false,
            code: 'INSUFFICIENT_VRAM',
            reason: `Insufficient guaranteed GPU VRAM on ${targetGpu.model} (${cfg.gpuRenderNode}) to start "${machine.name}": requires ${formatGb(requiredMinVramMb)} minimum, but only ${formatGb(remainingMinMb)} of ${formatGb(targetGpu.vramUsableMb)} usable remains unreserved by running VMs. Lower Minimum VRAM or stop another GPU VM.`
          }
        }
      }
    } catch {
      // If GPU telemetry is unreachable, do not falsely block startup; infinigpu-host enforces on connect.
    }
  }

  // 4. Disk headroom check (local node only)
  if (!isRemoteNode && Array.isArray(cfg?.diskPaths) && cfg.diskPaths.length > 0) {
    const firstEntry = cfg.diskPaths[0] as unknown
    const diskPath =
      typeof firstEntry === 'string'
        ? firstEntry
        : (firstEntry && typeof firstEntry === 'object' && 'path' in firstEntry && typeof (firstEntry as { path?: unknown }).path === 'string'
            ? (firstEntry as { path: string }).path
            : null)
    if (diskPath) {
      const freeBytes = (deps.getFreeDiskBytes ?? defaultGetFreeDiskBytes)(path.dirname(diskPath))
      if (freeBytes !== null && freeBytes < MIN_FREE_DISK_BYTES) {
        const freeMb = Math.floor(freeBytes / (1024 * 1024))
        return {
          ok: false,
          code: 'INSUFFICIENT_DISK',
          reason: `Insufficient free disk space to start "${machine.name}": only ${freeMb} MB free on disk storage (need at least 256 MB). Free up disk space before starting.`
        }
      }
    }
  }

  return { ok: true }
}
