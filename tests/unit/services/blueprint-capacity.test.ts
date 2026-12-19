import { BlueprintCapacityService } from '@services/BlueprintCapacityService'
import { SharedGpuInfo } from '@services/gpu/GpuPoolManager'

function makeMockPrisma ({
  nodes = [],
  machines = [],
  goldenImage = null
}: {
  nodes?: any[]
  machines?: any[]
  goldenImage?: any
}) {
  return {
    node: { findMany: jest.fn().mockResolvedValue(nodes) },
    machine: { findMany: jest.fn().mockResolvedValue(machines) },
    goldenImage: { findUnique: jest.fn().mockResolvedValue(goldenImage) }
  } as any
}

describe('BlueprintCapacityService', () => {
  it('computes CPU/RAM density and identifies bottleneck', async () => {
    const prisma = makeMockPrisma({
      nodes: [{ id: 'n1', name: 'node-01', role: 'master', status: 'online', cores: 32, ram: 128 * 1024 }],
      machines: [{ nodeId: 'n1', cpuCores: 8, ramGB: 32 }]
    })
    const gpuPool = { listSharedGpus: jest.fn().mockResolvedValue([]) }
    const svc = new BlueprintCapacityService(prisma, gpuPool)

    const res = await svc.estimateDensity({
      cores: 4,
      ram: 16,
      storage: 80,
      gpuEnabled: false
    })

    expect(res).toHaveLength(1)
    // usableCores = 30 -> freeCores = 22 -> floor(22/4) = 5
    // usableRam = 124 -> freeRam = 92 -> floor(92/16) = 5
    expect(res[0].maxVmsFit).toBe(5)
    expect(res[0].estimatedBootSec).toBe(540)
    expect(res[0].gpuCount).toBe(0)
  })

  it('respects multi-vendor shared InfiniGPU VRAM slices and slot limits', async () => {
    const gpus: SharedGpuInfo[] = [
      {
        renderNode: '/dev/dri/renderD128',
        nodeName: 'renderD128',
        pciBus: '0000:01:00.0',
        vendor: 'AMD',
        model: 'Radeon PRO W7900',
        sharedReady: true,
        vramTotalMb: 24576,
        vramUsedMb: 2048,
        vramUsableMb: 22528,
        vramReservedMinMb: 4096,
        vramAllocatedCurrentMb: 4096,
        vramBurstFreeMb: 18432,
        utilizationPercent: 12,
        activeVmCount: 1,
        maxSharedVms: 4
      },
      {
        renderNode: '/dev/dri/renderD129',
        nodeName: 'renderD129',
        pciBus: '0000:02:00.0',
        vendor: 'AMD',
        model: 'Radeon PRO W7900',
        sharedReady: true,
        vramTotalMb: 24576,
        vramUsedMb: 0,
        vramUsableMb: 22528,
        vramReservedMinMb: 0,
        vramAllocatedCurrentMb: 0,
        vramBurstFreeMb: 22528,
        utilizationPercent: 0,
        activeVmCount: 0,
        maxSharedVms: 4
      }
    ]

    const prisma = makeMockPrisma({
      nodes: [{ id: 'n1', name: 'gpu-node', role: 'master', status: 'online', cores: 64, ram: 512 * 1024 }],
      goldenImage: { status: 'published' }
    })
    const gpuPool = { listSharedGpus: jest.fn().mockResolvedValue(gpus) }
    const svc = new BlueprintCapacityService(prisma, gpuPool)

    const res = await svc.estimateDensity({
      cores: 8,
      ram: 32,
      storage: 200,
      gpuEnabled: true,
      gpuMode: 'shared',
      gpuVramMinMb: 8192,
      goldenImageId: 'gi-1'
    })

    // GPU1 free VRAM: 18432 -> floor(18432/8192) = 2 (slots left = 3)
    // GPU2 free VRAM: 22528 -> floor(22528/8192) = 2 (slots left = 4)
    // Total GPU fit = 4, CPU fit = 7, RAM fit = 15 -> maxVmsFit = 4, bottleneck = 'vram'
    expect(res[0].maxVmsFit).toBe(4)
    expect(res[0].bottleneck).toBe('vram')
    expect(res[0].gpuSummary).toBe('2× Radeon PRO W7900')
    expect(res[0].estimatedBootSec).toBe(14)
  })

  it('falls back to local host specs when no Node rows exist', async () => {
    const prisma = makeMockPrisma({ nodes: [] })
    const gpuPool = { listSharedGpus: jest.fn().mockRejectedValue(new Error('no daemon')) }
    const svc = new BlueprintCapacityService(prisma, gpuPool)

    const res = await svc.estimateDensity({ cores: 2, ram: 4, storage: 40 })
    expect(res).toHaveLength(1)
    expect(res[0].nodeId).toBe('local-host')
    expect(res[0].totalCores).toBeGreaterThanOrEqual(2)
  })
})
