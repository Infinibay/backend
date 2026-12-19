import logger from '@main/logger'
import { Resolver, Query, Mutation, Arg, Ctx } from 'type-graphql'
import * as si from 'systeminformation'
import * as fs from 'fs'
import * as path from 'path'
import { SystemResources, GPU, GpuPoolTelemetry, SystemDiagnosticItemType, SelfHealResultType } from './type'
import { InfinibayContext } from '../../../utils/context'
import { Can } from '@main/permissions'
import { ApolloError } from '@utils/errors'
import { sanitizeErrorForUser } from '@utils/sanitizeError'
import { GpuPoolManager } from '@services/gpu/GpuPoolManager'
import { SelfHealService } from '@services/SelfHealService'
import { AUDIT_ACTIONS } from '@main/audit'

/**
 * Mirrors CreateMachineServiceV2.validateGpuPassthrough. Returns a non-null
 * `reason` whenever passthrough cannot work for this PCI address right now —
 * the wizard surfaces it in the disabled card's tooltip.
 */
function checkGpuPassthrough (pciBus: string): { ready: boolean, reason: string | null } {
  if (!pciBus) return { ready: false, reason: 'No PCI address detected for this GPU.' }

  const addr = pciBus.toLowerCase().includes(':')
    ? pciBus.toLowerCase()
    : `0000:${pciBus.toLowerCase()}`
  const sysDevice = `/sys/bus/pci/devices/${addr}`

  if (!fs.existsSync(sysDevice)) {
    return { ready: false, reason: `${pciBus} not found in sysfs (stale PCI address).` }
  }
  const iommuLink = path.join(sysDevice, 'iommu_group')
  if (!fs.existsSync(iommuLink)) {
    return { ready: false, reason: 'IOMMU not enabled in BIOS or kernel cmdline.' }
  }
  let groupId: string
  try {
    groupId = path.basename(fs.readlinkSync(iommuLink))
  } catch {
    return { ready: false, reason: 'IOMMU group symlink unreadable.' }
  }
  if (!fs.existsSync(`/dev/vfio/${groupId}`)) {
    return { ready: false, reason: `IOMMU group ${groupId} not exposed via /dev/vfio (vfio-pci kernel module not loaded or device unbound).` }
  }
  const driverLink = path.join(sysDevice, 'driver')
  let driver: string | null = null
  if (fs.existsSync(driverLink)) {
    try { driver = path.basename(fs.readlinkSync(driverLink)) } catch { /* ignore */ }
  }
  if (driver !== 'vfio-pci') {
    return {
      ready: false,
      reason: `Bound to "${driver ?? 'no driver'}", not vfio-pci. Unbind and bind to vfio-pci to enable passthrough.`
    }
  }
  return { ready: true, reason: null }
}

@Resolver(() => SystemResources)
export class SystemResolver {
  @Query(() => SystemResources)
  @Can('system:view')
  async getSystemResources (
    @Ctx() context: InfinibayContext
  ): Promise<SystemResources> {
    try {
      // Get CPU information & live load
      const [cpuData, loadData] = await Promise.all([
        si.cpu(),
        si.currentLoad().catch(() => null)
      ])

      // Get memory information
      const memData = await si.mem()

      // Get disk information for Infinibay storage directory
      const infinibayDir = process.env.INFINIBAY_BASE_DIR || '/opt/infinibay'
      const diskData = await si.fsSize()

      // Find the disk that contains the Infinibay directory
      let targetDisk = null
      for (const disk of diskData) {
        if (infinibayDir.startsWith(disk.mount)) {
          if (!targetDisk || disk.mount.length > targetDisk.mount.length) {
            targetDisk = disk
          }
        }
      }

      // If no disk found, use the root disk
      if (!targetDisk) {
        targetDisk = diskData.find(d => d.mount === '/') || diskData[0]
      }

      // If the probe returned no filesystems at all, surface a real error
      // instead of dereferencing undefined and masking it with fabricated
      // capacity numbers (see catch block rationale below).
      if (!targetDisk) {
        throw new ApolloError('No filesystem information available', 'SYSTEM_RESOURCES_UNAVAILABLE')
      }

      // Calculate available cores (total cores minus some reserve for system)
      const totalCores = cpuData.cores
      const availableCores = Math.max(1, totalCores - 1) // Reserve 1 core for system
      const usagePercent =
        loadData && Number.isFinite(loadData.currentLoad)
          ? Math.min(100, Math.max(0, Math.round(loadData.currentLoad * 10) / 10))
          : null

      // Calculate available memory (in GB)
      const totalMemoryGB = memData.total / (1024 * 1024 * 1024)
      const availableMemoryGB = memData.available / (1024 * 1024 * 1024)

      // Calculate disk space (in GB)
      const totalDiskGB = targetDisk.size / (1024 * 1024 * 1024)
      const usedDiskGB = targetDisk.used / (1024 * 1024 * 1024)
      const availableDiskGB = targetDisk.available / (1024 * 1024 * 1024)

      return {
        cpu: {
          total: totalCores,
          available: availableCores,
          usagePercent
        },
        memory: {
          total: Math.round(totalMemoryGB),
          available: Math.round(availableMemoryGB)
        },
        disk: {
          total: Math.round(totalDiskGB),
          used: Math.round(usedDiskGB),
          available: Math.round(availableDiskGB)
        }
      }
    } catch (error) {
      logger.error('Error getting system resources:', error)

      // Do NOT fabricate capacity on failure: hard-coded defaults (16 GB RAM,
      // 500 GB disk, …) can exceed the real host and let the create-VM wizard
      // over-commit into OOM. Surface a real error so the client renders a
      // capacity-unavailable state instead of masked, invented numbers.
      if (error instanceof ApolloError) throw error
      throw new ApolloError(
        sanitizeErrorForUser(error instanceof Error ? error.message : String(error)) ?? 'System resources unavailable',
        'SYSTEM_RESOURCES_UNAVAILABLE'
      )
    }
  }

