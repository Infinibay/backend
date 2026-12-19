import * as os from 'os'
import { PrismaClient } from '@prisma/client'
import { GpuPoolManager, SharedGpuInfo } from '@services/gpu/GpuPoolManager'

export interface BlueprintDensityParams {
  cores: number
  ram: number
  storage: number
  gpuEnabled?: boolean
  gpuMode?: string | null
  gpuVramMinMb?: number | null
  goldenImageId?: string | null
}

export interface NodeDensityResult {
  nodeId: string
  nodeName: string
  nodeStatus: string
  totalCores: number
  totalRamGb: number
  allocatedCores: number
  allocatedRamGb: number
  totalVramMb: number
  allocatedVramMb: number
  gpuCount: number
  gpuSummary: string
  maxVmsFit: number
  cpuUsagePct: number
  ramUsagePct: number
  vramUsagePct: number
  bottleneck: 'cpu' | 'ram' | 'vram' | 'none'
  estimatedBootSec: number
}

// Conservative default host reservations so density estimates reflect
// comfortable headroom rather than 100% overcommit.
const HOST_RESERVED_CORES = 2
const HOST_RESERVED_RAM_GB = 4
const ACTIVE_MACHINE_EXCLUDED_STATUSES = ['deleted', 'archived', 'error', 'delete_failed']

function clampPct (value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.min(100, Math.round(value))
}

function summarizeGpus (gpus: SharedGpuInfo[]): string {
  if (gpus.length === 0) return 'No shared GPU detected'
  const counts = new Map<string, number>()
  for (const gpu of gpus) {
    const label = (gpu.model || `${gpu.vendor || 'GPU'}`).trim()
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([label, count]) => (count > 1 ? `${count}× ${label}` : label))
    .join(', ')
}

export class BlueprintCapacityService {
  private readonly prisma: PrismaClient
  private readonly gpuPoolManager: Pick<GpuPoolManager, 'listSharedGpus'>

  constructor (
    prisma: PrismaClient,
    gpuPoolManager?: Pick<GpuPoolManager, 'listSharedGpus'>
  ) {
    this.prisma = prisma
    this.gpuPoolManager = gpuPoolManager ?? new GpuPoolManager(prisma)
  }

