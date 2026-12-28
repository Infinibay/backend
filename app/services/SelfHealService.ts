import { PrismaClient } from '@prisma/client'
import logger from '@main/logger'
import { nodeHealth } from './node/NodeCapacity'
import { emitNodesChanged } from './NodesEventManager'
import { DepartmentSharedStorageService } from './DepartmentSharedStorageService'

export type DiagnosticSeverity = 'high' | 'medium' | 'low'

export interface SystemDiagnosticItem {
  id: string
  category: string
  severity: DiagnosticSeverity
  title: string
  description: string
  fixAction: string
  fixLabel: string
  targetId?: string | null
  autoFixable: boolean
  href?: string | null
}

export interface SelfHealResult {
  success: boolean
  message: string
  fixedCount: number
}

const SEVERITY_ORDER: Record<DiagnosticSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2
}

export class SelfHealService {
  private static async findRemovableStaleNodes (prisma: PrismaClient, now = new Date()) {
    const nodes = await prisma.node.findMany({
      select: {
        id: true,
        name: true,
        role: true,
        status: true,
        updatedAt: true,
        lastHeartbeat: true,
        _count: {
          select: {
            machines: true
          }
        }
      }
    })

    if (nodes.length <= 1) {
      return []
    }

    const removable = nodes.filter((n) => {
      if (n.role === 'master') return false
      if (n._count.machines > 0) return false
      if (n.status === 'online') return false
      const health = nodeHealth(n.lastHeartbeat ?? n.updatedAt, now)
      return health === 'stale'
    })

    // Always preserve at least one node in the cluster
    if (nodes.length - removable.length < 1) {
      return removable.slice(0, Math.max(0, nodes.length - 1))
    }

    return removable
  }

  static async runDiagnostics (prisma: PrismaClient): Promise<SystemDiagnosticItem[]> {
    const now = new Date()
    const items: SystemDiagnosticItem[] = []

    // 1. Stale / dead infrastructure nodes with 0 assigned machines
    try {
      const staleNodes = await this.findRemovableStaleNodes(prisma, now)
      if (staleNodes.length > 0) {
        const count = staleNodes.length
        items.push({
          id: 'stale-nodes',
          category: 'infrastructure',
          severity: 'medium',
          title: `${count} stale infrastructure node${count === 1 ? '' : 's'} detected`,
          description: `Inactive node${count === 1 ? '' : 's'} with no assigned desktops (${staleNodes.map(n => n.name).slice(0, 3).join(', ')}${count > 3 ? ', …' : ''}) can be safely removed.`,
          fixAction: 'CLEANUP_STALE_NODES',
          fixLabel: 'Clean up stale nodes',
          targetId: null,
          autoFixable: true,
          href: null
        })
      }
    } catch (err) {
      logger.error('SelfHealService: failed checking stale nodes', err)
    }

    // 2. Shared drives ready to mount on running desktops
    try {
      const sharedDepts = await prisma.department.findMany({
        where: {
          sharedStorageEnabled: true,
          machines: {
            some: {
              status: 'running'
            }
          }
        },
        select: {
          id: true,
          name: true,
          _count: {
            select: {
              machines: {
                where: { status: 'running' }
              }
            }
          }
        }
      })

      for (const dept of sharedDepts) {
        const runningCount = dept._count.machines
        if (runningCount <= 0) continue
        items.push({
          id: `shared-storage-${dept.id}`,
          category: 'storage',
          severity: 'low',
          title: `Shared drive ready to mount in ${dept.name}`,
          description: `${runningCount} running desktop${runningCount === 1 ? '' : 's'} can mount or sync the department shared folder now.`,
          fixAction: 'MOUNT_SHARED_STORAGE',
          fixLabel: 'Mount & Sync now',
          targetId: dept.id,
          autoFixable: true,
          href: null
        })
      }
    } catch (err) {
      logger.error('SelfHealService: failed checking department shared storage', err)
    }

    // 3. Pending optimization recommendations
    try {
      const pendingRecs = await prisma.vMRecommendation.count({
        where: {
          dismissedAt: null,
          OR: [
            { snoozedUntil: null },
            { snoozedUntil: { lt: now } }
          ]
        }
      })

      if (pendingRecs > 0) {
        items.push({
          id: 'pending-recommendations',
          category: 'optimization',
          severity: 'medium',
          title: `${pendingRecs} optimization recommendation${pendingRecs === 1 ? '' : 's'} available`,
          description: 'Review right-sizing, idle desktop, or unused application recommendations to optimize host utilization.',
          fixAction: 'OPEN_NOTIFICATIONS',
          fixLabel: 'Review & fix',
          targetId: null,
          autoFixable: false,
          href: '/notification'
        })
      }
    } catch (err) {
      logger.error('SelfHealService: failed checking VM recommendations', err)
    }

    // 4. Desktops stuck in error state
    try {
      const erroredVms = await prisma.machine.findMany({
        where: { status: 'error' },
        select: { id: true, name: true },
        orderBy: { name: 'asc' }
      })

      for (const vm of erroredVms) {
        items.push({
          id: `error-vm-${vm.id}`,
          category: 'desktops',
          severity: 'high',
          title: `Desktop "${vm.name}" is in an error state`,
          description: 'Reset its recorded power state to off so it can be started cleanly.',
          fixAction: 'RESET_ERROR_VM',
          fixLabel: 'Reset VM to Off',
          targetId: vm.id,
          autoFixable: true,
          href: null
        })
      }
    } catch (err) {
      logger.error('SelfHealService: failed checking errored VMs', err)
    }

    items.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    return items
  }