  @Query(() => [GPU])
  @Can('system:view')
  async getGraphics (@Ctx() context: InfinibayContext): Promise<GPU[]> {
    try {
      // Fetch already exclusively assigned GPU buses (VFIO passthrough)
      const assignments = await context.prisma.machineConfiguration.findMany({
        where: { assignedGpuBus: { not: null } },
        select: { assignedGpuBus: true }
      })
      const usedBuses = new Set(
        assignments
          .map(a => a.assignedGpuBus?.toLowerCase())
          .filter((bus): bus is string => Boolean(bus))
      )

      // Collect InfiniGPU shared-GPU telemetry indexed by normalized PCI bus
      const poolManager = new GpuPoolManager(context.prisma)
      const sharedGpus = await poolManager.listSharedGpus()
      const sharedByBus = new Map(
        sharedGpus
          .filter(g => Boolean(g.pciBus))
          .map(g => [g.pciBus.toLowerCase(), g])
      )

      // Get all GPU controllers
      const controllers = (await si.graphics()).controllers

      const results: GPU[] = []
      const seenBuses = new Set<string>()

      for (const controller of controllers) {
        const pciBus = controller.pciBus || (controller.busAddress ? `0000:${controller.busAddress}` : '')
        const normalizedBus = pciBus.toLowerCase().includes(':')
          ? pciBus.toLowerCase()
          : (pciBus ? `0000:${pciBus.toLowerCase()}` : '')

        const shared = normalizedBus ? sharedByBus.get(normalizedBus) : undefined
        const hasSharedCapacity = Boolean(
          shared &&
          shared.sharedReady &&
          (shared.vramUsableMb === 0
            ? shared.activeVmCount < shared.maxSharedVms
            : shared.vramReservedMinMb + 512 <= shared.vramUsableMb)
        )
        const isExclusivelyUsed = normalizedBus ? usedBuses.has(normalizedBus) : false

        // Do NOT hide a GPU if InfiniGPU shared mode is ready and still has capacity
        if (isExclusivelyUsed && !hasSharedCapacity) {
          continue
        }

        if (normalizedBus) seenBuses.add(normalizedBus)

        const { ready, reason } = checkGpuPassthrough(pciBus)
        const vramTotalMb = shared?.vramTotalMb || controller.vram || 0

        results.push({
          pciBus,
          vendor: controller.vendor,
          model: controller.name || controller.model,
          memory: vramTotalMb / 1024, // Convert MB to GB
          passthroughReady: ready && !isExclusivelyUsed,
          passthroughBlockedReason: isExclusivelyUsed
            ? 'GPU is currently assigned to another VM for VFIO passthrough.'
            : reason,
          renderNode: shared?.renderNode ?? null,
          sharedReady: shared?.sharedReady ?? false,
          vramTotalMb: shared ? shared.vramTotalMb : (controller.vram ?? null),
          vramUsedMb: shared?.vramUsedMb ?? null,
          vramUsableMb: shared?.vramUsableMb ?? null,
          vramReservedMinMb: shared?.vramReservedMinMb ?? null,
          vramAllocatedCurrentMb: shared?.vramAllocatedCurrentMb ?? null,
          vramBurstFreeMb: shared?.vramBurstFreeMb ?? null,
          utilizationPercent: shared?.utilizationPercent ?? null,
          activeVmCount: shared?.activeVmCount ?? 0,
          maxSharedVms: shared?.maxSharedVms ?? poolManager.getMaxVmsPerGpu()
        })
      }

      // Include any /dev/dri/renderD* shared GPUs not reported by systeminformation
      for (const shared of sharedGpus) {
        const key = shared.pciBus.toLowerCase()
        if (key && seenBuses.has(key)) continue
        const { ready, reason } = checkGpuPassthrough(shared.pciBus)
        results.push({
          pciBus: shared.pciBus,
          vendor: shared.vendor,
          model: shared.model,
          memory: shared.vramTotalMb / 1024,
          passthroughReady: ready,
          passthroughBlockedReason: reason,
          renderNode: shared.renderNode,
          sharedReady: shared.sharedReady,
          vramTotalMb: shared.vramTotalMb,
          vramUsedMb: shared.vramUsedMb,
          vramUsableMb: shared.vramUsableMb,
          vramReservedMinMb: shared.vramReservedMinMb,
          vramAllocatedCurrentMb: shared.vramAllocatedCurrentMb,
          vramBurstFreeMb: shared.vramBurstFreeMb,
          utilizationPercent: shared.utilizationPercent,
          activeVmCount: shared.activeVmCount,
          maxSharedVms: shared.maxSharedVms
        })
      }

      return results
    } catch (error) {
      logger.error('Error getting graphics cards:', error)
      return []
    }
  }

