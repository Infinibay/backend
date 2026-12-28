import { CronJob } from 'cron'
import prisma from '../utils/database'
import logger from '@main/logger'
import { DepartmentOverviewService } from '../services/DepartmentOverviewService'
import { VMOperationsService } from '../services/VMOperationsService'

const debug = logger.child({ module: 'cron:dept-auto-sleep' })
let isRunning = false

/**
 * Checks departments with Auto-Sleep enabled and pools with idleTimeoutMinutes > 0
 * every 5 minutes, suspending completed running VMs that have telemetry confirming
 * they remained below 5% CPU for longer than the configured idle threshold.
 */
const DepartmentAutoSleepJob = new CronJob('*/5 * * * *', async () => {
  if (isRunning) return
  isRunning = true
  try {
    const suspendedIds = new Set<string>()
    const overviewSvc = new DepartmentOverviewService(prisma)
    const vmOps = new VMOperationsService(prisma)

    const isVmConfirmedIdle = async (machineId: string, cutoff: Date): Promise<boolean> => {
      // Never suspend VMs that have zero telemetry samples since cutoff (e.g. agentless
      // or freshly booted VMs whose guest agent hasn't reported metrics yet).
      const hasAnyMetric = await prisma.systemMetrics.findFirst({
        where: { machineId, timestamp: { gte: cutoff } },
        select: { id: true }
      })
      if (!hasAnyMetric) return false

      const recentHighCpu = await prisma.systemMetrics.findFirst({
        where: {
          machineId,
          timestamp: { gte: cutoff },
          cpuUsagePercent: { gte: 5 }
        },
        select: { id: true }
      })
      return !recentHighCpu
    }

    // 1. Department-level Auto-Sleep policies
    const depts = await prisma.department.findMany({
      where: { autoSleepEnabled: true },
      select: { id: true, name: true, autoSleepIdleMinutes: true }
    })

    for (const dept of depts) {
      const cutoff = new Date(Date.now() - dept.autoSleepIdleMinutes * 60 * 1000)
      const runningVms = await prisma.machine.findMany({
        where: {
          departmentId: dept.id,
          status: 'running',
          configuration: { setupComplete: true }
        },
        select: { id: true, name: true, updatedAt: true }
      })

      for (const vm of runningVms) {
        if (vm.updatedAt > cutoff) continue
        if (await isVmConfirmedIdle(vm.id, cutoff)) {
          debug.info(`Auto-Sleep: suspending idle VM "${vm.name}" in department "${dept.name}"`)
          await overviewSvc.bulkVmAction(dept.id, [vm.id], 'pause').catch((err) => {
            debug.warn(`Auto-Sleep failed for VM ${vm.id}:`, err)
          })
          suspendedIds.add(vm.id)
        }
      }
    }

    // 2. Pool-level idleTimeoutMinutes enforcement
    const pools = await prisma.pool.findMany({
      where: { idleTimeoutMinutes: { gt: 0 }, status: 'active' },
      select: { id: true, name: true, idleTimeoutMinutes: true }
    })

    for (const pool of pools) {
      if (!pool.idleTimeoutMinutes || pool.idleTimeoutMinutes <= 0) continue
      const cutoff = new Date(Date.now() - pool.idleTimeoutMinutes * 60 * 1000)
      const runningPoolVms = await prisma.machine.findMany({
        where: {
          poolId: pool.id,
          status: 'running',
          configuration: { setupComplete: true }
        },
        select: { id: true, name: true, updatedAt: true }
      })

      for (const vm of runningPoolVms) {
        if (suspendedIds.has(vm.id) || vm.updatedAt > cutoff) continue
        if (await isVmConfirmedIdle(vm.id, cutoff)) {
          debug.info(`Pool idle timeout (${pool.idleTimeoutMinutes}m): suspending VM "${vm.name}" in pool "${pool.name}"`)
          await vmOps.suspendMachine(vm.id).catch((err) => {
            debug.warn(`Pool Auto-Sleep failed for VM ${vm.id}:`, err)
          })
          suspendedIds.add(vm.id)
        }
      }
    }
  } catch (err) {
    debug.error('DepartmentAutoSleepJob error:', err)
  } finally {
    isRunning = false
  }
})

export default DepartmentAutoSleepJob