  static async applyFix (
    prisma: PrismaClient,
    fixAction: string,
    targetId?: string | null
  ): Promise<SelfHealResult> {
    try {
      switch (fixAction) {
        case 'CLEANUP_STALE_NODES': {
          const removable = await this.findRemovableStaleNodes(prisma, new Date())
          if (removable.length === 0) {
            return {
              success: true,
              message: 'No stale infrastructure nodes eligible for cleanup.',
              fixedCount: 0
            }
          }

          const ids = removable.map(n => n.id)
          await prisma.$transaction([
            prisma.disk.deleteMany({ where: { nodeId: { in: ids } } }),
            prisma.node.deleteMany({ where: { id: { in: ids } } })
          ])

          for (const id of ids) {
            emitNodesChanged('delete', { id })
          }

          return {
            success: true,
            message: `Cleaned up ${ids.length} stale infrastructure node${ids.length === 1 ? '' : 's'}.`,
            fixedCount: ids.length
          }
        }

        case 'MOUNT_SHARED_STORAGE': {
          if (!targetId) {
            return {
              success: false,
              message: 'Missing department ID for shared storage mount.',
              fixedCount: 0
            }
          }

          const service = new DepartmentSharedStorageService(prisma)
          const res = await service.mountOnRunningVMs(targetId)

          if (res.mountedCount === 0 && res.errors.length > 0) {
            return {
              success: false,
              message: res.errors[0] || 'Failed to mount shared storage on running desktops.',
              fixedCount: 0
            }
          }

          const suffix = res.errors.length > 0 ? ` (${res.errors.length} failed)` : ''
          return {
            success: true,
            message: `Mounted and synced shared drive on ${res.mountedCount} running desktop${res.mountedCount === 1 ? '' : 's'}${suffix}.`,
            fixedCount: res.mountedCount
          }
        }

        case 'RESET_ERROR_VM': {
          if (!targetId) {
            return {
              success: false,
              message: 'Missing desktop ID to reset.',
              fixedCount: 0
            }
          }

          const vm = await prisma.machine.findUnique({
            where: { id: targetId },
            select: { id: true, name: true, status: true }
          })

          if (!vm) {
            return {
              success: false,
              message: 'Desktop not found.',
              fixedCount: 0
            }
          }

          if (vm.status !== 'error') {
            return {
              success: true,
              message: `Desktop "${vm.name}" is already in "${vm.status}" state.`,
              fixedCount: 0
            }
          }

          // Clean up any lingering hypervisor process / TAP before resetting DB state
          try {
            const { VMOperationsService } = await import('./VMOperationsService')
            await new VMOperationsService(prisma).forcePowerOff(targetId)
          } catch (cleanupErr) {
            logger.warn(`SelfHealService: forcePowerOff cleanup warning for ${targetId}:`, cleanupErr)
          }

          await prisma.machine.update({
            where: { id: targetId },
            data: { status: 'off' }
          })

          return {
            success: true,
            message: `Cleaned up runtime state and reset desktop "${vm.name}" to off.`,
            fixedCount: 1
          }
        }

        default:
          return {
            success: false,
            message: `Unsupported self-heal action: ${fixAction}`,
            fixedCount: 0
          }
      }
    } catch (err: any) {
      logger.error(`SelfHealService.applyFix(${fixAction}) failed:`, err)
      return {
        success: false,
        message: err?.message || 'Self-heal action failed.',
        fixedCount: 0
      }
    }
  }
}
