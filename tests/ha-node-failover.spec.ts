import 'reflect-metadata'
import { NodeFailoverService } from '../app/services/ha/NodeFailoverService'
import { NodeHeartbeatService } from '../app/services/node/NodeHeartbeatService'
import { NODE_STALE_AFTER_MS } from '../app/services/node/NodeCapacity'
import { encryptBmcSecret, RedfishFencingClient } from '../app/services/ha/RedfishFencingClient'
import { HaResolver } from '../app/graphql/resolvers/HaResolver'

function createMockPrisma (overrides: Record<string, any> = {}): any {
  return {
    node: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({ id: 'new-node' })
    },
    machine: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({})
    },
    department: {
      update: jest.fn().mockResolvedValue({})
    },
    systemEvent: {
      create: jest.fn().mockResolvedValue({}),
      createMany: jest.fn().mockResolvedValue({ count: 1 })
    },
    notification: {
      create: jest.fn().mockResolvedValue({})
    },
    ...overrides
  }
}

describe('NodeFailoverService', () => {
  const baseNow = new Date()

  it('skips tick when this Control Plane is not the leader', async () => {
    const prisma = createMockPrisma()
    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => false, registerLeaderTask: jest.fn() },
      isSharedStorage: () => true,
      now: () => baseNow
    })

    const res = await svc.runFailoverTick()
    expect(res.skipped).toBe('not_leader')
    expect(prisma.node.findMany).not.toHaveBeenCalled()
  })

  it('marks node offline at 36s and waits for 40s grace before failover', async () => {
    const hb36sAgo = new Date(baseNow.getTime() - 36_000)
    const prisma = createMockPrisma()
    prisma.node.findMany.mockResolvedValueOnce([
      {
        id: 'node-2',
        name: 'compute-2',
        status: 'online',
        haFencingMode: 'self_fence',
        lastHeartbeat: hb36sAgo,
        leaseExpiresAt: new Date(hb36sAgo.getTime() + 35_000),
        fencedAt: null,
        bmcEndpoint: null,
        bmcUsername: null,
        bmcSecretEnc: null,
        machines: [{ id: 'vm-1', name: 'win11', status: 'running', cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: null, departmentId: null, gpuPciAddress: null, haEnabled: true, haStranded: false }],
        gatewayForDepartments: []
      }
    ])

    const startVM = jest.fn()
    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => true, registerLeaderTask: jest.fn() },
      dispatcher: { executorFor: jest.fn().mockResolvedValue({ startVM }) } as any,
      isSharedStorage: () => true,
      now: () => baseNow
    })

    const res = await svc.runFailoverTick()
    expect(prisma.node.update).toHaveBeenCalledWith({ where: { id: 'node-2' }, data: { status: 'offline' } })
    expect(res.outcomes[0].action).toBe('waiting_grace')
    expect(startVM).not.toHaveBeenCalled()
  })

  it('NEVER auto-restarts VMs when haFencingMode is manual — marks them haStranded', async () => {
    const hb50sAgo = new Date(baseNow.getTime() - 50_000)
    const prisma = createMockPrisma()
    prisma.node.findMany.mockResolvedValueOnce([
      {
        id: 'node-2',
        name: 'compute-2',
        status: 'offline',
        haFencingMode: 'manual',
        lastHeartbeat: hb50sAgo,
        leaseExpiresAt: new Date(hb50sAgo.getTime() + 35_000),
        fencedAt: null,
        bmcEndpoint: null,
        bmcUsername: null,
        bmcSecretEnc: null,
        machines: [{ id: 'vm-1', name: 'erp-vm', status: 'running', cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: null, departmentId: null, gpuPciAddress: null, haEnabled: true, haStranded: false }],
        gatewayForDepartments: []
      }
    ])

    const startVM = jest.fn()
    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => true, registerLeaderTask: jest.fn() },
      dispatcher: { executorFor: jest.fn().mockResolvedValue({ startVM }) } as any,
      isSharedStorage: () => true,
      now: () => baseNow
    })

    const res = await svc.runFailoverTick()
    expect(res.outcomes[0].action).toBe('stranded_manual')
    expect(res.outcomes[0].strandedMachineIds).toEqual(['vm-1'])
    expect(startVM).not.toHaveBeenCalled()
    expect(prisma.machine.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['vm-1'] } },
      data: { haStranded: true }
    })
    expect(prisma.systemEvent.createMany).toHaveBeenCalled()
    expect(prisma.notification.create).toHaveBeenCalled()
  })

  it('auto-restarts haEnabled VMs and fails over department gateway when self_fence lease expired + shared storage', async () => {
    const hb45sAgo = new Date(baseNow.getTime() - 45_000)
    const prisma = createMockPrisma()

    // 1st findMany: stale compute nodes in runFailoverTick
    // 2nd findMany: gateway failover candidates
    // 3rd findMany: NodePlacementService candidates
    prisma.node.findMany
      .mockResolvedValueOnce([
        {
          id: 'node-2',
          name: 'compute-2',
          status: 'offline',
          haFencingMode: 'self_fence',
          lastHeartbeat: hb45sAgo,
          leaseExpiresAt: new Date(hb45sAgo.getTime() + 35_000), // expired 10s ago (>= 5s safety margin)
          fencedAt: null,
          bmcEndpoint: null,
          bmcUsername: null,
          bmcSecretEnc: null,
          machines: [
            { id: 'vm-ha', name: 'critical-desktop', status: 'running', cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: null, departmentId: 'dept-1', gpuPciAddress: null, haEnabled: true, haStranded: false },
            { id: 'vm-noha', name: 'dev-box', status: 'running', cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: null, departmentId: null, gpuPciAddress: null, haEnabled: false, haStranded: false }
          ],
          gatewayForDepartments: [{ id: 'dept-1', name: 'Engineering' }]
        }
      ])
      .mockResolvedValueOnce([
        {
          id: 'node-3',
          name: 'compute-3',
          cores: 16,
          ram: 32768,
          lastHeartbeat: baseNow,
          updatedAt: baseNow,
          maintenanceMode: false,
          underlay: { vtepIp: '10.0.10.13', wgPubKey: 'pk', wgEndpoint: '10.0.10.13:51820' },
          machines: [{ departmentId: 'dept-1', cpuCores: 2, ramGB: 4, diskSizeGB: 50 }]
        }
      ])
      .mockResolvedValueOnce([
        {
          id: 'node-3',
          name: 'compute-3',
          cores: 16,
          ram: 32768,
          lastHeartbeat: baseNow,
          updatedAt: baseNow,
          maintenanceMode: false,
          labels: {},
          machines: []
        }
      ])

    const startVM = jest.fn().mockResolvedValue(undefined)
    const ensurePlacement = jest.fn().mockResolvedValue(undefined)
    const reconcileAll = jest.fn().mockResolvedValue(undefined)

    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => true, registerLeaderTask: jest.fn() },
      dispatcher: { executorFor: jest.fn().mockResolvedValue({ startVM }) } as any,
      overlayCoordinator: { ensurePlacement, reconcileAll } as any,
      isSharedStorage: () => true,
      now: () => baseNow
    })

    const res = await svc.runFailoverTick()
    expect(res.outcomes[0].action).toBe('fenced_and_recovered')
    expect(res.outcomes[0].recoveredMachineIds).toEqual(['vm-ha'])
    expect(res.outcomes[0].strandedMachineIds).toEqual(['vm-noha'])
    expect(res.outcomes[0].gatewayFailovers).toEqual([{ departmentId: 'dept-1', newGatewayNodeId: 'node-3' }])

    // Gateway updated & overlay reconciled
    expect(prisma.department.update).toHaveBeenCalledWith({
      where: { id: 'dept-1' },
      data: { gatewayNodeId: 'node-3' }
    })
    expect(reconcileAll).toHaveBeenCalledTimes(1)

    // HA VM started on healthy node-3
    expect(ensurePlacement).toHaveBeenCalledWith('dept-1', 'node-3')
    expect(startVM).toHaveBeenCalledWith('vm-ha')
    expect(prisma.machine.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'vm-ha' },
      data: expect.objectContaining({ status: 'running', haStranded: false, haLastFailoverAt: baseNow })
    }))
  })

  it('invokes Redfish STONITH PowerOff for ipmi nodes and blocks recovery if Redfish fails', async () => {
    const hb50sAgo = new Date(baseNow.getTime() - 50_000)
    const prisma = createMockPrisma()
    prisma.node.findMany.mockResolvedValueOnce([
      {
        id: 'node-ipmi',
        name: 'compute-ipmi',
        status: 'offline',
        haFencingMode: 'ipmi',
        lastHeartbeat: hb50sAgo,
        leaseExpiresAt: new Date(hb50sAgo.getTime() + 35_000),
        fencedAt: null,
        bmcEndpoint: 'https://10.0.20.99',
        bmcUsername: 'admin',
        bmcSecretEnc: encryptBmcSecret('secret'),
        machines: [{ id: 'vm-1', name: 'vm-1', status: 'running', cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: null, departmentId: null, gpuPciAddress: null, haEnabled: true, haStranded: false }],
        gatewayForDepartments: []
      }
    ])

    const failingRedfish = new RedfishFencingClient({
      transport: async () => ({ statusCode: 503, body: 'BMC unreachable' })
    })
    const startVM = jest.fn()

    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => true, registerLeaderTask: jest.fn() },
      redfishClient: failingRedfish,
      dispatcher: { executorFor: jest.fn().mockResolvedValue({ startVM }) } as any,
      isSharedStorage: () => true,
      now: () => baseNow
    })

    const res = await svc.runFailoverTick()
    expect(res.outcomes[0].action).toBe('stranded_fencing_failed')
    expect(startVM).not.toHaveBeenCalled()
  })

  it('refuses confirmHostDownAndRecoverVms when the node is actively online', async () => {
    const prisma = createMockPrisma()
    prisma.node.findUnique.mockResolvedValueOnce({
      id: 'node-1',
      name: 'compute-1',
      status: 'online',
      lastHeartbeat: new Date(baseNow.getTime() - 5_000),
      machines: [],
      gatewayForDepartments: []
    })

    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => true, registerLeaderTask: jest.fn() },
      isSharedStorage: () => true,
      now: () => baseNow
    })

    await expect(svc.confirmHostDownAndRecoverVms('node-1')).rejects.toThrow(/Refusing manual recovery/)
  })

  it('refuses confirmHostDownAndRecoverVms when not the active HA leader', async () => {
    const prisma = createMockPrisma()
    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => false, registerLeaderTask: jest.fn() },
      isSharedStorage: () => true,
      now: () => baseNow
    })

    await expect(svc.confirmHostDownAndRecoverVms('node-1')).rejects.toThrow(/not the active HA leader/)
  })

  it('reverts Machine.nodeId back to deadNodeId when startVM fails so recovery remains retryable', async () => {
    const hb50sAgo = new Date(baseNow.getTime() - 50_000)
    const prisma = createMockPrisma()
    prisma.node.findMany
      .mockResolvedValueOnce([
        {
          id: 'node-2',
          name: 'compute-2',
          status: 'offline',
          haFencingMode: 'self_fence',
          lastHeartbeat: hb50sAgo,
          leaseExpiresAt: new Date(hb50sAgo.getTime() + 35_000),
          fencedAt: null,
          bmcEndpoint: null,
          bmcUsername: null,
          bmcSecretEnc: null,
          machines: [
            { id: 'vm-fail', name: 'vm-fail', status: 'running', cpuCores: 2, ramGB: 4, diskSizeGB: 50, poolId: null, departmentId: null, gpuPciAddress: null, haEnabled: true, haStranded: false }
          ],
          gatewayForDepartments: []
        }
      ])
      .mockResolvedValueOnce([
        {
          id: 'node-3',
          name: 'compute-3',
          cores: 16,
          ram: 32768,
          lastHeartbeat: baseNow,
          updatedAt: baseNow,
          maintenanceMode: false,
          labels: {},
          machines: []
        }
      ])

    const startVM = jest.fn().mockRejectedValue(new Error('QEMU boot failed'))
    const svc = new NodeFailoverService(prisma, {
      leaderElection: { isLeader: () => true, registerLeaderTask: jest.fn() },
      dispatcher: { executorFor: jest.fn().mockResolvedValue({ startVM }) } as any,
      isSharedStorage: () => true,
      now: () => baseNow
    })

    const res = await svc.runFailoverTick()
    expect(res.outcomes[0].strandedMachineIds).toEqual(['vm-fail'])
    expect(prisma.machine.update).toHaveBeenCalledWith({
      where: { id: 'vm-fail' },
      data: { nodeId: 'node-2', status: 'error', haStranded: true }
    })
  })
})

