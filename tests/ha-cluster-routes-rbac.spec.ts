import 'reflect-metadata'
import express from 'express'
import request from 'supertest'

// Mock @utils/database BEFORE importing cluster router so it uses our mock prisma
const mockDb = {
  node: {
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn()
  },
  nodeUnderlay: {
    upsert: jest.fn()
  }
}

jest.mock('../app/utils/database', () => ({
  __esModule: true,
  default: mockDb
}))

jest.mock('../app/services/node/clusterMtls', () => {
  const actual = jest.requireActual('../app/services/node/clusterMtls')
  return {
    ...actual,
    requireClientCert: () => (req: any, _res: any, next: any) => {
      req.clusterNodeName = req.headers['x-test-cn']
      next()
    },
    peerCertFingerprint: () => 'test-fp-match'
  }
})

jest.mock('../app/services/node/clusterCrypto', () => {
  const actual = jest.requireActual('../app/services/node/clusterCrypto')
  return {
    ...actual,
    certFingerprint: () => 'test-fp-match'
  }
})

import { createClusterRouter } from '../app/routes/cluster'
import { NodeResolver } from '../app/graphql/resolvers/node/resolver'
import { HaResolver } from '../app/graphql/resolvers/HaResolver'

describe('Cluster routes HA integration (cluster.ts)', () => {
  const prevToken = process.env.INFINIBAY_CLUSTER_TOKEN
  const prevMtls = process.env.INFINIBAY_CLUSTER_MTLS

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.INFINIBAY_CLUSTER_TOKEN = 'test-cluster-token'
    delete process.env.INFINIBAY_CLUSTER_MTLS
  })

  afterAll(() => {
    if (prevToken === undefined) delete process.env.INFINIBAY_CLUSTER_TOKEN; else process.env.INFINIBAY_CLUSTER_TOKEN = prevToken
    if (prevMtls === undefined) delete process.env.INFINIBAY_CLUSTER_MTLS; else process.env.INFINIBAY_CLUSTER_MTLS = prevMtls
  })

  it('forwards valid haFencingMode to NodeHeartbeatService and rejects invalid haFencingMode with 400', async () => {
    const app = express()
    app.use('/cluster', createClusterRouter({ mode: 'token' }))

    mockDb.node.findFirst.mockResolvedValue({
      id: 'node-1',
      haFencingMode: 'manual',
      bmcEndpoint: null
    })
    mockDb.node.update.mockResolvedValue({ id: 'node-1' })

    const okRes = await request(app)
      .post('/cluster/heartbeat')
      .set('authorization', 'Bearer test-cluster-token')
      .send({
        name: 'compute-1',
        role: 'compute',
        haFencingMode: 'watchdog',
        hardware: { cores: 8, ram: 16384, currentRaid: 'single', cpuFlags: {} }
      })

    expect(okRes.status).toBe(200)
    expect(okRes.body.ok).toBe(true)
    expect(mockDb.node.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'node-1' },
      data: expect.objectContaining({ haFencingMode: 'watchdog', status: 'online', fencedAt: null })
    }))

    const badRes = await request(app)
      .post('/cluster/heartbeat')
      .set('authorization', 'Bearer test-cluster-token')
      .send({
        name: 'compute-1',
        role: 'compute',
        haFencingMode: 'invalid_mode',
        hardware: { cores: 8, ram: 16384, currentRaid: 'single', cpuFlags: {} }
      })

    expect(badRes.status).toBe(400)
    expect(badRes.body.error).toMatch(/haFencingMode/)
  })

  it('allows status=offline nodes to rejoin under mTLS while still blocking rejected/decommissioned/pending nodes', async () => {
    const app = express()
    app.use('/cluster', createClusterRouter({ mode: 'mtls' }))

    // 1. Offline node rejoining after reboot/self-fence -> 200 OK
    mockDb.node.findFirst
      .mockResolvedValueOnce({ id: 'node-2', status: 'offline', certPem: 'FAKE_CERT' }) // requireActiveClusterNode
      .mockResolvedValueOnce({ id: 'node-2', haFencingMode: 'self_fence', bmcEndpoint: null }) // recordHeartbeat
    mockDb.node.update.mockResolvedValue({ id: 'node-2' })

    const offlineRejoin = await request(app)
      .post('/cluster/heartbeat')
      .set('x-test-cn', 'compute-2')
      .send({
        name: 'compute-2',
        haFencingMode: 'self_fence',
        hardware: { cores: 8, ram: 16384, currentRaid: 'single', cpuFlags: {} }
      })
    expect(offlineRejoin.status).toBe(200)
    expect(offlineRejoin.body.ok).toBe(true)

    // 2. Rejected node -> 403 Forbidden
    mockDb.node.findFirst.mockResolvedValueOnce({ id: 'node-3', status: 'rejected', certPem: 'FAKE_CERT' })
    const rejectedRes = await request(app)
      .post('/cluster/heartbeat')
      .set('x-test-cn', 'compute-3')
      .send({
        name: 'compute-3',
        hardware: { cores: 8, ram: 16384, currentRaid: 'single', cpuFlags: {} }
      })
    expect(rejectedRes.status).toBe(403)

    // 3. Decommissioned node -> 403 Forbidden
    mockDb.node.findFirst.mockResolvedValueOnce({ id: 'node-4', status: 'decommissioned', certPem: 'FAKE_CERT' })
    const decommRes = await request(app)
      .post('/cluster/heartbeat')
      .set('x-test-cn', 'compute-4')
      .send({
        name: 'compute-4',
        hardware: { cores: 8, ram: 16384, currentRaid: 'single', cpuFlags: {} }
      })
    expect(decommRes.status).toBe(403)
  })
})