  async estimateDensity (input: BlueprintDensityParams): Promise<NodeDensityResult[]> {
    const reqCores = Math.max(1, Math.round(input.cores || 1))
    const reqRam = Math.max(1, Math.round(input.ram || 1))
    const wantsGpu = Boolean(input.gpuEnabled) && input.gpuMode !== 'none'
    const isPassthrough = wantsGpu && input.gpuMode === 'vfio'
    const reqVramMb = wantsGpu && !isPassthrough
      ? Math.max(512, Math.round(input.gpuVramMinMb ?? 2048))
      : 0

    let estimatedBootSec = 540 // Cold unattended ISO install (~9m)
    if (input.goldenImageId) {
      const goldenImage = await this.prisma.goldenImage.findUnique({
        where: { id: input.goldenImageId },
        select: { status: true }
      })
      if (goldenImage && goldenImage.status === 'published') {
        estimatedBootSec = 14
      } else if (goldenImage) {
        estimatedBootSec = 30
      }
    }

    const [nodes, activeMachines, sharedGpus] = await Promise.all([
      this.prisma.node.findMany({
        where: {
          status: { notIn: ['rejected', 'decommissioned'] }
        },
        orderBy: [{ role: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          role: true,
          status: true,
          cores: true,
          ram: true
        }
      }),
      this.prisma.machine.findMany({
        where: {
          status: { notIn: ACTIVE_MACHINE_EXCLUDED_STATUSES }
        },
        select: {
          nodeId: true,
          cpuCores: true,
          ramGB: true
        }
      }),
      this.safeListSharedGpus()
    ])

    const effectiveNodes = nodes.length > 0
      ? nodes
      : [{
        id: 'local-host',
        name: os.hostname() || 'local-node',
        role: 'master',
        status: 'online',
        cores: Math.max(2, os.cpus().length),
        // Match Node.ram schema unit (MB, per LocalNodeRegistrationService)
        ram: Math.max(4096, Math.round(os.totalmem() / (1024 ** 2)))
      }]

    // Aggregate current allocations per node (machines without nodeId attach to master/first node).
    const masterNodeId = effectiveNodes.find((n) => n.role === 'master')?.id ?? effectiveNodes[0].id
    const allocByNode = new Map<string, { cores: number, ramGb: number }>()
    for (const m of activeMachines) {
      const key = m.nodeId ?? masterNodeId
      const curr = allocByNode.get(key) ?? { cores: 0, ramGb: 0 }
      curr.cores += m.cpuCores || 0
      curr.ramGb += m.ramGB || 0
      allocByNode.set(key, curr)
    }

    return effectiveNodes.map((node) => {
      const totalCores = Math.max(1, node.cores || 1)
      // Node.ram is stored in MB (e.g. 64137 MB -> 63 GB).
      const totalRamGb = Math.max(1, Math.round((node.ram || 1024) / 1024))
      const alloc = allocByNode.get(node.id) ?? { cores: 0, ramGb: 0 }

      const usableCores = Math.max(1, totalCores - Math.min(HOST_RESERVED_CORES, Math.floor(totalCores / 4)))
      const usableRamGb = Math.max(1, totalRamGb - Math.min(HOST_RESERVED_RAM_GB, Math.floor(totalRamGb / 4)))

      const freeCores = Math.max(0, usableCores - alloc.cores)
      const freeRamGb = Math.max(0, usableRamGb - alloc.ramGb)

      const cpuFit = Math.floor(freeCores / reqCores)
      const ramFit = Math.floor(freeRamGb / reqRam)

      // Shared GPU telemetry is currently reported for the local master/GPU host.
      const nodeGpus = node.id === masterNodeId ? sharedGpus : []
      const totalVramMb = nodeGpus.reduce((sum, g) => sum + (g.vramUsableMb || g.vramTotalMb || 0), 0)
      const allocatedVramMb = nodeGpus.reduce((sum, g) => sum + (g.vramReservedMinMb || g.vramUsedMb || 0), 0)

      let gpuFit = Number.POSITIVE_INFINITY
      if (wantsGpu) {
        if (nodeGpus.length === 0) {
          gpuFit = 0
        } else if (isPassthrough) {
          const freeDevices = nodeGpus.filter((g) => g.activeVmCount === 0).length
          gpuFit = freeDevices
        } else {
          // Respect both per-GPU slot caps and usable VRAM slice
          const slotFit = nodeGpus.reduce((sum, g) => {
            const slotsLeft = Math.max(0, (g.maxSharedVms || 4) - (g.activeVmCount || 0))
            const freeOnGpu = Math.max(0, (g.vramUsableMb || g.vramTotalMb || 0) - (g.vramReservedMinMb || 0))
            const vramFitOnGpu = Math.floor(freeOnGpu / reqVramMb)
            return sum + Math.min(slotsLeft, vramFitOnGpu)
          }, 0)
          gpuFit = slotFit
        }
      }

      const maxVmsFit = Math.max(0, Math.min(cpuFit, ramFit, gpuFit))

      let bottleneck: 'cpu' | 'ram' | 'vram' | 'none' = 'none'
      if (wantsGpu && gpuFit <= cpuFit && gpuFit <= ramFit) {
        bottleneck = 'vram'
      } else if (cpuFit <= ramFit) {
        bottleneck = 'cpu'
      } else {
        bottleneck = 'ram'
      }

      // Projected host utilization after adding 1 VM of this blueprint.
      const projCores = alloc.cores + reqCores
      const projRam = alloc.ramGb + reqRam
      const projVram = wantsGpu
        ? allocatedVramMb + (isPassthrough ? totalVramMb : reqVramMb)
        : allocatedVramMb

      return {
        nodeId: node.id,
        nodeName: node.name,
        nodeStatus: node.status,
        totalCores,
        totalRamGb,
        allocatedCores: alloc.cores,
        allocatedRamGb: alloc.ramGb,
        totalVramMb,
        allocatedVramMb,
        gpuCount: nodeGpus.length,
        gpuSummary: summarizeGpus(nodeGpus),
        maxVmsFit,
        cpuUsagePct: clampPct((projCores / totalCores) * 100),
        ramUsagePct: clampPct((projRam / totalRamGb) * 100),
        vramUsagePct: totalVramMb > 0 ? clampPct((projVram / totalVramMb) * 100) : (wantsGpu ? 100 : 0),
        bottleneck,
        estimatedBootSec
      }
    })
  }

  private async safeListSharedGpus (): Promise<SharedGpuInfo[]> {
    try {
      return await this.gpuPoolManager.listSharedGpus()
    } catch {
      return []
    }
  }
}
