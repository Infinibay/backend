import { PrismaClient } from '@prisma/client'
import { BackupType, BackupCompression } from '@infinibay/infinization'
import logger from '@main/logger'
import { UserInputError } from '@utils/errors'
import { VMOperationsService } from './VMOperationsService'
import { BackupService } from './BackupService'

const debug = logger.child({ module: 'dept-overview' })

export class DepartmentOverviewService {
  private prisma: PrismaClient

  constructor (prisma: PrismaClient) {
    this.prisma = prisma
  }

  async getOverview (departmentId: string, options?: { includeAudit?: boolean }) {
    const dept = await this.prisma.department.findUnique({
      where: { id: departmentId },
      include: {
        machines: {
          include: {
            configuration: true,
            backups: {
              select: { totalSize: true, status: true, createdAt: true },
              orderBy: { createdAt: 'desc' },
              take: 5
            },
            backupSchedules: { where: { enabled: true }, select: { id: true } }
          }
        },
        pools: { select: { id: true } },
        memberships: { select: { id: true } },
        vpnPeers: { select: { id: true } }
      }
    })

    if (!dept) throw new UserInputError('Department not found')

    let activeDesktops = 0
    let allocatedVcpus = 0
    let runningVcpus = 0
    let allocatedRamGB = 0
    let runningRamGB = 0
    let reservedVramMinMB = 0
    let reservedVramMaxMB = 0
    let runningVramMinMB = 0
    let allocatedStorageGB = 0
    let backupBytes = 0
    let protectedDesktops = 0
    let gpuDesktops = 0

    const inactiveStatuses = new Set(['archived', 'deleting', 'delete_failed'])
    const runningMachineIds: string[] = []
    for (const vm of dept.machines) {
      const statusLower = (vm.status || '').toLowerCase()
      if (inactiveStatuses.has(statusLower)) {
        for (const b of vm.backups) {
          backupBytes += Number(b.totalSize || 0)
        }
        continue
      }

      activeDesktops += 1
      const cfg = vm.configuration
      const cores = vm.cpuCores || 0
      const ramGB = vm.ramGB || 0
      const diskGB = vm.diskSizeGB || 0
      const isRunning = statusLower === 'running'

      allocatedVcpus += cores
      allocatedRamGB += ramGB
      allocatedStorageGB += diskGB

      if (isRunning) {
        runningVcpus += cores
        runningRamGB += ramGB
        runningMachineIds.push(vm.id)
      }

      const gpuMode = (cfg?.gpuMode || 'none').toLowerCase()
      if (cfg?.gpuVramMinMb || cfg?.gpuVramMaxMb || gpuMode === 'shared' || gpuMode === 'passthrough') {
        gpuDesktops += 1
        reservedVramMinMB += cfg?.gpuVramMinMb || 0
        reservedVramMaxMB += cfg?.gpuVramMaxMb || cfg?.gpuVramMinMb || 0
        if (isRunning) {
          runningVramMinMB += cfg?.gpuVramMinMb || 0
        }
      }

      if (vm.backupSchedules.length > 0 || vm.backups.some(b => b.status === 'COMPLETED')) {
        protectedDesktops += 1
      }
      for (const b of vm.backups) {
        backupBytes += Number(b.totalSize || 0)
      }
    }

    // Identify idle running VMs: running VMs whose latest SystemMetrics shows CPU < 5%
    const idleMachineIds: string[] = []
    let reclaimableRamGB = 0
    let reclaimableVramGB = 0

    if (runningMachineIds.length > 0) {
      const recentMetrics = await this.prisma.systemMetrics.findMany({
        where: { machineId: { in: runningMachineIds } },
        orderBy: { timestamp: 'desc' },
        distinct: ['machineId']
      })
      const metricsByVm = new Map(recentMetrics.map(m => [m.machineId, m]))

      for (const vm of dept.machines) {
        if ((vm.status || '').toLowerCase() !== 'running') continue
        const metric = metricsByVm.get(vm.id)
        const cpuPct = metric ? Number(metric.cpuUsagePercent || 0) : 0
        if (cpuPct < 5) {
          idleMachineIds.push(vm.id)
          reclaimableRamGB += vm.ramGB || 0
          reclaimableVramGB += Math.round(((vm.configuration?.gpuVramMinMb || 0) / 1024) * 10) / 10
        }
      }
    }

    // Recent activity from AuditEvent, SystemEvent (for department VMs) + PolicyAuditLog (for department)
    const includeAudit = options?.includeAudit === true
    const machineIds = dept.machines.map(m => m.id)
    const [auditEvents, systemEvents, policyLogs] = await Promise.all([
      includeAudit
        ? this.prisma.auditEvent.findMany({
          where: { departmentId },
          orderBy: { timestamp: 'desc' },
          take: 10
        })
        : Promise.resolve([]),
      machineIds.length > 0
        ? this.prisma.systemEvent.findMany({
          where: { machineId: { in: machineIds } },
          orderBy: { timestamp: 'desc' },
          take: 10
        })
        : Promise.resolve([]),
      includeAudit
        ? this.prisma.policyAuditLog.findMany({
          where: { targetId: departmentId },
          include: { actor: { select: { firstName: true, lastName: true, email: true } } },
          orderBy: { createdAt: 'desc' },
          take: 10
        })
        : Promise.resolve([])
    ])

    const machineNameById = new Map(dept.machines.map(m => [m.id, m.name]))
    const activity = [
      ...auditEvents.map(ev => ({
        id: `aud-${ev.id}`,
        title: ev.summary,
        detail: ev.actorName || ev.actorEmail || ev.actorType,
        severity: (ev.severity || 'INFO').toUpperCase(),
        timestamp: ev.timestamp
      })),
      ...systemEvents.map(ev => ({
        id: `ev-${ev.id}`,
        title: ev.title || ev.eventType.replace(/_/g, ' '),
        detail: `${machineNameById.get(ev.machineId) || 'Desktop'} · ${ev.description}`,
        severity: (ev.severity || 'INFO').toUpperCase(),
        timestamp: ev.timestamp
      })),
      ...policyLogs.map(log => ({
        id: `pol-${log.id}`,
        title: log.summary,
        detail: log.actor ? `${log.actor.firstName} ${log.actor.lastName}`.trim() || log.actor.email : 'System',
        severity: 'INFO',
        timestamp: log.createdAt
      }))
    ]
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .slice(0, 8)

    const positiveOrUndef = (v: number | null | undefined): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined

    return {
      departmentId: dept.id,
      totalDesktops: activeDesktops,
      runningDesktops: runningMachineIds.length,
      gpuDesktops,
      poolsCount: dept.pools.length,
      membersCount: dept.memberships.length,
      vpnPeersCount: dept.vpnPeers.length,
      allocatedVcpus,
      runningVcpus,
      maxVcpus: positiveOrUndef(dept.maxVcpus),
      allocatedRamGB,
      runningRamGB,
      maxRamGB: positiveOrUndef(dept.maxRamGB),
      reservedVramMinGB: Math.round((reservedVramMinMB / 1024) * 10) / 10,
      reservedVramMaxGB: Math.round((reservedVramMaxMB / 1024) * 10) / 10,
      runningVramGB: Math.round((runningVramMinMB / 1024) * 10) / 10,
      maxVramGB: positiveOrUndef(dept.maxVramGB),
      allocatedStorageGB,
      backupStorageGB: Math.round((backupBytes / (1024 * 1024 * 1024)) * 100) / 100,
      maxStorageGB: positiveOrUndef(dept.maxStorageGB),
      maxDesktops: positiveOrUndef(dept.maxDesktops),
      protectedDesktops,
      idleDesktopsCount: idleMachineIds.length,
      idleMachineIds,
      reclaimableRamGB,
      reclaimableVramGB,
      autoSleepEnabled: dept.autoSleepEnabled,
      autoSleepIdleMinutes: dept.autoSleepIdleMinutes,
      sharedStorageEnabled: dept.sharedStorageEnabled,
      vpnEnabled: dept.vpnEnabled,
      privateDnsEnabled: dept.privateDnsEnabled,
      privateDnsDomain: dept.privateDnsDomain || `${dept.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}.local`,
      recentActivity: activity
    }
  }

