import 'reflect-metadata'
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals'
import { mockDeep } from 'jest-mock-extended'
import { Prisma, PrismaClient } from '@prisma/client'
import { NodePlacementService } from '../app/services/node/NodePlacementService'

describe('NodePlacementService HA spread & anti-affinity', () => {
  let prisma: ReturnType<typeof mockDeep<PrismaClient>>
  let service: NodePlacementService
  const savedMode = process.env.INFINIBAY_CLUSTER_MODE
  const savedNode = process.env.INFINIBAY_NODE_NAME

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
    service = new NodePlacementService(prisma as unknown as Prisma.TransactionClient)
    process.env.INFINIBAY_NODE_NAME = 'node-1'
    process.env.INFINIBAY_CLUSTER_MODE = 'ha'
  })

  afterEach(() => {
    if (savedMode === undefined) delete process.env.INFINIBAY_CLUSTER_MODE
    else process.env.INFINIBAY_CLUSTER_MODE = savedMode
    if (savedNode === undefined) delete process.env.INFINIBAY_NODE_NAME
    else process.env.INFINIBAY_NODE_NAME = savedNode
  })

  const now = new Date()

  it('removes isLocal bias in HA mode and spreads VMs to least-loaded node', async () => {
    prisma.node.findMany.mockResolvedValue([
      {
        id: 'n1',
        name: 'node-1',
        role: 'master',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: {},
        machines: [{ cpuCores: 2, ramGB: 4, diskSizeGB: 50 }]
      },
      {
        id: 'n2',
        name: 'node-2',
        role: 'compute',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: {},
        machines: []
      }
    ] as never)

    await expect(service.chooseNodeForMachine({
      cpuCores: 2,
      ramGB: 4,
      diskSizeGB: 50
    })).resolves.toBe('n2')
  })

  it('spreads pool VMs with anti-affinity across nodes even in non-HA mode', async () => {
    process.env.INFINIBAY_CLUSTER_MODE = 'single'
    prisma.node.findMany.mockResolvedValue([
      {
        id: 'n1',
        name: 'node-1',
        role: 'master',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: {},
        machines: [
          { cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: 'pool-a' },
          { cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: 'pool-a' }
        ]
      },
      {
        id: 'n2',
        name: 'node-2',
        role: 'compute',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: {},
        machines: [
          { cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: 'pool-a' },
          { cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: 'pool-other' }
        ]
      },
      {
        id: 'n3',
        name: 'node-3',
        role: 'compute',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: {},
        machines: [
          { cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: 'pool-other' },
          { cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: 'pool-other' }
        ]
      }
    ] as never)

    // n3 has 0 VMs from pool-a (even though it has 2 from pool-other)
    await expect(service.chooseNodeForMachine({
      cpuCores: 2,
      ramGB: 4,
      diskSizeGB: 50,
      poolId: 'pool-a'
    })).resolves.toBe('n3')
  })

  it('respects excludeNodeId, GPU labels, and skips witness nodes', async () => {
    prisma.node.findMany.mockResolvedValue([
      {
        id: 'n1',
        name: 'node-1',
        role: 'compute',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: { gpu: true, zone: 'rack-a' },
        machines: []
      },
      {
        id: 'n-witness',
        name: 'node-witness',
        role: 'witness',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: { gpu: true, zone: 'rack-a' },
        machines: []
      },
      {
        id: 'n2',
        name: 'node-2',
        role: 'compute',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: { gpu: false, zone: 'rack-a' },
        machines: []
      },
      {
        id: 'n3',
        name: 'node-3',
        role: 'compute',
        cores: 32,
        ram: 65536,
        lastHeartbeat: now,
        updatedAt: now,
        maintenanceMode: false,
        labels: { gpu: true, zone: 'rack-b' },
        machines: []
      }
    ] as never)

    // Excluding n1 + requiring GPU -> skips n-witness and n2 (no gpu), picks n3
    await expect(service.chooseNodeForMachine({
      cpuCores: 4,
      ramGB: 8,
      diskSizeGB: 100,
      requiresGpu: true
    }, 'n1')).resolves.toBe('n3')

    // Requiring zone=rack-a + GPU while excluding n1 -> no eligible compute node
    await expect(service.chooseNodeForMachine({
      cpuCores: 4,
      ramGB: 8,
      diskSizeGB: 100,
      requiresGpu: true,
      requiredLabels: { zone: 'rack-a' }
    }, 'n1')).resolves.toBeNull()
  })
})
