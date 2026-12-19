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

export interface CronHandles {
  stop: () => void
}

export async function startCrons (): Promise<CronHandles> {
  UpdateVmStatusJob.start()
  UpdateGraphicsInformationJob.start()
  PoolRefillJob.start()
  DetectStuckInstallsJob.start()
  DepartmentAutoSleepJob.start()

  // Start health monitoring cron jobs
  const eventManager = getEventManager()
  const processHealthQueueJob = createProcessHealthQueueJob(prisma, eventManager)
  const scheduleOverallScansJob = createScheduleOverallScansJob(prisma, eventManager)
  const metricsWatchdogJob = createMetricsWatchdogJob(prisma)
  const cleanupOrphanedHealthTasksJob = createCleanupOrphanedHealthTasksJob(prisma)

  processHealthQueueJob.start()
  scheduleOverallScansJob.start()
  metricsWatchdogJob.start()
  cleanupOrphanedHealthTasksJob.start()

  // Start maintenance queue processing
  const maintenanceQueue = new ProcessMaintenanceQueue(prisma)
  maintenanceQueue.start()

  // Start stuck scripts cleanup (runs every 5 minutes)
  const cleanupStuckScripts = new CleanupStuckScripts(prisma)
  cleanupStuckScripts.start()

  // Start audit log retention & archiving (runs daily at 03:15 UTC)
  const auditRetention = new AuditRetentionJob(prisma)
  auditRetention.start()

  // NOTE: Script schedules do NOT use a cron job.
  // Periodic rescheduling is handled in-place by VirtioSocketWatcherService.handleScriptCompletion()
  // which updates the same execution record with new scheduledFor = lastExecutedAt + repeatIntervalMinutes.
  // This avoids creating duplicate execution records and maintains a single source of truth.

  return {
    stop: () => {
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
  }
}