  async stopIdleDesktops (departmentId: string) {
    const overview = await this.getOverview(departmentId)
    if (overview.idleMachineIds.length === 0) {
      return { success: true, affectedCount: 0, failedCount: 0, message: 'No idle desktops found to suspend.' }
    }

    const vmOps = new VMOperationsService(this.prisma)
    let affected = 0
    let failed = 0

    for (const machineId of overview.idleMachineIds) {
      try {
        const res = await vmOps.suspendMachine(machineId)
        if (res.success) affected += 1
        else failed += 1
      } catch (err) {
        debug.warn(`Failed to suspend idle VM ${machineId}:`, err)
        failed += 1
      }
    }

    return {
      success: failed === 0,
      affectedCount: affected,
      failedCount: failed,
      message: affected > 0
        ? `Suspended ${affected} idle desktop${affected === 1 ? '' : 's'}${failed > 0 ? ` (${failed} failed)` : ''}.`
        : 'Could not suspend idle desktops.'
    }
  }

  async bulkVmAction (
    departmentId: string,
    machineIds: string[],
    action: 'start' | 'stop' | 'pause' | 'snapshot'
  ) {
    if (!machineIds.length) {
      throw new UserInputError('Select at least one desktop')
    }

    // Verify all requested machines belong to this department
    const machines = await this.prisma.machine.findMany({
      where: { id: { in: machineIds }, departmentId },
      select: { id: true, name: true, status: true }
    })

    if (machines.length === 0) {
      throw new UserInputError('No matching desktops found in this department')
    }

    const vmOps = new VMOperationsService(this.prisma)
    let affected = 0
    let failed = 0
    const errors: string[] = []

    for (const vm of machines) {
      try {
        if (action === 'start') {
          const r = await vmOps.startMachine(vm.id)
          if (r.success) affected += 1
          else { failed += 1; if (r.error) errors.push(`${vm.name}: ${r.error}`) }
        } else if (action === 'stop') {
          const r = await vmOps.gracefulPowerOff(vm.id)
          if (r.success) affected += 1
          else { failed += 1; if (r.error) errors.push(`${vm.name}: ${r.error}`) }
        } else if (action === 'pause') {
          const r = await vmOps.suspendMachine(vm.id)
          if (r.success) affected += 1
          else { failed += 1; if (r.error) errors.push(`${vm.name}: ${r.error}`) }
        } else if (action === 'snapshot') {
          const backupService = new BackupService(this.prisma)
          await backupService.createBackup({
            vmId: vm.id,
            type: BackupType.SNAPSHOT,
            compression: BackupCompression.NONE,
            description: `Bulk snapshot (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`
          })
          affected += 1
        }
      } catch (err: any) {
        failed += 1
        errors.push(`${vm.name}: ${err?.message || String(err)}`)
      }
    }

    return {
      success: failed === 0,
      affectedCount: affected,
      failedCount: failed,
      message: errors.length > 0
        ? `${affected} succeeded, ${failed} failed (${errors[0]})`
        : `${action} completed for ${affected} desktop${affected === 1 ? '' : 's'}.`
    }
  }
}
