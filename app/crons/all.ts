import UpdateVmStatusJob from './UpdateVmStatus'
import UpdateGraphicsInformationJob from './UpdateGraphicsInformation'
import PoolRefillJob from './PoolRefill'
import DetectStuckInstallsJob from './DetectStuckInstalls'
import DepartmentAutoSleepJob from './DepartmentAutoSleep'
import { createProcessHealthQueueJob } from './ProcessHealthQueue'
import { createScheduleOverallScansJob } from './ScheduleOverallScans'
import { createMetricsWatchdogJob } from './MetricsWatchdog'
import { createCleanupOrphanedHealthTasksJob } from './CleanupOrphanedHealthTasks'
import ProcessMaintenanceQueue from './ProcessMaintenanceQueue'
import CleanupStuckScripts from './CleanupStuckScripts'
import AuditRetentionJob from './AuditRetention'
import prisma from '../utils/database'
import { getEventManager } from '../services/EventManager'
import {
  getLeaderElectionService,
  type LeaderElectionService,
  type LeaderTask
} from '../services/ha/LeaderElectionService'
import { getNodeFailoverService } from '../services/ha/NodeFailoverService'

export interface CronHandles {
  stop: () => Promise<void>
}

/**
 * Convenience hook for HA services (e.g. NodeFailoverService) to register a
 * leader-gated periodic task on the shared LeaderElectionService.
 */
export function registerLeaderCronTask (
  name: string,
  task: LeaderTask,
  leaderElection?: LeaderElectionService
): () => void {
  const election = leaderElection ?? getLeaderElectionService()
  return election.registerLeaderTask(name, task)
}

export async function startCrons (leaderElection?: LeaderElectionService): Promise<CronHandles> {
  const election = leaderElection ?? getLeaderElectionService()

  // Prepare health monitoring & maintenance cron job instances once; their
  // start/stop lifecycle is gated by LeaderElectionService so that in HA mode
  // only the elected control-plane leader executes cluster crons.
  const eventManager = getEventManager()
  const processHealthQueueJob = createProcessHealthQueueJob(prisma, eventManager)
  const scheduleOverallScansJob = createScheduleOverallScansJob(prisma, eventManager)
  const metricsWatchdogJob = createMetricsWatchdogJob(prisma)
  const cleanupOrphanedHealthTasksJob = createCleanupOrphanedHealthTasksJob(prisma)
  const maintenanceQueue = new ProcessMaintenanceQueue(prisma)
  const cleanupStuckScripts = new CleanupStuckScripts(prisma)
  const auditRetention = new AuditRetentionJob(prisma)

  const startAllJobs = (): void => {
    UpdateVmStatusJob.start()
    UpdateGraphicsInformationJob.start()
    PoolRefillJob.start()
    DetectStuckInstallsJob.start()
    DepartmentAutoSleepJob.start()
    processHealthQueueJob.start()
    scheduleOverallScansJob.start()
    metricsWatchdogJob.start()
    cleanupOrphanedHealthTasksJob.start()
    maintenanceQueue.start()
    cleanupStuckScripts.start()
    auditRetention.start()
  }

  const stopAllJobs = (): void => {
    UpdateVmStatusJob.stop()
    UpdateGraphicsInformationJob.stop()
    PoolRefillJob.stop()
    DetectStuckInstallsJob.stop()
    DepartmentAutoSleepJob.stop()
    processHealthQueueJob.stop()
    scheduleOverallScansJob.stop()
    metricsWatchdogJob.stop()
    cleanupOrphanedHealthTasksJob.stop()
    maintenanceQueue.stop()
    cleanupStuckScripts.stop()
    auditRetention.stop()
  }

  // NOTE: Script schedules do NOT use a cron job.
  // Periodic rescheduling is handled in-place by VirtioSocketWatcherService.handleScriptCompletion()
  // which updates the same execution record with new scheduledFor = lastExecutedAt + repeatIntervalMinutes.
  // This avoids creating duplicate execution records and maintains a single source of truth.

  const unregister = election.registerLeaderTask('cluster-crons', {
    start: startAllJobs,
    stop: stopAllJobs
  })

  // Wire the 10-second leader-gated NodeFailoverService loop before starting leader election.
  const failoverService = getNodeFailoverService(prisma)
  failoverService.start()

  await election.start()

  return {
    stop: async () => {
      unregister()
      failoverService.stop()
      stopAllJobs()
      await election.stop()
    }
  }
}
