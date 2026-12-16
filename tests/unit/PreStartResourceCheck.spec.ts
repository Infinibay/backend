import { checkResourcesForVmStart } from '../../app/services/PreStartResourceCheck'

function makePrismaMock (machine: any, opts: { runningPeers?: any[]; vfioHolder?: any } = {}) {
  return {
    machine: {
      findUnique: jest.fn().mockResolvedValue(machine),
      findFirst: jest.fn().mockResolvedValue(opts.vfioHolder ?? null),
      findMany: jest.fn().mockResolvedValue(opts.runningPeers ?? [])
    }
  } as any
}

describe('checkResourcesForVmStart', () => {
  const baseMachine = {
    id: 'vm-1',
    name: 'dev-gpu-01',
    status: 'off',
    ramGB: 8,
    gpuPciAddress: null,
    nodeId: 'node-master',
    template: { ram: 8 },
    node: { id: 'node-master', name: 'master', role: 'master', ram: 64 },
    configuration: {
      gpuMode: 'shared',
      gpuRenderNode: '/dev/dri/renderD128',
      gpuVramMinMb: 4096,
      graphicProtocol: 'infinigpu',
      diskPaths: ['/var/lib/infinization/disks/vm-1.qcow2']
    }
  }

  it('allows start when RAM, guaranteed GPU VRAM, and disk headroom are sufficient', async () => {
    const prisma = makePrismaMock(baseMachine, {
      runningPeers: [{ configuration: { gpuVramMinMb: 8192 } }]
    })
    const res = await checkResourcesForVmStart(prisma, 'vm-1', {
      readMemory: () => ({ totalMb: 65536, availableMb: 24576 }),
      listSharedGpus: async () => [
        { renderNode: '/dev/dri/renderD128', model: 'NVIDIA RTX A5000', vramUsableMb: 22016 }
      ],
      getFreeDiskBytes: () => 50 * 1024 * 1024 * 1024
    })
    expect(res).toEqual({ ok: true })
  })

  it('blocks start with INSUFFICIENT_RAM when host RAM is below VM requirement + host reserve', async () => {
    const prisma = makePrismaMock(baseMachine)
    const res = await checkResourcesForVmStart(prisma, 'vm-1', {
      // 6 GB available - 1 GB host reserve = 5 GB allocatable < 8 GB required
      readMemory: () => ({ totalMb: 16384, availableMb: 6144 }),
      listSharedGpus: async () => [],
      getFreeDiskBytes: () => 50 * 1024 * 1024 * 1024
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('INSUFFICIENT_RAM')
    expect(res.reason).toContain('Insufficient host RAM')
    expect(res.reason).toContain('8 GB')
  })

  it('blocks start with INSUFFICIENT_VRAM when guaranteed GPU VRAM floor would overflow usable VRAM', async () => {
    const prisma = makePrismaMock(baseMachine, {
      // 20 GB already reserved by running peers on a 21.5 GB GPU -> only 1.5 GB left < 4 GB required
      runningPeers: [
        { configuration: { gpuVramMinMb: 10240 } },
        { configuration: { gpuVramMinMb: 10240 } }
      ]
    })
    const res = await checkResourcesForVmStart(prisma, 'vm-1', {
      readMemory: () => ({ totalMb: 65536, availableMb: 32768 }),
      listSharedGpus: async () => [
        { renderNode: '/dev/dri/renderD128', model: 'NVIDIA RTX A5000', vramUsableMb: 22016 }
      ],
      getFreeDiskBytes: () => 50 * 1024 * 1024 * 1024
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('INSUFFICIENT_VRAM')
    expect(res.reason).toContain('Insufficient guaranteed GPU VRAM')
    expect(res.reason).toContain('NVIDIA RTX A5000')
  })

  it('blocks start with GPU_IN_USE when another running VM holds the same dedicated VFIO GPU', async () => {
    const vfioMachine = {
      ...baseMachine,
      gpuPciAddress: '0000:21:00.0',
      configuration: { ...baseMachine.configuration, gpuMode: 'vfio', gpuRenderNode: null }
    }
    const prisma = makePrismaMock(vfioMachine, {
      vfioHolder: { name: 'workstation-pro' }
    })
    const res = await checkResourcesForVmStart(prisma, 'vm-1', {
      readMemory: () => ({ totalMb: 65536, availableMb: 32768 }),
      getFreeDiskBytes: () => 50 * 1024 * 1024 * 1024
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('GPU_IN_USE')
    expect(res.reason).toContain('workstation-pro')
  })

  it('blocks start with INSUFFICIENT_DISK when disk headroom is below 256 MB', async () => {
    const prisma = makePrismaMock(baseMachine)
    const res = await checkResourcesForVmStart(prisma, 'vm-1', {
      readMemory: () => ({ totalMb: 65536, availableMb: 32768 }),
      listSharedGpus: async () => [
        { renderNode: '/dev/dri/renderD128', model: 'NVIDIA RTX A5000', vramUsableMb: 22016 }
      ],
      getFreeDiskBytes: () => 100 * 1024 * 1024 // 100 MB
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('INSUFFICIENT_DISK')
    expect(res.reason).toContain('Insufficient free disk space')
  })
})
