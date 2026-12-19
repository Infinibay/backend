import logger from '@main/logger'
import { Resolver, Query, Mutation, Arg, Ctx } from 'type-graphql'
import {
  Snapshot,
  SnapshotResult,
  SnapshotListResult,
  CreateSnapshotInput,
  RestoreSnapshotInput,
  DeleteSnapshotInput
} from '../types/SnapshotType'
import { SuccessType } from './machine/type'
import { getSnapshotServiceV2 } from '@services/SnapshotServiceV2'
import { VMOperationsService } from '@services/VMOperationsService'
import { UserInputError } from '@utils/errors'
import { sanitizeErrorForUser } from '@utils/sanitizeError'
import { getSocketService } from '@services/SocketService'
import { InfinibayContext } from '@utils/context'
import { Can } from '@main/permissions'
import { AUDIT_ACTIONS } from '@main/audit'

@Resolver()
export class SnapshotResolver {
  @Mutation(() => SnapshotResult, { description: 'Create a snapshot of a virtual machine' })
  @Can('snapshot:create', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async createSnapshot (
    @Arg('input') input: CreateSnapshotInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SnapshotResult> {
    if (!ctx?.prisma) {
      throw new UserInputError('Database context not available')
    }

    try {
      const snapshotService = getSnapshotServiceV2(ctx.prisma)

      // Check if VM exists
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: input.machineId },
        select: { id: true, name: true, status: true, userId: true, departmentId: true }
      })

      if (!machine) {
        return {
          success: false,
          message: `Virtual machine with ID ${input.machineId} not found`
        }
      }

      // Check if snapshot with same name exists
      const existingResult = await snapshotService.snapshotExists(input.machineId, input.name)
      if (existingResult) {
        return {
          success: false,
          message: `Snapshot with name '${input.name}' already exists for this VM`
        }
      }

      // Create the snapshot
      const result = await snapshotService.createSnapshot(
        input.machineId,
        input.name,
        input.description
      )

      if (!result.success) {
        // Sanitize: the service message can embed host disk paths / raw qemu-img
        // stderr; keep the full raw error server-side (logged) only.
        return {
          success: false,
          message: sanitizeErrorForUser(result.message) || 'Failed to create snapshot'
        }
      }

      const snapshot: Snapshot = {
        id: input.name,
        name: input.name,
        // qemu-img stores no description/parent/current-flag for internal
        // snapshots, so these are reported honestly rather than fabricated.
        description: undefined,
        vmId: input.machineId,
        vmName: machine.name,
        createdAt: result.snapshot?.createdAt || new Date(),
        isCurrent: false,
        parentId: undefined,
        hasMetadata: false,
        state: result.snapshot?.state || 'shutoff'
      }

      logger.info( `Snapshot '${input.name}' created successfully for VM ${input.machineId}`)

      // Emit WebSocket event
      if (ctx?.user && machine?.userId) {
        try {
          const socketService = getSocketService()
          socketService.sendToUser(machine.userId, 'vm', 'snapshot:created', {
            data: {
              machineId: input.machineId,
              snapshot
            }
          })
          logger.debug(`📡 Emitted vm:snapshot:created event for machine ${input.machineId}`)
        } catch (eventError) {
          logger.debug(`Failed to emit WebSocket event: ${eventError}`)
        }
      }

      await ctx.audit?.record({
        action: AUDIT_ACTIONS.SNAPSHOT_CREATED,
        resourceType: 'snapshot',
        resourceId: `${input.machineId}:${input.name}`,
        resourceName: input.name,
        departmentId: machine.departmentId ?? null,
        summary: `Created snapshot "${input.name}" for VM "${machine.name}"`,
        metadata: { machineId: input.machineId, machineName: machine.name }
      }).catch(() => {})

      return {
        success: true,
        message: result.message,
        snapshot
      }
    } catch (error) {
      logger.error( `Failed to create snapshot: ${error}`)
      throw new UserInputError(sanitizeErrorForUser(String(error)) || 'Failed to create snapshot')
    }
  }

  @Mutation(() => SuccessType, { description: 'Restore a virtual machine to a snapshot' })
  @Can('snapshot:restore', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async restoreSnapshot (
    @Arg('input') input: RestoreSnapshotInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SuccessType> {
    if (!ctx?.prisma) {
      throw new UserInputError('Database context not available')
    }

    try {
      const snapshotService = getSnapshotServiceV2(ctx.prisma)

      // Check if VM exists
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: input.machineId },
        select: { id: true, name: true, status: true, userId: true, departmentId: true }
      })

      if (!machine) {
        return {
          success: false,
          message: `Virtual machine with ID ${input.machineId} not found`
        }
      }

      // Check if snapshot exists
      const snapshotExists = await snapshotService.snapshotExists(input.machineId, input.snapshotName)
      if (!snapshotExists) {
        return {
          success: false,
          message: `Snapshot '${input.snapshotName}' not found for this VM`
        }
      }

      // Restore the snapshot
      const result = await snapshotService.restoreSnapshot(
        input.machineId,
        input.snapshotName
      )

      logger.info( `VM ${input.machineId} restored to snapshot '${input.snapshotName}'`)

      // Emit WebSocket event if successful
      if (result.success && ctx?.user && machine?.userId) {
        try {
          const socketService = getSocketService()
          socketService.sendToUser(machine.userId, 'vm', 'snapshot:restored', {
            data: {
              machineId: input.machineId,
              snapshotName: input.snapshotName
            }
          })
          logger.debug(`📡 Emitted vm:snapshot:restored event for machine ${input.machineId}`)
        } catch (eventError) {
          logger.debug(`Failed to emit WebSocket event: ${eventError}`)
        }
      }

      await ctx.audit?.record({
        action: AUDIT_ACTIONS.SNAPSHOT_RESTORED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : result.message,
        resourceType: 'snapshot',
        resourceId: `${input.machineId}:${input.snapshotName}`,
        resourceName: input.snapshotName,
        departmentId: machine.departmentId ?? null,
        summary: `Restored VM "${machine.name}" to snapshot "${input.snapshotName}"`,
        metadata: { machineId: input.machineId, machineName: machine.name }
      }).catch(() => {})

      return {
        success: result.success,
        // Sanitize: service failure messages can embed host disk paths / qemu-img stderr.
        message: sanitizeErrorForUser(result.message) || 'Failed to restore snapshot'
      }
    } catch (error) {
      logger.error( `Failed to restore snapshot: ${error}`)
      throw new UserInputError(sanitizeErrorForUser(String(error)) || 'Failed to restore snapshot')
    }
  }

  @Mutation(() => SuccessType, { description: 'Delete a snapshot from a virtual machine' })
  @Can('snapshot:delete', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async deleteSnapshot (
    @Arg('input') input: DeleteSnapshotInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SuccessType> {
    if (!ctx?.prisma) {
      throw new UserInputError('Database context not available')
    }

    try {
      const snapshotService = getSnapshotServiceV2(ctx.prisma)

      // Check if VM exists
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: input.machineId },
        select: { id: true, name: true, userId: true, departmentId: true }
      })

      if (!machine) {
        return {
          success: false,
          message: `Virtual machine with ID ${input.machineId} not found`
        }
      }

      // Check if snapshot exists
      const snapshotExists = await snapshotService.snapshotExists(input.machineId, input.snapshotName)
      if (!snapshotExists) {
        return {
          success: false,
          message: `Snapshot '${input.snapshotName}' not found for this VM`
        }
      }

      // Delete the snapshot
      const result = await snapshotService.deleteSnapshot(
        input.machineId,
        input.snapshotName
      )

      logger.info( `Snapshot '${input.snapshotName}' deleted from VM ${input.machineId}`)

      // Emit WebSocket event if successful
      if (result.success && ctx?.user && machine?.userId) {
        try {
          const socketService = getSocketService()
          socketService.sendToUser(machine.userId, 'vm', 'snapshot:deleted', {
            data: {
              machineId: input.machineId,
              snapshotName: input.snapshotName
            }
          })
          logger.debug(`📡 Emitted vm:snapshot:deleted event for machine ${input.machineId}`)
        } catch (eventError) {
          logger.debug(`Failed to emit WebSocket event: ${eventError}`)
        }
      }

      await ctx.audit?.record({
        action: AUDIT_ACTIONS.SNAPSHOT_DELETED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : result.message,
        resourceType: 'snapshot',
        resourceId: `${input.machineId}:${input.snapshotName}`,
        resourceName: input.snapshotName,
        departmentId: machine.departmentId ?? null,
        summary: `Deleted snapshot "${input.snapshotName}" from VM "${machine.name}"`,
        metadata: { machineId: input.machineId, machineName: machine.name }
      }).catch(() => {})

      return {
        success: result.success,
        // Sanitize: service failure messages can embed host disk paths / qemu-img stderr.
        message: sanitizeErrorForUser(result.message) || 'Failed to delete snapshot'
      }
    } catch (error) {
      logger.error( `Failed to delete snapshot: ${error}`)
      throw new UserInputError(sanitizeErrorForUser(String(error)) || 'Failed to delete snapshot')
    }
  }

  @Query(() => SnapshotListResult, { description: 'List all snapshots for a virtual machine' })
  @Can('snapshot:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async machineSnapshots (
    @Arg('machineId') machineId: string,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SnapshotListResult> {
    if (!ctx?.prisma) {
      throw new UserInputError('Database context not available')
    }

    try {
      const snapshotService = getSnapshotServiceV2(ctx.prisma)

      // Check if VM exists
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: machineId },
        select: { id: true, name: true }
      })

      if (!machine) {
        return {
          success: false,
          message: `Virtual machine with ID ${machineId} not found`,
          snapshots: []
        }
      }

      // Get snapshots from service
      const result = await snapshotService.listSnapshots(machineId)

      if (!result.success || result.snapshots.length === 0) {
        return {
          success: true,
          // Sanitize: service message can embed host disk paths / raw stderr.
          message: sanitizeErrorForUser(result.message) || 'No snapshots found for this virtual machine',
          snapshots: []
        }
      }

      // Convert to GraphQL type
      const snapshots: Snapshot[] = result.snapshots.map(snap => ({
        id: snap.name,
        name: snap.name,
        description: snap.description, // always undefined — qemu-img has no description store
        vmId: machineId,
        vmName: machine.name,
        createdAt: snap.createdAt,
        isCurrent: snap.isCurrent, // always false — qemu-img has no current-snapshot concept
        parentId: undefined, // qemu-img internal snapshots have no parent chain
        hasMetadata: false,
        state: snap.state
      }))

      // Sort by creation date (newest first)
      snapshots.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

      logger.info( `Retrieved ${snapshots.length} snapshots for VM ${machineId}`)

      return {
        success: true,
        message: `Found ${snapshots.length} snapshot(s)`,
        snapshots
      }
    } catch (error) {
      logger.error( `Failed to list snapshots: ${error}`)
      throw new UserInputError(sanitizeErrorForUser(String(error)) || 'Failed to list snapshots')
    }
  }

  @Query(() => Snapshot, { nullable: true, description: 'Get the current snapshot of a virtual machine' })
  @Can('snapshot:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async currentSnapshot (
    @Arg('machineId') machineId: string,
    @Ctx() ctx?: InfinibayContext
  ): Promise<Snapshot | null> {
    if (!ctx?.prisma) {
      throw new UserInputError('Database context not available')
    }

    try {
      const snapshotService = getSnapshotServiceV2(ctx.prisma)

      // Check if VM exists
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: machineId },
        select: { id: true, name: true }
      })

      if (!machine) {
        throw new UserInputError(`Virtual machine with ID ${machineId} not found`)
      }

      // qemu-img has no "current/active" snapshot for an offline qcow2; the best
      // we can honestly return is the most recent one (callers must not treat it
      // as the active snapshot).
      const currentSnap = await snapshotService.getMostRecentSnapshot(machineId)

      if (!currentSnap) {
        return null
      }

      const result: Snapshot = {
        id: currentSnap.name,
        name: currentSnap.name,
        description: undefined,
        vmId: machineId,
        vmName: machine.name,
        createdAt: currentSnap.createdAt,
        isCurrent: false,
        parentId: undefined,
        hasMetadata: false,
        state: currentSnap.state
      }

      logger.info( `Retrieved current snapshot '${currentSnap.name}' for VM ${machineId}`)

      return result
    } catch (error) {
      logger.error( `Failed to get current snapshot: ${error}`)
      throw new UserInputError(sanitizeErrorForUser(String(error)) || 'Failed to get current snapshot')
    }
  }

  @Mutation(() => SuccessType, { description: 'Force power off and restore snapshot (emergency recovery)' })
  @Can('snapshot:restore', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async forceRestoreSnapshot (
    @Arg('input') input: RestoreSnapshotInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SuccessType> {
    if (!ctx?.prisma) {
      throw new UserInputError('Database context not available')
    }

    try {
      const snapshotService = getSnapshotServiceV2(ctx.prisma)
      const vmOpsService = new VMOperationsService(ctx.prisma)

      // Check if VM exists
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: input.machineId },
        select: { id: true, name: true, status: true, departmentId: true }
      })

      if (!machine) {
        return {
          success: false,
          message: `Virtual machine with ID ${input.machineId} not found`
        }
      }

      // Force stop the VM if it's running
      if (machine.status === 'running') {
        logger.info( `Force stopping VM ${input.machineId} before restore`)
        const stopResult = await vmOpsService.forcePowerOff(input.machineId)

        if (!stopResult.success) {
          return {
            success: false,
            // Sanitize: stopResult.error can embed host paths / raw libvirt/qemu stderr.
            message: sanitizeErrorForUser(`Failed to stop VM before restore: ${stopResult.error}`) || 'Failed to stop VM before restore'
          }
        }

        // Wait a moment for the VM to fully stop
        await new Promise(resolve => setTimeout(resolve, 2000))
      }

      // Check if snapshot exists
      const snapshotExists = await snapshotService.snapshotExists(input.machineId, input.snapshotName)
      if (!snapshotExists) {
        return {
          success: false,
          message: `Snapshot '${input.snapshotName}' not found for this VM`
        }
      }

      // Restore the snapshot
      const result = await snapshotService.restoreSnapshot(
        input.machineId,
        input.snapshotName
      )

      logger.info( `VM ${input.machineId} force-restored to snapshot '${input.snapshotName}'`)

      await ctx.audit?.record({
        action: AUDIT_ACTIONS.SNAPSHOT_RESTORED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : result.message,
        resourceType: 'snapshot',
        resourceId: `${input.machineId}:${input.snapshotName}`,
        resourceName: input.snapshotName,
        departmentId: machine.departmentId ?? null,
        summary: `Force-restored VM "${machine.name}" to snapshot "${input.snapshotName}"`,
        metadata: { machineId: input.machineId, machineName: machine.name, force: true }
      }).catch(() => {})

      // Derive the message from the actual outcome so an 'emergency recovery'
      // that failed can never be reported to the operator as a success.
      return {
        success: result.success,
        message: result.success
          ? `Virtual machine force-restored to snapshot '${input.snapshotName}' successfully`
          : (sanitizeErrorForUser(result.message) || `Failed to force-restore VM to snapshot '${input.snapshotName}'`)
      }
    } catch (error) {
      logger.error( `Failed to force restore snapshot: ${error}`)
      throw new UserInputError(sanitizeErrorForUser(String(error)) || 'Failed to force restore snapshot')
    }
  }
}
