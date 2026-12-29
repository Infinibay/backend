import 'reflect-metadata'
import { mockPrisma } from '../../setup/jest.setup'
import { createAdminContext } from '../../setup/test-helpers'

import { AutoCheckResolver } from '@graphql/resolvers/AutoCheckResolver'
import { MaintenanceResolver } from '@graphql/resolvers/MaintenanceResolver'
import { RecommendationResolutionResolver } from '@graphql/resolvers/RecommendationResolutionResolver'
import { VMHealthHistoryResolver } from '@graphql/resolvers/VMHealthHistoryResolver'
import { BackgroundHealthResolver } from '@graphql/resolvers/health/BackgroundHealthResolver'
import { MetricsResolver, publishSystemMetricsUpdate } from '@graphql/resolvers/metrics/resolver'
import { ProcessResolver } from '@graphql/resolvers/ProcessResolver'
import * as ServiceType from '@graphql/types/ServiceType'

import * as VirtioMod from '@services/VirtioSocketWatcherService'
import { MaintenanceService } from '@services/MaintenanceService'
import { RecommendationResolverService } from '@services/recommendations/RecommendationResolverService'
import { ProcessManager } from '@services/ProcessManager'
import * as SocketMod from '@services/SocketService'
import { ErrorHandler } from '@utils/errors/ErrorHandler'
import { pubsub } from '@main/utils/pubsub'

