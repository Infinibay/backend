import express from 'express'
import request from 'supertest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient } from '@prisma/client'

import { SelfHealService } from '@services/SelfHealService'
import { IsoDownloadService } from '@services/IsoDownloadService'
import { CapabilityManager } from '@services/packages/CapabilityManager'
import { createAgentVerbRouter } from '@services/node/AgentVerbServer'
import { startClusterHeartbeat, stopClusterHeartbeat } from '@services/node/ClusterStartup'
import { startClusterMtlsServer, stopClusterMtlsServer } from '@services/node/clusterMtlsServer'
import { ScriptFileWatcher, initializeScriptFileWatcher, getScriptFileWatcher } from '@services/scripts/ScriptFileWatcher'
import { ScriptSchedulePushService } from '@services/scripts/ScriptSchedulePushService'
import { DepartmentSharedStorageService } from '@services/DepartmentSharedStorageService'
import { VMOperationsService } from '@services/VMOperationsService'
import { LocalNodeRegistrationService } from '@services/node/LocalNodeRegistrationService'

describe('Remaining uncovered services (SelfHeal, IsoDownload, Capability, Node, Scripts)', () => {
  let prisma: DeepMockProxy<PrismaClient>

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
  })

  describe('SelfHealService', () => {
    it('collects diagnostics across stale nodes, shared storage, recommendations, and errored VMs sorted by severity', async () => {
      const staleDate = new Date(Date.now() - 20 * 60 * 1000)
      prisma.node.findMany.mockResolvedValueOnce([
        { id: 'n-master', name: 'master', role: 'master', status: 'online', updatedAt: new Date(), lastHeartbeat: new Date(), _count: { machines: 1 } },
        { id: 'n-stale', name: 'worker-old', role: 'compute', status: 'offline', updatedAt: staleDate, lastHeartbeat: staleDate, _count: { machines: 0 } }
      ] as any)
      prisma.department.findMany.mockResolvedValueOnce([
        { id: 'd1', name: 'Eng', _count: { machines: 2 } }
      ] as any)
      prisma.vMRecommendation.count.mockResolvedValueOnce(3)
      prisma.machine.findMany.mockResolvedValueOnce([
        { id: 'vm-err', name: 'BrokenVM' }
      ] as any)

      const items = await SelfHealService.runDiagnostics(prisma)
      expect(items.map(i => i.fixAction)).toEqual([
        'RESET_ERROR_VM',
        'CLEANUP_STALE_NODES',
        'OPEN_NOTIFICATIONS',
        'MOUNT_SHARED_STORAGE'
      ])
    })

    it('applies CLEANUP_STALE_NODES, MOUNT_SHARED_STORAGE, RESET_ERROR_VM, and rejects unknown actions', async () => {
      const staleDate = new Date(Date.now() - 20 * 60 * 1000)
      prisma.node.findMany.mockResolvedValueOnce([
        { id: 'n-master', name: 'master', role: 'master', status: 'online', updatedAt: new Date(), lastHeartbeat: new Date(), _count: { machines: 0 } },
        { id: 'n-stale', name: 'worker-old', role: 'compute', status: 'offline', updatedAt: staleDate, lastHeartbeat: staleDate, _count: { machines: 0 } }
      ] as any)
      prisma.$transaction.mockResolvedValueOnce([] as any)
      const r1 = await SelfHealService.applyFix(prisma, 'CLEANUP_STALE_NODES')
      expect(r1).toMatchObject({ success: true, fixedCount: 1 })

      // MOUNT_SHARED_STORAGE missing targetId -> false
      expect((await SelfHealService.applyFix(prisma, 'MOUNT_SHARED_STORAGE')).success).toBe(false)
      const mountSpy = jest.spyOn(DepartmentSharedStorageService.prototype, 'mountOnRunningVMs')
        .mockResolvedValueOnce({ mountedCount: 2, errors: [] } as any)
      const r2 = await SelfHealService.applyFix(prisma, 'MOUNT_SHARED_STORAGE', 'd1')
      expect(r2).toMatchObject({ success: true, fixedCount: 2 })
      mountSpy.mockRestore()

      // RESET_ERROR_VM
      expect((await SelfHealService.applyFix(prisma, 'RESET_ERROR_VM')).success).toBe(false)
      prisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1', name: 'VM1', status: 'error' } as any)
      const forceOffSpy = jest.spyOn(VMOperationsService.prototype, 'forcePowerOff').mockResolvedValueOnce({ success: true, message: 'off' })
      prisma.machine.update.mockResolvedValueOnce({} as any)
      const r3 = await SelfHealService.applyFix(prisma, 'RESET_ERROR_VM', 'vm-1')
      expect(r3).toMatchObject({ success: true, fixedCount: 1 })
      forceOffSpy.mockRestore()

      // Unknown action
      expect((await SelfHealService.applyFix(prisma, 'UNKNOWN_FIX')).success).toBe(false)
    })
  })

  describe('IsoDownloadService', () => {
    it('lists downloadable Linux OS IDs, rejects unknown/non-downloadable OSes, and handles status/cancel', () => {
      const svc = IsoDownloadService.getInstance()
      expect(IsoDownloadService.downloadableOsIds()).toEqual(expect.arrayContaining(['ubuntu', 'fedora']))
      expect(svc.isDownloading('ubuntu')).toBe(false)
      expect(svc.getStatus('nonexistent')).toBeNull()
      expect(svc.cancel('nonexistent')).toBe(false)

      expect(() => svc.start('unknown-os-xyz', prisma)).toThrow(/Unknown OS/i)
      expect(() => svc.start('windows11', prisma)).toThrow(/cannot be auto-downloaded/i)
    })
  })

  describe('CapabilityManager', () => {
    it('validates and describes package capabilities and enforces domain allowlists', () => {
      const warnings = CapabilityManager.validateCapabilities({
        network: ['api.example.com', '*.wild.io', 'bad domain!'],
        cron: '* *',
        remediation: true
      })
      expect(warnings.some(w => w.includes('Invalid network domain'))).toBe(true)
      expect(warnings.some(w => w.includes('Broad network access'))).toBe(true)
      expect(warnings.some(w => w.includes('Invalid cron'))).toBe(true)
      expect(warnings.some(w => w.includes('remediation'))).toBe(true)

      const desc = CapabilityManager.describeCapabilities({
        network: ['api.example.com'],
        storage: true,
        cron: '0 * * * *',
        remediation: true
      })
      expect(desc).toHaveLength(4)
      expect(CapabilityManager.describeCapabilities({})).toEqual(['No special capabilities required'])

      expect(CapabilityManager.checkNetworkAccess(undefined, 'https://api.example.com').allowed).toBe(false)
      expect(CapabilityManager.checkNetworkAccess(['*'], 'https://anything.test').allowed).toBe(true)
      expect(CapabilityManager.checkNetworkAccess(['*.example.com'], 'https://sub.example.com/path').allowed).toBe(true)
      expect(CapabilityManager.checkNetworkAccess(['api.example.com'], 'https://api.example.com/v1').allowed).toBe(true)
      expect(CapabilityManager.checkNetworkAccess(['api.example.com'], 'https://evil.com').allowed).toBe(false)
      expect(CapabilityManager.checkNetworkAccess(['api.example.com'], 'not-a-url').allowed).toBe(false)
    })
  })

  describe('AgentVerbServer', () => {
    const origTok = process.env.INFINIBAY_CLUSTER_TOKEN

    beforeEach(() => {
      process.env.INFINIBAY_CLUSTER_TOKEN = 'test-cluster-secret'
    })

    afterEach(() => {
      if (origTok === undefined) delete process.env.INFINIBAY_CLUSTER_TOKEN
      else process.env.INFINIBAY_CLUSTER_TOKEN = origTok
    })

    it('enforces verb allowlist, refuses mTLS-only overlay verbs over bearer token, executes allowed verbs, and relays agent commands', async () => {
      const mockTarget = {
        getVMStatus: jest.fn().mockResolvedValue({ processAlive: true })
      } as any
      const deliverAgentCommand = jest.fn((vmId: string) => vmId === 'vm-live')

      const app = express()
      app.use('/agent', createAgentVerbRouter({
        getTarget: async () => mockTarget,
        auth: 'token',
        deliverAgentCommand
      }))

      // Missing auth -> 401
      const unauth = await request(app).post('/agent/vm').send({ verb: 'getVMStatus', args: ['vm-1'] })
      expect(unauth.status).toBe(401)

      // Disallowed verb -> 400
      const badVerb = await request(app)
        .post('/agent/vm')
        .set('Authorization', 'Bearer test-cluster-secret')
        .send({ verb: 'execArbitraryShell', args: [] })
      expect(badVerb.status).toBe(400)

      // Overlay verb over token auth -> 403 fail-closed
      const overlayVerb = await request(app)
        .post('/agent/vm')
        .set('Authorization', 'Bearer test-cluster-secret')
        .send({ verb: 'ensureSegment', args: [] })
      expect(overlayVerb.status).toBe(403)

      // Allowed verb -> 200
      const ok = await request(app)
        .post('/agent/vm')
        .set('Authorization', 'Bearer test-cluster-secret')
        .send({ verb: 'getVMStatus', args: ['vm-1'] })
      expect(ok.status).toBe(200)
      expect(ok.body).toEqual({ ok: true, result: { processAlive: true } })

      // Agent command relay
      const badCmd = await request(app)
        .post('/agent/agent-command')
        .set('Authorization', 'Bearer test-cluster-secret')
        .send({ vmId: '', envelope: null })
      expect(badCmd.status).toBe(400)

      const noSock = await request(app)
        .post('/agent/agent-command')
        .set('Authorization', 'Bearer test-cluster-secret')
        .send({ vmId: 'vm-dead', envelope: { type: 'signed' } })
      expect(noSock.status).toBe(409)

      const delivered = await request(app)
        .post('/agent/agent-command')
        .set('Authorization', 'Bearer test-cluster-secret')
        .send({ vmId: 'vm-live', envelope: { type: 'signed' } })
      expect(delivered.status).toBe(200)
      expect(delivered.body).toEqual({ delivered: true })
    })
  })

  describe('ClusterStartup & clusterMtlsServer', () => {
    const origRole = process.env.INFINIBAY_NODE_ROLE
    const origMtls = process.env.INFINIBAY_CLUSTER_MTLS
    const origPort = process.env.INFINIBAY_CLUSTER_PORT
    const origCertDir = process.env.INFINIBAY_CERT_DIR

    afterEach(() => {
      stopClusterHeartbeat()
      stopClusterMtlsServer()
      if (origRole === undefined) delete process.env.INFINIBAY_NODE_ROLE
      else process.env.INFINIBAY_NODE_ROLE = origRole
      if (origMtls === undefined) delete process.env.INFINIBAY_CLUSTER_MTLS
      else process.env.INFINIBAY_CLUSTER_MTLS = origMtls
      if (origPort === undefined) delete process.env.INFINIBAY_CLUSTER_PORT
      else process.env.INFINIBAY_CLUSTER_PORT = origPort
      if (origCertDir === undefined) delete process.env.INFINIBAY_CERT_DIR
      else process.env.INFINIBAY_CERT_DIR = origCertDir
    })

    it('skips local cluster heartbeat on compute role and registers + ticks on master role', async () => {
      process.env.INFINIBAY_NODE_ROLE = 'compute'
      await startClusterHeartbeat(prisma)
      expect(prisma.node.update).not.toHaveBeenCalled()

      process.env.INFINIBAY_NODE_ROLE = 'master'
      process.env.NODE_HEARTBEAT_INTERVAL_MS = 'invalid'
      const regSpy = jest.spyOn(LocalNodeRegistrationService.prototype, 'registerLocalNode')
        .mockResolvedValueOnce({ id: 'master-node-1' } as any)
      await startClusterHeartbeat(prisma)
      expect(regSpy).toHaveBeenCalled()
      stopClusterHeartbeat()
      regSpy.mockRestore()
    })

    it('returns null when INFINIBAY_CLUSTER_MTLS !== 1 and starts/stops HTTPS server when enabled', () => {
      delete process.env.INFINIBAY_CLUSTER_MTLS
      expect(startClusterMtlsServer()).toBeNull()

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-mtls-srv-'))
      try {
        process.env.INFINIBAY_CLUSTER_MTLS = '1'
        process.env.INFINIBAY_CLUSTER_PORT = '0'
        process.env.INFINIBAY_CLUSTER_HOST = '127.0.0.1'
        process.env.INFINIBAY_CERT_DIR = tmpDir
        process.env.INFINIBAY_CLUSTER_CA_DIR = tmpDir
        const srv = startClusterMtlsServer()
        expect(srv).not.toBeNull()
        stopClusterMtlsServer()
      } finally {
        delete process.env.INFINIBAY_CLUSTER_CA_DIR
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })
  })

  describe('ScriptFileWatcher & ScriptSchedulePushService', () => {
    it('starts/stops ScriptFileWatcher and initializes singleton cleanly', () => {
      const watcher = new ScriptFileWatcher()
      watcher.start()
      watcher.start() // idempotent
      watcher.stop()
      watcher.stop() // idempotent

      const singleton = initializeScriptFileWatcher()
      expect(getScriptFileWatcher()).toBe(singleton)
      singleton.stop()
    })

    it('starts and stops ScriptSchedulePushService and checks due scripts', async () => {
      prisma.scriptExecution.findMany.mockResolvedValue([])
      const pushSvc = new ScriptSchedulePushService(prisma)
      pushSvc.start()
      pushSvc.start() // idempotent
      await new Promise(r => setTimeout(r, 20))
      expect(prisma.scriptExecution.findMany).toHaveBeenCalled()
      pushSvc.stop()
    })
  })
})
