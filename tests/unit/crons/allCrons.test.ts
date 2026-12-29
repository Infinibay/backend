import fs from 'fs'
import os from 'os'
import path from 'path'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient, ExecutionStatus, MaintenanceTrigger } from '@prisma/client'
import { mockPrisma } from '../../setup/jest.setup'

// Capture CronJob callbacks so cron-wrapper modules can be invoked deterministically
const capturedCronCallbacks: Array<{ pattern: string, onTick: () => Promise<void> | void, instance: any }> = []
jest.mock('cron', () => ({
  CronJob: jest.fn().mockImplementation((pattern: string, onTick: () => Promise<void> | void) => {
    const inst = {
      isActive: false,
      running: false,
      start: jest.fn(function (this: any) { this.isActive = true; this.running = true }),
      stop: jest.fn(function (this: any) { this.isActive = false; this.running = false })
    }
    capturedCronCallbacks.push({ pattern, onTick, instance: inst })
    return inst
  })
}))

const mockRunRefillTick = jest.fn().mockResolvedValue(undefined)
jest.mock('@services/PoolService', () => ({
  PoolService: jest.fn(() => ({ runRefillTick: mockRunRefillTick }))
}))

const mockBulkVmAction = jest.fn().mockResolvedValue({ success: true })
jest.mock('@services/DepartmentOverviewService', () => ({
  DepartmentOverviewService: jest.fn(() => ({ bulkVmAction: mockBulkVmAction }))
}))

const mockSuspendMachine = jest.fn().mockResolvedValue({ success: true })
jest.mock('@services/VMOperationsService', () => ({
  VMOperationsService: jest.fn(() => ({ suspendMachine: mockSuspendMachine }))
}))

const mockGetDueTasks = jest.fn().mockResolvedValue([])
const mockExecuteTask = jest.fn().mockResolvedValue({ success: true })
jest.mock('@services/MaintenanceService', () => ({
  MaintenanceService: jest.fn(() => ({
    getDueTasks: mockGetDueTasks,
    executeTask: mockExecuteTask
  }))
}))

import AuditRetentionJob from '@main/crons/AuditRetention'
import CleanupStuckScripts from '@main/crons/CleanupStuckScripts'
import ProcessMaintenanceQueue from '@main/crons/ProcessMaintenanceQueue'
import { CleanupOrphanedHealthTasksJob } from '@main/crons/CleanupOrphanedHealthTasks'
import { MetricsWatchdogJob } from '@main/crons/MetricsWatchdog'
import { ProcessHealthQueueJob } from '@main/crons/ProcessHealthQueue'
import { ScheduleOverallScansJob } from '@main/crons/ScheduleOverallScans'
import DepartmentAutoSleepJob from '@main/crons/DepartmentAutoSleep'
import PoolRefillJob from '@main/crons/PoolRefill'
import UpdateGraphicsInformationJob from '@main/crons/UpdateGraphicsInformation'
import { startCrons, registerLeaderCronTask } from '@main/crons/all'

