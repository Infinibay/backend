import fs from 'fs'
import os from 'os'
import path from 'path'
import https from 'node:https'
import { Readable } from 'node:stream'
import { mockPrisma } from '../../setup/jest.setup'

import { LicenseValidator } from '@services/packages/LicenseValidator'
import { IdleVMChecker } from '@services/recommendations/IdleVMChecker'
import { OsUpdateChecker } from '@services/recommendations/OsUpdateChecker'
import { DepartmentOverviewService } from '@services/DepartmentOverviewService'
import { DomainJoinService } from '@services/DomainJoinService'
import { VMOperationsService } from '@services/VMOperationsService'
import * as VirtioMod from '@services/VirtioSocketWatcherService'
import { ClusterCA } from '@services/node/ClusterCA'
import { clusterServerOptions, type ClusterIdentity } from '@services/node/clusterMtls'
import { streamGetOverMtls, streamPostOverMtls } from '@services/node/clusterStream'

describe('Core services: LicenseValidator, Checkers, DepartmentOverview, DomainJoin, clusterStream', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('LicenseValidator', () => {
    it('generates, validates format, and verifies HMAC checksums (rejecting tampered keys)', () => {
      const validator = new LicenseValidator(mockPrisma as any)
      const key = validator.generateLicenseKey('enterprise-pack', 'production')
      expect(validator.isValidKeyFormat(key)).toBe(true)
      expect(validator.verifyLicenseSignature(key)).toBe(true)

      // Tamper last char
      const tampered = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A')
      expect(validator.verifyLicenseSignature(tampered)).toBe(false)
      expect(validator.isValidKeyFormat('BAD-KEY')).toBe(false)
      expect(validator.verifyLicenseSignature('BAD-KEY')).toBe(false)
    })
  })

  describe('IdleVMChecker', () => {
    const checker = new IdleVMChecker()

    it('detects a running VM idle for >4 hours and skips when console is active or CPU is busy', async () => {
      const now = Date.now()
      const makeMetric = (hoursAgo: number, cpu: number, rxBytes: number) => ({
        cpuUsagePercent: cpu,
        diskIOStats: JSON.stringify({ read_bytes_per_sec: 100, write_bytes_per_sec: 100 }),
        networkStats: JSON.stringify({ interfaces: [{ name: 'eth0', bytes_received: rxBytes, bytes_sent: 0 }] }),
        timestamp: new Date(now - hoursAgo * 3600_000)
      })

      const idleCtx: any = {
        machineId: 'vm-idle',
        hasActiveConsoleSession: false,
        machineConfig: { id: 'vm-idle', status: 'running', cpuCores: 4, ramGB: 8, name: 'IdleVM' },
        historicalMetrics: [
          makeMetric(6, 1.0, 1000),
          makeMetric(4, 1.5, 1100),
          makeMetric(2, 0.8, 1200),
          makeMetric(0, 1.2, 1300)
        ]
      }
      const idleRecs = await checker.analyze(idleCtx)
      expect(idleRecs.length).toBeGreaterThanOrEqual(1)

      // Active console session -> not applicable
      expect(checker.isApplicable({ ...idleCtx, hasActiveConsoleSession: true })).toBe(false)

      // Busy latest CPU -> no recommendation
      const busyRecs = await checker.analyze({
        ...idleCtx,
        historicalMetrics: [...idleCtx.historicalMetrics.slice(0, 3), makeMetric(0, 55, 50000)]
      })
      expect(busyRecs).toEqual([])
    })
  })

  describe('OsUpdateChecker', () => {
    const checker = new OsUpdateChecker()

    it('flags Windows critical/security updates + urgent pending reboot and Linux security updates', async () => {
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600_000).toISOString()
      const winRes = await checker.analyze({
        machineId: 'vm-win',
        machineConfig: { id: 'vm-win', os: 'windows11', status: 'running' },
        latestSnapshot: {
          windowsUpdateInfo: {
            pending_updates: [
              { title: 'Cumulative Security Update', kb_number: 'KB5021233', severity: 'Critical', is_security_update: true, size_bytes: 100 * 1024 * 1024 }
            ],
            reboot_required: true,
            reboot_required_since: tenDaysAgo,
            automatic_updates_enabled: false,
            last_check_date: tenDaysAgo
          }
        },
        historicalMetrics: []
      } as any)
      expect(winRes.length).toBeGreaterThanOrEqual(1)
      expect(winRes[0].type).toBe('OS_UPDATE_AVAILABLE')

      const linuxRes = await checker.analyze({
        machineId: 'vm-lin',
        machineConfig: { id: 'vm-lin', os: 'ubuntu', status: 'running' },
        latestSnapshot: {
          linuxUpdateInfo: {
            package_manager: 'apt',
            distro: 'ubuntu',
            total_pending_count: 12,
            security_updates_count: 3,
            reboot_required: true,
            pending_updates: [
              { package_name: 'openssl', current_version: '3.0.1', available_version: '3.0.2', is_security: true }
            ]
          }
        },
        historicalMetrics: []
      } as any)
      expect(linuxRes.length).toBeGreaterThanOrEqual(1)
    })
  })

  describe('DepartmentOverviewService', () => {
    it('computes capacity, GPU, backup protection, and idle VM metrics, and throws on missing dept', async () => {
      const svc = new DepartmentOverviewService(mockPrisma as any)

      mockPrisma.department.findUnique.mockResolvedValueOnce(null)
      await expect(svc.getOverview('missing')).rejects.toThrow(/Department not found/i)

      mockPrisma.department.findUnique.mockResolvedValueOnce({
        id: 'd1',
        name: 'Engineering',
        subnetCidr: '10.10.0.0/24',
        sharedStorageEnabled: false,
        machines: [
          {
            id: 'vm-1', name: 'VM1', status: 'running', cpuCores: 4, ramGB: 16, diskSizeGB: 100,
            configuration: { gpuMode: 'shared', gpuVramMinMb: 2048, gpuVramMaxMb: 4096 },
            backups: [{ totalSize: BigInt(1024 * 1024), status: 'COMPLETED', createdAt: new Date() }],
            backupSchedules: []
          },
          {
            id: 'vm-archived', name: 'OldVM', status: 'archived', cpuCores: 2, ramGB: 4, diskSizeGB: 50,
            configuration: null,
            backups: [{ totalSize: BigInt(512), status: 'COMPLETED', createdAt: new Date() }],
            backupSchedules: []
          }
        ],
        pools: [{ id: 'p1' }],
        memberships: [{ id: 'm1' }],
        vpnPeers: []
      } as any)
      mockPrisma.systemMetrics.findMany.mockResolvedValueOnce([
        { machineId: 'vm-1', cpuUsagePercent: 1.5, timestamp: new Date() }
      ] as any)

      mockPrisma.systemEvent.findMany.mockResolvedValueOnce([])
      const overview = await svc.getOverview('d1')
      expect(overview.totalDesktops).toBe(1)
      expect(overview.runningVcpus).toBe(4)
      expect(overview.gpuDesktops).toBe(1)
      expect(overview.protectedDesktops).toBe(1)
      expect(overview.idleDesktopsCount).toBe(1)
    })
  })

  describe('DomainJoinService', () => {
    it('enforces preconditions, blocks disabled IdP and unauthorized stored-bind usage, and runs JoinDomain', async () => {
      const svc = new DomainJoinService(mockPrisma as any)

      mockPrisma.machine.findUnique.mockResolvedValueOnce(null)
      expect((await svc.joinMachineToDomain({ machineId: 'none', identityProviderId: 'idp-1' })).success).toBe(false)

      const readyMachine = {
        id: 'vm-1', name: 'VM1',
        configuration: { setupComplete: true, domainJoinStatus: null }
      }
      const statusSpy = jest.spyOn(VMOperationsService.prototype, 'getStatus').mockResolvedValue({ processAlive: true } as any)
      const closeSpy = jest.spyOn(VMOperationsService.prototype, 'close').mockResolvedValue(undefined)

      // Disabled provider -> ForbiddenError
      mockPrisma.machine.findUnique.mockResolvedValueOnce(readyMachine as any)
      mockPrisma.identityProvider.findUnique.mockResolvedValueOnce({ id: 'idp-1', enabled: false } as any)
      await expect(svc.joinMachineToDomain({ machineId: 'vm-1', identityProviderId: 'idp-1' })).rejects.toThrow(/disabled/i)

      // No password and no triggeredBy -> ForbiddenError
      mockPrisma.machine.findUnique.mockResolvedValueOnce(readyMachine as any)
      mockPrisma.identityProvider.findUnique.mockResolvedValueOnce({
        id: 'idp-1', enabled: true, domain: 'corp.local', bindDn: 'svc@corp.local', bindPasswordSecret: 'enc'
      } as any)
      await expect(svc.joinMachineToDomain({ machineId: 'vm-1', identityProviderId: 'idp-1' })).rejects.toThrow(/stored bind credentials/i)

      // Explicit credentials -> sends JoinDomain via VirtioSocketWatcherService
      mockPrisma.machine.findUnique.mockResolvedValueOnce(readyMachine as any)
      mockPrisma.identityProvider.findUnique.mockResolvedValueOnce({
        id: 'idp-1', enabled: true, domain: 'corp.local', bindDn: 'svc@corp.local'
      } as any)
      mockPrisma.machineConfiguration.update.mockResolvedValue({} as any)
      const watcherSpy = jest.spyOn(VirtioMod, 'getVirtioSocketWatcherService').mockReturnValue({
        sendSafeCommand: jest.fn().mockResolvedValueOnce({ success: true, data: { joined: true } })
      } as any)

      const res = await svc.joinMachineToDomain({
        machineId: 'vm-1',
        identityProviderId: 'idp-1',
        username: 'admin@corp.local',
        password: 'SecretPassword!'
      })
      expect(res.success).toBe(true)
      expect(res.domain).toBe('corp.local')

      statusSpy.mockRestore()
      closeSpy.mockRestore()
      watcherSpy.mockRestore()
    })
  })

  describe('clusterStream (mTLS streaming GET & POST)', () => {
    it('streams GET and POST payloads over real loopback mTLS and rejects non-2xx and invalid URLs', async () => {
      const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-cstream-'))
      let server: https.Server | null = null
      try {
        const ca = new ClusterCA(caDir)
        const masterId = ca.getMasterIdentity('master-node')
        // Generate an agent keypair + CSR and sign via CA
        const forge = require('node-forge')
        const keys = forge.pki.rsa.generateKeyPair(2048)
        const csr = forge.pki.createCertificationRequest()
        csr.publicKey = keys.publicKey
        csr.setSubject([{ name: 'commonName', value: 'compute-1' }])
        csr.sign(keys.privateKey, forge.md.sha256.create())
        const issued = ca.signNodeCsr(forge.pki.certificationRequestToPem(csr), 'compute-1')
        const agentId: ClusterIdentity = {
          ca: ca.getCaCertPem(),
          cert: issued.certPem,
          key: forge.pki.privateKeyToPem(keys.privateKey)
        }

        server = https.createServer(clusterServerOptions(agentId), (req, res) => {
          if (req.method === 'GET' && req.url === '/disk') {
            res.writeHead(200, { 'content-type': 'application/octet-stream' })
            res.end(Buffer.from('qcow2-binary-payload'))
            return
          }
          if (req.method === 'GET' && req.url === '/missing') {
            res.writeHead(404)
            res.end('disk not found')
            return
          }
          if (req.method === 'POST' && req.url === '/upload') {
            const chunks: Buffer[] = []
            req.on('data', (c: Buffer) => chunks.push(c))
            req.on('end', () => {
              res.writeHead(200)
              res.end(`received:${Buffer.concat(chunks).toString('utf8')}`)
            })
            return
          }
          res.writeHead(400)
          res.end('bad')
        })

        await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
        const port = (server.address() as { port: number }).port

        // Streaming GET 200
        const getStream = await streamGetOverMtls(`https://127.0.0.1:${port}/disk`, masterId, 'compute-1')
        const gotChunks: Buffer[] = []
        for await (const c of getStream) gotChunks.push(Buffer.from(c))
        expect(Buffer.concat(gotChunks).toString('utf8')).toBe('qcow2-binary-payload')

        // Streaming GET 404 rejects with error body
        await expect(streamGetOverMtls(`https://127.0.0.1:${port}/missing`, masterId, 'compute-1'))
          .rejects.toThrow(/404.*disk not found/)

        // CN mismatch rejects
        await expect(streamGetOverMtls(`https://127.0.0.1:${port}/disk`, masterId, 'wrong-node'))
          .rejects.toThrow()

        // Streaming POST 200
        const postRes = await streamPostOverMtls(
          `https://127.0.0.1:${port}/upload`,
          Readable.from([Buffer.from('hello-disk-chunk')]),
          masterId,
          'compute-1'
        )
        expect(postRes).toEqual({ status: 200, text: 'received:hello-disk-chunk' })

        // Invalid URL rejects cleanly
        await expect(streamGetOverMtls('not-a-url', masterId, 'compute-1')).rejects.toThrow()
        await expect(streamPostOverMtls('not-a-url', Readable.from([]), masterId, 'compute-1')).rejects.toThrow()
      } finally {
        if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
        fs.rmSync(caDir, { recursive: true, force: true })
      }
    })
  })
})