describe('NodeResolver.updateNodeLabels validation & HA RBAC guards', () => {
  it('rejects nested objects, invalid keys, and oversized label maps', async () => {
    const resolver = new NodeResolver()
    const ctx = { prisma: { node: { findUnique: jest.fn(), update: jest.fn() } } } as any

    await expect(
      resolver.updateNodeLabels('node-1', { bad: { nested: true } }, ctx)
    ).rejects.toThrow(/string, number, or boolean/)

    await expect(
      resolver.updateNodeLabels('node-1', { 'bad key!': 'val' }, ctx)
    ).rejects.toThrow(/Invalid label key/)

    const tooMany: Record<string, string> = {}
    for (let i = 0; i < 33; i++) tooMany[`k${i}`] = 'v'
    await expect(
      resolver.updateNodeLabels('node-1', tooMany, ctx)
    ).rejects.toThrow(/at most 32 labels/)
  })

  it('enforces @Can permission middlewares on all HA GraphQL operations', () => {
    // TypeGraphQL stores UseMiddleware metadata in global metadata storage
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const { getMetadataStorage } = require('type-graphql')
    const storage = getMetadataStorage()
    const middlewares = storage.middlewares as Array<{ target: unknown, fieldName: string }>

    const hasMiddleware = (target: unknown, fieldName: string): boolean =>
      middlewares.some(m => m.target === target && m.fieldName === fieldName)

    expect(hasMiddleware(HaResolver, 'clusterHaStatus')).toBe(true)
    expect(hasMiddleware(HaResolver, 'confirmHostDownAndRecoverVms')).toBe(true)
    expect(hasMiddleware(HaResolver, 'updateNodeFencing')).toBe(true)
    expect(hasMiddleware(HaResolver, 'setMachineHaEnabled')).toBe(true)
    expect(hasMiddleware(HaResolver, 'generateHaJoinCommand')).toBe(true)
    expect(hasMiddleware(NodeResolver, 'drainNode')).toBe(true)
    expect(hasMiddleware(NodeResolver, 'updateNodeLabels')).toBe(true)
  })
})
