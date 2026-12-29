import 'reflect-metadata'
import { mockPrisma } from '../../setup/jest.setup'
import { createAdminContext } from '../../setup/test-helpers'

import { BackupResolver } from '@graphql/resolvers/BackupResolver'
import { SnapshotResolver } from '@graphql/resolvers/SnapshotResolver'
import { ISOResolver } from '@graphql/resolvers/ISOResolver'
import { GoldenImageResolver } from '@graphql/resolvers/goldenImage/resolver'
import { PoolResolver } from '@graphql/resolvers/pool/resolver'
import { HaResolver } from '@graphql/resolvers/HaResolver'
import { NetworkResolver } from '@graphql/resolvers/networks/resolver'
import { VmDiagnosticsResolver } from '@graphql/resolvers/vmDiagnostics/resolver'

import { BackupService } from '@services/BackupService'
import { BackupScheduleService } from '@services/BackupScheduleService'
import { SnapshotServiceV2 } from '@services/SnapshotServiceV2'
import ISOService from '@services/ISOService'
import { IsoDownloadService } from '@services/IsoDownloadService'
import { GoldenImageService } from '@services/GoldenImageService'
import { PoolService } from '@services/PoolService'
import { ClusterHealthService } from '@services/ha/ClusterHealthService'
import * as QemuGaMod from '@services/QemuGuestAgentService'
import * as VirtioMod from '@services/VirtioSocketWatcherService'