describe('Health, Maintenance, Metrics, Process & Resolution Resolvers', () => {
  let ctx: any

  beforeEach(() => {
    jest.clearAllMocks()
    ctx = createAdminContext()
    ctx.assertCan = jest.fn().mockResolvedValue(undefined)
    ctx.can = jest.fn().mockResolvedValue(true)
    ctx.scopedWhere = jest.fn().mockResolvedValue({})
    ctx.audit = { record: jest.fn().mockResolvedValue(undefined) }
    ctx.virtioSocketWatcher = { sendSafeCommand: jest.fn(), isVmConnected: jest.fn().mockReturnValue(true) }
  })

  it('loads ServiceType GraphQL module cleanly', () => {
    expect(Object.keys(ServiceType).length).toBeGreaterThan(0)
  })

  describe('AutoCheckResolver', () => {
    const resolver = new AutoCheckResolver()

    it('computes health status from agent RunAllHealthChecks response and handles errors', async () => {
      const sendSafeCommand = jest.fn().mockResolvedValueOnce({
        success: true,
        data: {
          disk_space: { status: 'passed', message: 'OK' },
          defender: { status: 'warning', message: 'Outdated signatures' },
          updates: { status: 'failed', message: 'Pending critical updates' }
        }
      })
      const watcherSpy = jest.spyOn(VirtioMod, 'getVirtioSocketWatcherService').mockReturnValue({ sendSafeCommand } as any)

      const res = await resolver.getVMHealthStatus('vm-1', ctx)
      expect(res.checks).toHaveLength(3)
      expect(res.overallScore).toBeLessThan(100)

      watcherSpy.mockRestore()
    })
  })

  describe('MaintenanceResolver', () => {
    const resolver = new MaintenanceResolver()

    it('lists tasks, fetches single task, clamps history limit, and computes stats', async () => {
      const now = new Date()
      const taskRow = {
        id: 'mt-1', machineId: 'vm-1', taskType: 'DISK_CLEANUP', name: 'Cleanup', description: null,
        isEnabled: true, isRecurring: true, cronSchedule: '0 2 * * *', runAt: null,
        nextRunAt: now, lastRunAt: null, executionStatus: 'IDLE', parameters: {},
        createdByUserId: 'admin-1', createdAt: now, updatedAt: now
      }
      const watcherSpy = jest.spyOn(VirtioMod, 'getVirtioSocketWatcherService').mockReturnValue({} as any)
      const getTasksSpy = jest.spyOn(MaintenanceService.prototype, 'getTasksForVM').mockResolvedValueOnce([taskRow] as any)
      expect((await resolver.maintenanceTasks('vm-1', 'enabled', ctx))[0].id).toBe('mt-1')
      getTasksSpy.mockRestore()
      watcherSpy.mockRestore()

      mockPrisma.maintenanceTask.findUnique.mockResolvedValueOnce(taskRow as any)
      expect((await resolver.maintenanceTask('mt-1', ctx))?.name).toBe('Cleanup')

      mockPrisma.maintenanceTask.findUnique.mockResolvedValueOnce(null)
      expect(await resolver.maintenanceTask('missing', ctx)).toBeNull()

      mockPrisma.maintenanceHistory.findMany.mockResolvedValueOnce([])
      await resolver.maintenanceHistory('vm-1', 9999, undefined, undefined, ctx)
      expect(mockPrisma.maintenanceHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 200 }))

      mockPrisma.maintenanceTask.count.mockResolvedValue(2)
      mockPrisma.maintenanceHistory.count.mockResolvedValue(5)
      mockPrisma.maintenanceHistory.findFirst.mockResolvedValueOnce({ executedAt: now } as any)
      const stats = await resolver.maintenanceStats('vm-1', ctx)
      expect(stats.totalTasks).toBe(2)
    })
  })

  describe('RecommendationResolutionResolver', () => {
    const resolver = new RecommendationResolutionResolver()
    const baseRes = {
      id: 'res-1', recommendationId: 'rec-1', machineId: 'vm-1', actionKey: 'disk_cleanup',
      status: 'RUNNING', progress: 40, progressMessage: 'Cleaning', params: null, result: null,
      error: null, triggeredByUserId: 'admin-1', startedAt: new Date(), completedAt: null,
      createdAt: new Date(), updatedAt: new Date()
    }

    it('resolves, cancels, maps NOT_FOUND/FORBIDDEN errors, and fetches active resolutions', async () => {
      const resolveSpy = jest.spyOn(RecommendationResolverService.prototype, 'resolve')
        .mockResolvedValueOnce(baseRes as any)
        .mockRejectedValueOnce(new Error('Recommendation not found'))
        .mockRejectedValueOnce(new Error('Access denied'))

      const resolved = await resolver.resolveRecommendation('rec-1', 'disk_cleanup', ctx)
      expect(resolved.id).toBe('res-1')
      await expect(resolver.resolveRecommendation('missing', 'disk_cleanup', ctx)).rejects.toThrow(/not found/i)
      await expect(resolver.resolveRecommendation('rec-1', 'disk_cleanup', ctx)).rejects.toThrow(/Access denied/i)
      resolveSpy.mockRestore()

      const cancelSpy = jest.spyOn(RecommendationResolverService.prototype, 'cancel')
        .mockResolvedValueOnce({ ...baseRes, status: 'CANCELLED' } as any)
      expect((await resolver.cancelResolution('res-1', ctx)).status).toBe('CANCELLED')
      cancelSpy.mockRestore()

      mockPrisma.recommendationResolution.findUnique.mockResolvedValueOnce({
        ...baseRes,
        recommendation: { machine: { userId: 'u1', departmentId: 'd1' } }
      } as any)
      expect((await resolver.recommendationResolution('res-1', ctx))?.id).toBe('res-1')

      mockPrisma.machine.findUnique.mockResolvedValueOnce({ userId: 'u1' } as any)
      mockPrisma.recommendationResolution.findMany.mockResolvedValueOnce([baseRes] as any)
      expect(await resolver.activeResolutionsForMachine('vm-1', ctx)).toHaveLength(1)
    })
  })

  describe('VMHealthHistoryResolver & BackgroundHealthResolver', () => {
    it('VMHealthHistoryResolver returns health history and queue entries', async () => {
      const resolver = new VMHealthHistoryResolver()
      mockPrisma.vMHealthSnapshot.findMany.mockResolvedValueOnce([
        { id: 's1', machineId: 'vm-1', snapshotDate: new Date(), overallStatus: 'HEALTHY', checksCompleted: 4, checksFailed: 0, createdAt: new Date(), updatedAt: new Date() }
      ] as any)
      const hist = await resolver.vmHealthHistory('vm-1', 10, 0, ctx)
      expect(hist).toHaveLength(1)
    })

    it('BackgroundHealthResolver reports status and queue statistics', async () => {
      ErrorHandler.initialize(mockPrisma as any, { emit: jest.fn() } as any)
      const sockSpy = jest.spyOn(SocketMod, 'getSocketService').mockReturnValue({
        sendToUser: jest.fn(), broadcast: jest.fn(), emit: jest.fn()
      } as any)
      const resolver = new BackgroundHealthResolver()
      mockPrisma.machine.count.mockResolvedValueOnce(5)
      ;(mockPrisma.vMHealthCheckQueue as any).groupBy = jest.fn()
        .mockResolvedValueOnce([{ machineId: 'vm-1' }])
        .mockResolvedValueOnce([{ machineId: 'vm-1' }, { machineId: 'vm-2' }])
      mockPrisma.vMHealthCheckQueue.count.mockResolvedValueOnce(2)

      const status = await resolver.backgroundHealthServiceStatus(ctx)
      expect(status.totalVMsMonitored).toBe(5)
      expect(status.activeQueues).toBe(1)
      expect(status.pendingChecks).toBe(2)

      mockPrisma.vMHealthCheckQueue.count.mockResolvedValue(1)
      const qStats = await resolver.healthQueueStatistics(ctx)
      expect(qStats.totalQueues).toBe(2)
      sockSpy.mockRestore()
    })
  })

  describe('MetricsResolver & ProcessResolver', () => {
    it('MetricsResolver returns metrics payload and publishes updates via pubsub', async () => {
      const resolver = new MetricsResolver()
      const sample = { cpuUsage: 42 } as any
      expect(await resolver.systemMetricsUpdated('vm-1', { machineId: 'vm-1', metrics: sample })).toBe(sample)
      await expect(resolver.systemMetricsUpdated('vm-1', undefined)).rejects.toThrow(/payload not available/i)

      const pubSpy = jest.spyOn(pubsub, 'publish').mockResolvedValueOnce(undefined as never)
      await publishSystemMetricsUpdate('vm-1', sample)
      expect(pubSpy).toHaveBeenCalledWith(expect.any(String), { machineId: 'vm-1', metrics: sample })
      pubSpy.mockRestore()
    })

    it('ProcessResolver kills single/batch processes and rejects empty or >100 pids', async () => {
      const resolver = new ProcessResolver()
      const killSpy = jest.spyOn(ProcessManager.prototype, 'killProcess').mockResolvedValueOnce({
        success: true, message: 'killed', pid: 1234, processName: 'sleep'
      } as any)
      const sockSpy = jest.spyOn(SocketMod, 'getSocketService').mockReturnValue({ sendToUser: jest.fn() } as any)
      mockPrisma.machine.findUnique.mockResolvedValueOnce({ userId: 'u1' } as any)

      const single = await resolver.killProcess('vm-1', 1234, false, ctx)
      expect(single.success).toBe(true)
      killSpy.mockRestore()

      await expect(resolver.killProcesses('vm-1', [], false, ctx)).rejects.toThrow(/between 1 and 100/i)
      const tooMany = Array.from({ length: 101 }, (_, i) => i + 1)
      await expect(resolver.killProcesses('vm-1', tooMany, false, ctx)).rejects.toThrow(/between 1 and 100/i)

      const batchSpy = jest.spyOn(ProcessManager.prototype, 'killProcesses').mockResolvedValueOnce([
        { success: true, message: 'ok', pid: 10, processName: 'a' }
      ] as any)
      mockPrisma.machine.findUnique.mockResolvedValueOnce({ userId: 'u1' } as any)
      const batch = await resolver.killProcesses('vm-1', [10, 10], true, ctx)
      expect(batch).toHaveLength(1)
      batchSpy.mockRestore()
      sockSpy.mockRestore()
    })
  })
})