describe('NodeHeartbeatService HA lease & fencing mode', () => {
  it('stamps leaseExpiresAt = now + 35s, clears fencedAt, and preserves admin-configured ipmi mode', async () => {
    const prisma = createMockPrisma()
    prisma.node.findFirst.mockResolvedValueOnce({
      id: 'node-ipmi',
      haFencingMode: 'ipmi',
      bmcEndpoint: 'https://10.0.20.11'
    })

    const svc = new NodeHeartbeatService(prisma)
    const before = Date.now()
    await svc.recordHeartbeat({
      name: 'compute-ipmi',
      haFencingMode: 'self_fence',
      hardware: { cores: 8, ram: 16384, currentRaid: 'single', cpuFlags: {} }
    })

    const updateCall = prisma.node.update.mock.calls[0][0]
    expect(updateCall.data.haFencingMode).toBe('ipmi')
    expect(updateCall.data.fencedAt).toBeNull()
    const leaseMs = updateCall.data.leaseExpiresAt.getTime() - updateCall.data.lastHeartbeat.getTime()
    expect(leaseMs).toBe(NODE_STALE_AFTER_MS)
    expect(updateCall.data.lastHeartbeat.getTime()).toBeGreaterThanOrEqual(before)
  })
})

describe('HaResolver GraphQL mutations', () => {
  it('generateHaJoinCommand includes --interface and --shared-storage, nulls sasHint, and fails when token unset', async () => {
    const prevVip = process.env.INFINIBAY_VIP
    const prevToken = process.env.INFINIBAY_CLUSTER_TOKEN
    const prevIface = process.env.INFINIBAY_VIP_INTERFACE
    const prevStorage = process.env.INFINIBAY_SHARED_STORAGE_PATH
    process.env.INFINIBAY_VIP = '10.0.10.50'
    process.env.INFINIBAY_CLUSTER_TOKEN = 'test-join-token-xyz'
    process.env.INFINIBAY_VIP_INTERFACE = 'eth0'
    process.env.INFINIBAY_SHARED_STORAGE_PATH = '/mnt/infinibay-nfs'
    try {
      const resolver = new HaResolver()
      const computeRes = await resolver.generateHaJoinCommand('compute', true)
      expect(computeRes.role).toBe('compute')
      expect(computeRes.vip).toBe('10.0.10.50')
      expect(computeRes.token).toBe('test-join-token-xyz')
      expect(computeRes.sasHint).toBeNull()
      expect(computeRes.command).toBe(
        './infinibay-init.sh --ha --join 10.0.10.50 --role compute --shared-storage /mnt/infinibay-nfs --gpu --token test-join-token-xyz'
      )

      const cpRes = await resolver.generateHaJoinCommand('control-plane', false)
      expect(cpRes.command).toContain('--interface eth0')
      expect(cpRes.command).toContain('--shared-storage /mnt/infinibay-nfs')

      const witnessRes = await resolver.generateHaJoinCommand('witness', true)
      expect(witnessRes.command).not.toContain('--gpu')
      expect(witnessRes.command).not.toContain('--shared-storage')

      await expect(resolver.generateHaJoinCommand('invalid-role', false)).rejects.toThrow(/Invalid HA node role/)

      delete process.env.INFINIBAY_CLUSTER_TOKEN
      await expect(resolver.generateHaJoinCommand('compute', false)).rejects.toThrow(/INFINIBAY_CLUSTER_TOKEN/)
    } finally {
      if (prevVip === undefined) delete process.env.INFINIBAY_VIP; else process.env.INFINIBAY_VIP = prevVip
      if (prevToken === undefined) delete process.env.INFINIBAY_CLUSTER_TOKEN; else process.env.INFINIBAY_CLUSTER_TOKEN = prevToken
      if (prevIface === undefined) delete process.env.INFINIBAY_VIP_INTERFACE; else process.env.INFINIBAY_VIP_INTERFACE = prevIface
      if (prevStorage === undefined) delete process.env.INFINIBAY_SHARED_STORAGE_PATH; else process.env.INFINIBAY_SHARED_STORAGE_PATH = prevStorage
    }
  })

  it('updateNodeFencing rejects SSRF BMC URLs, encrypts passwords with v2 HKDF, persists systemId/insecureSkipVerify, and reuses saved creds', async () => {
    const existingEnc = encryptBmcSecret('saved-secret')
    const prisma = createMockPrisma()
    prisma.node.findUnique.mockResolvedValue({
      id: 'node-2',
      bmcEndpoint: 'https://10.0.20.11',
      bmcUsername: 'admin',
      bmcSecretEnc: existingEnc,
      bmcSystemId: '1',
      bmcInsecureSkipVerify: false
    })
    prisma.node.update.mockResolvedValue({
      id: 'node-2',
      name: 'compute-2',
      role: 'compute',
      status: 'online',
      maintenanceMode: false,
      haFencingMode: 'ipmi',
      fencedAt: null,
      leaseExpiresAt: null,
      lastHeartbeat: new Date(),
      updatedAt: new Date(),
      bmcEndpoint: 'https://10.0.20.11',
      bmcUsername: 'admin',
      bmcSecretEnc: 'v2:enc',
      bmcSystemId: 'System.Embedded.1',
      bmcInsecureSkipVerify: true,
      labels: null,
      gatewayForDepartments: [],
      machines: []
    })

    const resolver = new HaResolver()
    const ctx = { prisma } as any

    await expect(
      resolver.updateNodeFencing('node-2', 'ipmi', {
        url: 'https://169.254.169.254',
        username: 'admin',
        password: 'pw'
      }, ctx)
    ).rejects.toThrow(/SSRF/)

    // Update systemId & insecureSkipVerify while omitting username/password (reuses saved creds)
    const updated = await resolver.updateNodeFencing('node-2', 'ipmi', {
      url: 'https://10.0.20.11',
      systemId: 'System.Embedded.1',
      insecureSkipVerify: true
    }, ctx)
    expect(updated.haFencingMode).toBe('ipmi')
    expect(updated.hasBmcConfig).toBe(true)
    expect(updated.bmcSystemId).toBe('System.Embedded.1')
    expect(updated.bmcInsecureSkipVerify).toBe(true)
    const firstUpdateArg = prisma.node.update.mock.calls[0][0]
    expect(firstUpdateArg.data.bmcUsername).toBe('admin')
    expect(firstUpdateArg.data.bmcSecretEnc).toBe(existingEnc)
    expect(firstUpdateArg.data.bmcSystemId).toBe('System.Embedded.1')
    expect(firstUpdateArg.data.bmcInsecureSkipVerify).toBe(true)

    // Now supply a new password -> encrypted with v2 HKDF
    await resolver.updateNodeFencing('node-2', 'ipmi', {
      url: 'https://10.0.20.11',
      username: 'root',
      password: 'new-bmc-password'
    }, ctx)
    const secondUpdateArg = prisma.node.update.mock.calls[1][0]
    expect(secondUpdateArg.data.bmcSecretEnc).toMatch(/^v2:/)
    expect(secondUpdateArg.data.bmcSecretEnc).not.toContain('new-bmc-password')
  })
})