  @Query(() => GpuPoolTelemetry)
  @Can('system:view')
  async gpuPoolTelemetry (@Ctx() context: InfinibayContext): Promise<GpuPoolTelemetry> {
    const poolManager = new GpuPoolManager(context.prisma)
    const telemetry = await poolManager.getGpuTelemetry()
    return {
      enabled: telemetry.enabled,
      driDir: telemetry.driDir,
      maxVmsPerGpu: telemetry.maxVmsPerGpu,
      totalGpus: telemetry.totalGpus,
      sharedReadyGpus: telemetry.sharedReadyGpus,
      totalVramMb: telemetry.totalVramMb,
      usedVramMb: telemetry.usedVramMb,
      totalUsableVramMb: telemetry.totalUsableVramMb,
      totalReservedMinVramMb: telemetry.totalReservedMinVramMb,
      totalBurstFreeVramMb: telemetry.totalBurstFreeVramMb,
      totalActiveVms: telemetry.totalActiveVms,
      totalCapacityVms: telemetry.totalCapacityVms,
      gpus: telemetry.gpus.map((g) => {
        const { ready, reason } = checkGpuPassthrough(g.pciBus)
        return {
          pciBus: g.pciBus,
          vendor: g.vendor,
          model: g.model,
          memory: g.vramTotalMb / 1024,
          passthroughReady: ready,
          passthroughBlockedReason: reason,
          renderNode: g.renderNode,
          sharedReady: g.sharedReady,
          vramTotalMb: g.vramTotalMb,
          vramUsedMb: g.vramUsedMb,
          vramUsableMb: g.vramUsableMb,
          vramReservedMinMb: g.vramReservedMinMb,
          vramAllocatedCurrentMb: g.vramAllocatedCurrentMb,
          vramBurstFreeMb: g.vramBurstFreeMb,
          utilizationPercent: g.utilizationPercent,
          activeVmCount: g.activeVmCount,
          maxSharedVms: g.maxSharedVms
        }
      })
    }
  }

  @Query(() => [SystemDiagnosticItemType])
  @Can('node:view')
  async systemDiagnostics (
    @Ctx() context: InfinibayContext
  ): Promise<SystemDiagnosticItemType[]> {
    return await SelfHealService.runDiagnostics(context.prisma)
  }

  @Mutation(() => SelfHealResultType)
  @Can('node:edit')
  async runSelfHealFix (
    @Arg('fixAction', () => String) fixAction: string,
    @Arg('targetId', () => String, { nullable: true }) targetId: string | null,
    @Ctx() context: InfinibayContext
  ): Promise<SelfHealResultType> {
    await context.audit?.record({
      action: AUDIT_ACTIONS.FIXIT_REMEDIATION_STARTED,
      resourceType: 'machine',
      resourceId: targetId ?? null,
      summary: `Started self-heal remediation "${fixAction}"`,
      metadata: { fixAction, targetId }
    }).catch(() => {})

    try {
      const result = await SelfHealService.applyFix(context.prisma, fixAction, targetId)
      await context.audit?.record({
        action: result.success ? AUDIT_ACTIONS.FIXIT_REMEDIATION_SUCCEEDED : AUDIT_ACTIONS.FIXIT_REMEDIATION_FAILED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : result.message,
        resourceType: 'machine',
        resourceId: targetId ?? null,
        summary: `Self-heal remediation "${fixAction}" ${result.success ? 'succeeded' : 'failed'}`,
        metadata: { fixAction, targetId, fixedCount: result.fixedCount }
      }).catch(() => {})
      return result
    } catch (error) {
      await context.audit?.record({
        action: AUDIT_ACTIONS.FIXIT_REMEDIATION_FAILED,
        status: 'FAILURE',
        error,
        resourceType: 'machine',
        resourceId: targetId ?? null,
        summary: `Self-heal remediation "${fixAction}" failed`,
        metadata: { fixAction, targetId }
      }).catch(() => {})
      throw error
    }
  }
}