describe('Backend Cron Jobs (all uncovered cron modules)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('CleanupStuckScripts', () => {
    let prisma: DeepMockProxy<PrismaClient>
    let job: CleanupStuckScripts

    beforeEach(() => {
      prisma = mockDeep<PrismaClient>()
      job = new CleanupStuckScripts(prisma)
    })

    it('starts, reports active, and stops cleanly', () => {
      expect(job.isJobRunning()).toBe(false)
      job.start()
      expect(job.isJobRunning()).toBe(true)
      job.stop()
      expect(job.isJobRunning()).toBe(false)
    })

    it('marks executions running >2h or missing startedAt as TIMEOUT and leaves fresh ones untouched', async () => {
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000)
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000)

      prisma.scriptExecution.findMany.mockResolvedValue([
        { id: 'ex-stuck', startedAt: threeHoursAgo, stdout: null, stderr: null, script: { name: 's1' }, machine: { name: 'vm1' } },
        { id: 'ex-nostart', startedAt: null, stdout: 'out', stderr: 'err', script: { name: 's2' }, machine: { name: 'vm2' } },
        { id: 'ex-fresh', startedAt: tenMinutesAgo, stdout: null, stderr: null, script: { name: 's3' }, machine: { name: 'vm3' } }
      ] as any)
      prisma.scriptExecution.update.mockResolvedValue({} as any)

      await job.triggerManualRun()

      expect(prisma.scriptExecution.update).toHaveBeenCalledTimes(2)
      expect(prisma.scriptExecution.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'ex-stuck' },
        data: expect.objectContaining({ status: ExecutionStatus.TIMEOUT, stdout: '' })
      }))
      expect(prisma.scriptExecution.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'ex-nostart' },
        data: expect.objectContaining({ status: ExecutionStatus.TIMEOUT })
      }))

      const stats = await job.getStats()
      expect(stats).toEqual({ totalRunningScripts: 3, potentiallyStuckScripts: 2 })
    })

    it('handles empty running list and DB errors gracefully', async () => {
      prisma.scriptExecution.findMany.mockResolvedValueOnce([])
      await expect(job.triggerManualRun()).resolves.toBeUndefined()
      expect(prisma.scriptExecution.update).not.toHaveBeenCalled()

      prisma.scriptExecution.findMany.mockRejectedValueOnce(new Error('DB down'))
      await expect(job.triggerManualRun()).resolves.toBeUndefined()
    })
  })

  describe('ProcessMaintenanceQueue', () => {
    let prisma: DeepMockProxy<PrismaClient>
    let job: ProcessMaintenanceQueue

    beforeEach(() => {
      prisma = mockDeep<PrismaClient>()
      job = new ProcessMaintenanceQueue(prisma)
    })

    it('executes due maintenance tasks and handles mixed success/failure', async () => {
      mockGetDueTasks.mockResolvedValueOnce([
        { id: 't1', name: 'Cleanup' },
        { id: 't2', name: 'Reboot' },
        { id: 't3', name: 'ThrowTask' }
      ])
      mockExecuteTask
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce({ success: false, error: 'VM offline' })
        .mockRejectedValueOnce(new Error('timeout'))

      await job.triggerManualRun()

      expect(mockExecuteTask).toHaveBeenCalledTimes(3)
      expect(mockExecuteTask).toHaveBeenCalledWith('t1', MaintenanceTrigger.SCHEDULED)
    })

    it('returns queue stats accurately', async () => {
      const lastDate = new Date('2026-01-01T00:00:00Z')
      prisma.maintenanceTask.count.mockResolvedValueOnce(5).mockResolvedValueOnce(2)
      prisma.maintenanceHistory.count.mockResolvedValueOnce(1)
      prisma.maintenanceHistory.findFirst.mockResolvedValueOnce({ executedAt: lastDate } as any)

      const stats = await job.getQueueStats()
      expect(stats).toEqual({
        totalEnabledTasks: 5,
        dueTasksCount: 2,
        runningTasksCount: 1,
        lastProcessedAt: lastDate
      })
    })
  })

  describe('AuditRetentionJob', () => {
    let prisma: DeepMockProxy<PrismaClient>
    let tmpDir: string

    beforeEach(() => {
      prisma = mockDeep<PrismaClient>()
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-audit-ret-'))
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('skips when no audit rows are eligible before cutoff', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([{ minRetainedSeq: '1', maxSeq: '10' }])
      const job = new AuditRetentionJob(prisma)
      job.start()
      job.stop()

      const res = await job.run({ retentionDays: 90, archiveDir: tmpDir, archiveEnabled: true })
      expect(res).toEqual({ archivedCount: 0, deletedCount: 0 })
    })

    it('archives eligible rows to ndjson.gz + manifest and purges them in a transaction', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([{ minRetainedSeq: '3', maxSeq: '5' }])
      const expiredRows = [
        {
          id: 'e1', seq: BigInt(1), timestamp: new Date('2024-01-01T00:00:00Z'),
          actorType: 'USER', actorId: 'u1', actorEmail: 'a@b.c', action: 'vm.start',
          category: 'vm', status: 'SUCCESS', severity: 'INFO', summary: 'started',
          prevHash: null, eventHash: 'hash1'
        },
        {
          id: 'e2', seq: BigInt(2), timestamp: new Date('2024-01-02T00:00:00Z'),
          actorType: 'USER', actorId: 'u1', actorEmail: 'a@b.c', action: 'vm.stop',
          category: 'vm', status: 'SUCCESS', severity: 'INFO', summary: 'stopped',
          prevHash: 'hash1', eventHash: 'hash2'
        }
      ]
      prisma.auditEvent.findMany
        .mockResolvedValueOnce(expiredRows as any)
        .mockResolvedValueOnce([])

      prisma.$transaction.mockImplementation(async (fn: any) => {
        const tx = {
          $executeRaw: jest.fn().mockResolvedValue(2),
          $queryRaw: jest.fn().mockResolvedValue([{ deleted: 2 }])
        }
        return fn(tx)
      })

      const job = new AuditRetentionJob(prisma)
      const res = await job.run({ retentionDays: 90, archiveDir: tmpDir, archiveEnabled: true })

      expect(res.archivedCount).toBe(2)
      expect(res.archiveFile).toMatch(/\.ndjson\.gz$/)
      expect(res.manifestFile).toMatch(/\.manifest\.json$/)
      expect(res.sha256).toHaveLength(64)
      expect(fs.existsSync(path.join(tmpDir, res.archiveFile!))).toBe(true)
      const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, res.manifestFile!), 'utf8'))
      expect(manifest.rowCount).toBe(2)
      expect(manifest.firstSeq).toBe('1')
      expect(manifest.lastSeq).toBe('2')
      expect(manifest.lastHash).toBe('hash2')
    })

    it('supports purge-only mode when archiving is disabled', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([{ minRetainedSeq: null, maxSeq: '5' }])
      prisma.$transaction.mockImplementation(async (fn: any) => {
        const tx = {
          $executeRaw: jest.fn().mockResolvedValue(5),
          $queryRaw: jest.fn().mockResolvedValue([{ deleted: 5 }])
        }
        return fn(tx)
      })
      const job = new AuditRetentionJob(prisma)
      const res = await job.run({ retentionDays: 60, archiveEnabled: false })
      expect(res.archivedCount).toBe(0)
      expect(res.deletedCount).toBeGreaterThanOrEqual(0)
    })
  })

  describe('Module-level CronJobs (DepartmentAutoSleep, PoolRefill, UpdateGraphicsInformation)', () => {
    it('DepartmentAutoSleep suspends confirmed-idle department & pool VMs and skips agentless/active VMs', async () => {
      const entry = capturedCronCallbacks.find(c => c.instance === DepartmentAutoSleepJob)
      expect(entry).toBeDefined()

      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
      mockPrisma.department.findMany.mockResolvedValue([
        { id: 'd1', name: 'Eng', autoSleepIdleMinutes: 30 }
      ] as any)
      mockPrisma.machine.findMany
        .mockResolvedValueOnce([
          { id: 'vm-idle', name: 'IdleVM', updatedAt: oldTime },
          { id: 'vm-agentless', name: 'NoAgent', updatedAt: oldTime }
        ] as any)
        .mockResolvedValueOnce([
          { id: 'vm-pool-idle', name: 'PoolVM', updatedAt: oldTime }
        ] as any)
      mockPrisma.pool.findMany.mockResolvedValue([
        { id: 'p1', name: 'VDI Pool', idleTimeoutMinutes: 15 }
      ] as any)

      // vm-idle: has metric, no high CPU -> suspend
      // vm-agentless: no metrics at all -> do NOT suspend
      // vm-pool-idle: has metric, no high CPU -> suspend
      mockPrisma.systemMetrics.findFirst
        .mockResolvedValueOnce({ id: 'm1' } as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'm2' } as any)
        .mockResolvedValueOnce(null)

      await entry!.onTick()

      expect(mockBulkVmAction).toHaveBeenCalledWith('d1', ['vm-idle'], 'pause')
      expect(mockSuspendMachine).toHaveBeenCalledWith('vm-pool-idle')
    })

    it('PoolRefill invokes PoolService.runRefillTick and guards against overlapping ticks', async () => {
      const entry = capturedCronCallbacks.find(c => c.instance === PoolRefillJob)
      expect(entry).toBeDefined()

      let release!: () => void
      mockRunRefillTick.mockImplementationOnce(() => new Promise<void>(r => { release = r }))

      const p1 = entry!.onTick()
      const p2 = entry!.onTick() // should skip because refillRunning=true
      await p2
      expect(mockRunRefillTick).toHaveBeenCalledTimes(1)
      release()
      await p1
    })

    it('UpdateGraphicsInformation inspects machines read-only and detects corrupted port=-1 configs', async () => {
      const entry = capturedCronCallbacks.find(c => c.instance === UpdateGraphicsInformationJob)
      expect(entry).toBeDefined()

      mockPrisma.machine.findMany.mockResolvedValueOnce([
        { id: 'm1', name: 'BrokenVM', configuration: { graphicPort: -1, graphicProtocol: 'spice' } },
        { id: 'm2', name: 'NoConfig', configuration: null }
      ] as any)

      await expect(entry!.onTick()).resolves.toBeUndefined()
      expect(mockPrisma.machineConfiguration.update).not.toHaveBeenCalled()
    })
  })

  describe('Health crons & crons/all.ts orchestration', () => {
    it('wires all jobs via LeaderElectionService in startCrons and stops cleanly', async () => {
      const registered: Record<string, { start: () => void, stop: () => void }> = {}
      const fakeLeaderElection: any = {
        registerLeaderTask: jest.fn((name: string, task: any) => {
          registered[name] = task
          return jest.fn()
        }),
        start: jest.fn(async () => {
          registered['cluster-crons']?.start()
        }),
        stop: jest.fn().mockResolvedValue(undefined)
      }

      const unregisterCustom = registerLeaderCronTask('custom-task', { start: jest.fn(), stop: jest.fn() }, fakeLeaderElection)
      expect(typeof unregisterCustom).toBe('function')

      const handles = await startCrons(fakeLeaderElection)
      expect(fakeLeaderElection.registerLeaderTask).toHaveBeenCalledWith('cluster-crons', expect.any(Object))
      expect(fakeLeaderElection.start).toHaveBeenCalled()

      await handles.stop()
      expect(fakeLeaderElection.stop).toHaveBeenCalled()

      // Verify the 4 health cron classes instantiate and stop cleanly too
      const prisma = mockDeep<PrismaClient>()
      const c1 = new CleanupOrphanedHealthTasksJob(prisma)
      const c2 = new MetricsWatchdogJob(prisma)
      const c3 = new ProcessHealthQueueJob(prisma, { dispatchEvent: jest.fn() } as any)
      const c4 = new ScheduleOverallScansJob(prisma, { dispatchEvent: jest.fn() } as any)
      c1.start(); c1.stop()
      c2.start(); c2.stop()
      c3.start(); c3.stop()
      c4.start(); c4.stop()
    })
  })
})
