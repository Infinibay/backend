import { CronJob } from 'cron'
import prisma from '../utils/database'
import logger from '@main/logger'
import { DepartmentOverviewService } from '../services/DepartmentOverviewService'

const debug = logger.child({ module: 'cron:dept-auto-sleep' })
let isRunning = false

/**
 * Checks departments with Auto-Sleep enabled every 5 minutes and suspends
 * running VMs that have remained below 5% CPU for longer than autoSleepIdleMinutes.
 */
const DepartmentAutoSleepJob = new CronJob('*/5 * * * *', async () => {
  if (isRunning) return
  isRunning = true
  try {
    const depts = await prisma.department.findMany({
      where: { autoSleepEnabled: true },
      select: { id: true, name: true, autoSleepIdleMinutes: true }
    })

    if (depts.length === 0) return

    const overviewSvc = new DepartmentOverviewService(prisma)
    for (const dept of depts) {
      const cutoff = new Date(Date.now() - dept.autoSleepIdleMinutes * 60 * 1000)
      const runningVms = await prisma.machine.findMany({
        where: { departmentId: dept.id, status: 'running' },
        select: { id: true, name: true, updatedAt: true }
      })

      for (const vm of runningVms) {
        if (vm.updatedAt > cutoff) continue
        const recentHighCpu = await prisma.systemMetrics.findFirst({
          where: {
            machineId: vm.id,
            timestamp: { gte: cutoff },
            cpuUsagePercent: { gte: 5 }
          },
          select: { id: true }
        })
        if (!recentHighCpu) {
          debug.info(`Auto-Sleep: suspending idle VM "${vm.name}" in department "${dept.name}"`)
          await overviewSvc.bulkVmAction(dept.id, [vm.id], 'pause').catch((err) => {
            debug.warn(`Auto-Sleep failed for VM ${vm.id}:`, err)
          })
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