describe('VM & Infrastructure GraphQL Resolvers', () => {
  let ctx: any

  beforeEach(() => {
    jest.clearAllMocks()
    ctx = createAdminContext()
    ctx.scopedWhere = jest.fn().mockResolvedValue({})
    ctx.assertCan = jest.fn().mockResolvedValue(undefined)
    ctx.can = jest.fn().mockResolvedValue(true)
    ctx.audit = { record: jest.fn().mockResolvedValue(undefined) }
  })

  describe('BackupResolver', () => {
    const resolver = new BackupResolver()

    it('delegates backup CRUD and schedules to BackupService & BackupScheduleService', async () => {
      const backupRow = {
        id: 'b1',
        backupId: 'bk-1',
        vmId: 'vm-1',
        type: 'FULL',
        status: 'COMPLETED',
        diskPaths: [],
        totalSize: BigInt(1024),
        totalOriginalSize: BigInt(2048),
        compression: 'NONE',
        description: null,
        tags: [],
        parentBackupId: null,
        errorMessage: null,
        progressPercent: 100,
        durationMs: 500,
        createdAt: new Date(),
        completedAt: new Date()
      }
      const listSpy = jest.spyOn(BackupService.prototype, 'listBackups').mockResolvedValueOnce([backupRow] as any)
      const listRes = await resolver.backups('vm-1', ctx)
      expect(listRes.success).toBe(true)
      expect(listRes.backups).toHaveLength(1)
      listSpy.mockRestore()

      ;(mockPrisma as any).backup = { findUnique: jest.fn().mockResolvedValueOnce(backupRow) }
      expect((await resolver.backup('b1', ctx))?.id).toBe('b1')

      const createSpy = jest.spyOn(BackupService.prototype, 'createBackup').mockResolvedValueOnce({
        backupId: 'bk-2', vmId: 'vm-1', type: 'FULL'
      } as any)
      const created = await resolver.createBackup({ vmId: 'vm-1', type: 'FULL', compression: 'NONE', diskPaths: [] } as any, ctx)
      expect(created.success).toBe(true)
      expect(created.backupId).toBe('bk-2')
      createSpy.mockRestore()

      const restoreSpy = jest.spyOn(BackupService.prototype, 'restoreBackup').mockResolvedValueOnce({
        success: true, backupId: 'bk-1', vmId: 'vm-1', restoredDiskPaths: []
      } as any)
      expect((await resolver.restoreBackup({ vmId: 'vm-1', backupId: 'bk-1', diskPaths: [] } as any, ctx)).success).toBe(true)
      restoreSpy.mockRestore()

      const delSpy = jest.spyOn(BackupService.prototype, 'deleteBackup').mockResolvedValueOnce(undefined)
      expect((await resolver.deleteBackup({ backupId: 'b1' } as any, ctx)).success).toBe(true)
      delSpy.mockRestore()

      const schedSpy = jest.spyOn(BackupScheduleService.prototype, 'listSchedules').mockResolvedValueOnce([])
      expect((await resolver.backupSchedules('vm-1', ctx)).schedules).toEqual([])
      schedSpy.mockRestore()

      const delSchedSpy = jest.spyOn(BackupScheduleService.prototype, 'deleteSchedule').mockResolvedValueOnce(undefined)
      expect((await resolver.deleteBackupSchedule('s-1', ctx)).success).toBe(true)
      delSchedSpy.mockRestore()
    })
  })

  describe('SnapshotResolver', () => {
    const resolver = new SnapshotResolver()

    it('delegates create/restore/delete/list/current snapshot operations to SnapshotServiceV2', async () => {
      mockPrisma.machine.findUnique.mockResolvedValue({
        id: 'vm-1', name: 'VM1', status: 'off', userId: 'admin-1', departmentId: 'dept-1'
      } as any)
      const existsSpy = jest.spyOn(SnapshotServiceV2.prototype, 'snapshotExists').mockResolvedValue(false)
      const createSpy = jest.spyOn(SnapshotServiceV2.prototype, 'createSnapshot').mockResolvedValueOnce({ success: true, message: 'ok' } as any)
      expect((await resolver.createSnapshot({ machineId: 'vm-1', name: 'snap1' } as any, ctx)).success).toBe(true)
      createSpy.mockRestore()

      const listSpy = jest.spyOn(SnapshotServiceV2.prototype, 'listSnapshots').mockResolvedValueOnce({ success: true, snapshots: [] } as any)
      expect((await resolver.machineSnapshots('vm-1', ctx)).success).toBe(true)
      listSpy.mockRestore()

      existsSpy.mockResolvedValue(true)
      const restoreSpy = jest.spyOn(SnapshotServiceV2.prototype, 'restoreSnapshot').mockResolvedValueOnce({ success: true, message: 'restored' } as any)
      expect((await resolver.restoreSnapshot({ machineId: 'vm-1', name: 'snap1' } as any, ctx)).success).toBe(true)
      restoreSpy.mockRestore()

      const delSpy = jest.spyOn(SnapshotServiceV2.prototype, 'deleteSnapshot').mockResolvedValueOnce({ success: true, message: 'deleted' } as any)
      expect((await resolver.deleteSnapshot({ machineId: 'vm-1', name: 'snap1' } as any, ctx)).success).toBe(true)
      delSpy.mockRestore()

      const curSpy = jest.spyOn(SnapshotServiceV2.prototype, 'getMostRecentSnapshot').mockResolvedValueOnce(null)
      expect(await resolver.currentSnapshot('vm-1', ctx)).toBeNull()
      curSpy.mockRestore()
      existsSpy.mockRestore()
    })
  })

  describe('ISOResolver', () => {
    const resolver = new ISOResolver()

    it('exposes downloadable OSes, status, and delegates ISO queries/mutations to ISOService', async () => {
      const osList = await resolver.autoDownloadableOSes()
      expect(osList).toEqual(expect.arrayContaining(['ubuntu', 'fedora']))

      const statusSpy = jest.spyOn(IsoDownloadService.prototype, 'getStatus').mockReturnValueOnce(null)
      expect((await resolver.isoDownloadStatus('ubuntu')).state).toBe('idle')
      statusSpy.mockRestore()

      const cancelSpy = jest.spyOn(IsoDownloadService.prototype, 'cancel').mockReturnValueOnce(false)
      expect(await resolver.cancelOSIsoDownload('ubuntu')).toBe(false)
      cancelSpy.mockRestore()

      const isoSvc = ISOService.getInstance()
      const syncSpy = jest.spyOn(isoSvc, 'syncISOsWithFileSystem').mockResolvedValue(undefined)
      const availSpy = jest.spyOn(isoSvc, 'getAvailableISOs').mockResolvedValueOnce([])
      expect(await resolver.availableISOs()).toEqual([])
      availSpy.mockRestore()

      expect(await resolver.syncISOs()).toBe(true)
      syncSpy.mockRestore()
    })
  })

  describe('GoldenImageResolver', () => {
    const resolver = new GoldenImageResolver()

    it('lists, fetches, publishes, deprecates, and deletes golden images', async () => {
      const virtioSpy = jest.spyOn(VirtioMod, 'getVirtioSocketWatcherService').mockReturnValue({} as any)
      const giRow = {
        id: 'gi-1',
        name: 'Win11-Gold',
        osType: 'windows',
        osVersion: '11',
        baseDiskPath: '/var/lib/infinibay/golden/gi-1.qcow2',
        sizeBytes: BigInt(1024),
        status: 'ready',
        version: 1,
        parentImageId: null,
        sourceType: 'template',
        sourceMachineId: null,
        sourceTemplateId: 'tpl-1',
        hardeningApplied: null,
        notes: null,
        createdById: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        sealedAt: new Date(),
        deprecatedAt: null
      }
      const listSpy = jest.spyOn(GoldenImageService.prototype, 'list').mockResolvedValueOnce([giRow] as any)
      expect((await resolver.goldenImages(ctx))[0].id).toBe('gi-1')
      listSpy.mockRestore()

      const getSpy = jest.spyOn(GoldenImageService.prototype, 'byId').mockResolvedValueOnce(giRow as any)
      expect((await resolver.goldenImage('gi-1', ctx))?.id).toBe('gi-1')
      getSpy.mockRestore()

      const pubSpy = jest.spyOn(GoldenImageService.prototype, 'publish').mockResolvedValueOnce({ ...giRow, status: 'ready' } as any)
      const pubRes = await resolver.publishGoldenImage('gi-1', ctx)
      expect(pubRes.success).toBe(true)
      expect(pubRes.image?.status).toBe('ready')
      pubSpy.mockRestore()

      const depSpy = jest.spyOn(GoldenImageService.prototype, 'deprecate').mockResolvedValueOnce({ ...giRow, status: 'deprecated' } as any)
      const depRes = await resolver.deprecateGoldenImage('gi-1', ctx)
      expect(depRes.success).toBe(true)
      expect(depRes.image?.status).toBe('deprecated')
      depSpy.mockRestore()

      const delSpy = jest.spyOn(GoldenImageService.prototype, 'delete').mockResolvedValueOnce(true as any)
      expect(await resolver.deleteGoldenImage('gi-1', ctx)).toBe(true)
      delSpy.mockRestore()
      virtioSpy.mockRestore()
    })
  })

  describe('PoolResolver', () => {
    const resolver = new PoolResolver()

    it('lists, gets, scales, drains, undrains, and deletes pools', async () => {
      const poolRow = {
        id: 'p1',
        name: 'Eng Pool',
        templateId: 'tpl-1',
        goldenImageId: null,
        departmentId: 'dept-1',
        type: 'persistent',
        sizeMin: 1,
        sizeMax: 5,
        idleTimeoutMinutes: 30,
        resetOnLogoff: false,
        draining: false,
        currentSize: 2,
        createdAt: new Date(),
        updatedAt: new Date()
      }
      const listSpy = jest.spyOn(PoolService.prototype, 'list').mockResolvedValueOnce([poolRow] as any)
      expect((await resolver.pools(ctx))[0].id).toBe('p1')
      listSpy.mockRestore()

      const getSpy = jest.spyOn(PoolService.prototype, 'byId').mockResolvedValue({ ...poolRow, draining: true } as any)
      expect((await resolver.pool('p1', ctx))?.id).toBe('p1')

      const drainSpy = jest.spyOn(PoolService.prototype, 'drain').mockResolvedValueOnce(undefined as any)
      const undrainSpy = jest.spyOn(PoolService.prototype, 'undrain').mockResolvedValueOnce(undefined as any)
      expect((await resolver.drainPool('p1', ctx)).pool?.draining).toBe(true)
      expect((await resolver.undrainPool('p1', ctx)).success).toBe(true)
      drainSpy.mockRestore()
      undrainSpy.mockRestore()
      getSpy.mockRestore()

      const delSpy = jest.spyOn(PoolService.prototype, 'delete').mockResolvedValueOnce(true as any)
      expect(await resolver.deletePool('p1', ctx)).toBe(true)
      delSpy.mockRestore()
    })
  })

  describe('HaResolver', () => {
    const resolver = new HaResolver()

    it('returns clusterHaStatus and toggles setMachineHaEnabled', async () => {
      const statusSpy = jest.spyOn(ClusterHealthService.prototype, 'getClusterHealth').mockResolvedValueOnce({
        clusterMode: 'standalone',
        isLeader: true,
        quorum: { healthy: true, status: 'healthy', activeMembers: 3, totalMembers: 3 },
        vip: { address: null, ownerNode: null, state: 'INIT' },
        database: { healthy: true, primaryNode: 'node-1', replicas: [] },
        storage: { shared: false, backend: 'local', path: '/var/lib/libvirt/images', healthy: true }
      } as any)
      mockPrisma.node.findMany.mockResolvedValueOnce([])
      const status = await resolver.clusterHaStatus(ctx)
      expect(status.quorum.status).toBe('healthy')
      statusSpy.mockRestore()

      mockPrisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1', name: 'VM1', haEnabled: false } as any)
      mockPrisma.machine.update.mockResolvedValueOnce({ id: 'vm-1', name: 'VM1', haEnabled: true } as any)
      const ok = await resolver.setMachineHaEnabled('vm-1', true, ctx)
      expect(ok).toBe(true)
    })
  })

  describe('NetworkResolver (deprecated global network endpoints)', () => {
    const resolver = new NetworkResolver()

    it('returns empty networks list and throws clear deprecation errors on mutations', async () => {
      expect(await resolver.networks()).toEqual([])
      await expect(resolver.network('default')).rejects.toThrow(/per-department/)
      await expect(resolver.createNetwork({} as any, ctx)).rejects.toThrow(/deprecated/)
      await expect(resolver.setNetworkIpRange({} as any, ctx)).rejects.toThrow(/deprecated/)
      await expect(resolver.setNetworkIp({} as any, ctx)).rejects.toThrow(/deprecated/)
      await expect(resolver.setNetworkBridgeName({} as any, ctx)).rejects.toThrow(/deprecated/)
      await expect(resolver.deleteNetwork({} as any, ctx)).rejects.toThrow(/deprecated/)
    })
  })

  describe('VmDiagnosticsResolver', () => {
    const resolver = new VmDiagnosticsResolver()

    it('gathers socket diagnostics + connection stats and handles missing VM cleanly', async () => {
      mockPrisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1', name: 'VM1', status: 'running', os: 'ubuntu' } as any)
      const gaSpy = jest.spyOn(QemuGaMod, 'getQemuGuestAgentService').mockResolvedValueOnce({
        diagnoseSocketIssues: jest.fn().mockResolvedValue({ diagnostics: ['ok'], recommendations: [] }),
        checkInfiniService: jest.fn().mockResolvedValue({ installed: true, running: true })
      } as any)
      const watcherSpy = jest.spyOn(VirtioMod, 'getVirtioSocketWatcherService').mockReturnValue({
        getConnectionStats: () => ({
          totalConnections: 1,
          activeConnections: 1,
          connections: [{
            vmId: 'vm-1',
            isConnected: true,
            reconnectAttempts: 0,
            lastMessageTime: new Date(),
            keepAlive: { sentCount: 5, receivedCount: 5, failureCount: 0, consecutiveFailures: 0, averageRtt: 12, successRate: 100 }
          }]
        })
      } as any)

      const diag = await resolver.vmSocketDiagnostics('vm-1', ctx)
      expect(diag.vmId).toBe('vm-1')
      expect(diag.infiniService.running).toBe(true)
      expect(diag.connectionStats?.isConnected).toBe(true)

      const stats = await resolver.socketConnectionStats()
      expect(stats?.totalConnections).toBe(1)

      mockPrisma.machine.findUnique.mockResolvedValueOnce(null)
      await expect(resolver.vmSocketDiagnostics('missing', ctx)).rejects.toThrow()

      gaSpy.mockRestore()
      watcherSpy.mockRestore()
    })
  })
})
