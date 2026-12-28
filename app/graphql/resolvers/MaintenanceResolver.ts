import { Resolver, Query, Mutation, Arg, Ctx, ID, Int } from 'type-graphql'
import { MaintenanceTaskType, MaintenanceStatus, MaintenanceTrigger, Prisma } from '@prisma/client'
import { InfinibayContext, requireUser } from '@utils/context'
import { MaintenanceService } from '@services/MaintenanceService'
import { CronParser } from '@utils/cronParser'
import { Can } from '@main/permissions'
import {
  MaintenanceTask,
  MaintenanceHistory,
  CreateMaintenanceTaskInput,
  UpdateMaintenanceTaskInput,
  ExecuteMaintenanceInput,
  MaintenanceTaskResponse,
  MaintenanceExecutionResponse,
  MaintenanceStats
} from '@graphql/types/MaintenanceTypes'

@Resolver()
export class MaintenanceResolver {
  /**
   * Get all maintenance tasks for a specific VM
   */
  @Query(() => [MaintenanceTask])
  @Can('maintenanceTask:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async maintenanceTasks (
    @Arg('machineId', () => ID) machineId: string,
    @Arg('status', () => String, { nullable: true }) status: 'enabled' | 'disabled' | undefined,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTask[]> {
    // Create MaintenanceService instance for this request
    const maintenanceService = new MaintenanceService(ctx.prisma)
    const tasks = await maintenanceService.getTasksForVM(machineId, status)

    // Transform database results to match GraphQL types
    return tasks.map(task => ({
      id: task.id,
      machineId: task.machineId,
      taskType: task.taskType,
      name: task.name,
      description: task.description,
      isEnabled: task.isEnabled,
      isRecurring: task.isRecurring,
      cronSchedule: task.cronSchedule,
      runAt: task.runAt,
      nextRunAt: task.nextRunAt,
      lastRunAt: task.lastRunAt,
      executionStatus: task.executionStatus,
      parameters: task.parameters as Record<string, unknown> | null,
      createdByUserId: task.createdByUserId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    }))
  }

  /**
   * Get maintenance task by ID
   */
  @Query(() => MaintenanceTask, { nullable: true })
  @Can('maintenanceTask:view', { id: (a) => a.id })
  async maintenanceTask (
    @Arg('id', () => ID) id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTask | null> {
    const task = await ctx.prisma.maintenanceTask.findUnique({
      where: { id }
    })

    if (!task) return null

    // Transform database result to match GraphQL types
    return {
      id: task.id,
      machineId: task.machineId,
      taskType: task.taskType,
      name: task.name,
      description: task.description,
      isEnabled: task.isEnabled,
      isRecurring: task.isRecurring,
      cronSchedule: task.cronSchedule,
      runAt: task.runAt,
      nextRunAt: task.nextRunAt,
      lastRunAt: task.lastRunAt,
      executionStatus: task.executionStatus,
      parameters: task.parameters as Record<string, unknown> | null,
      createdByUserId: task.createdByUserId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    }
  }

  /**
   * Get maintenance execution history for a VM
   */
  @Query(() => [MaintenanceHistory])
  @Can('maintenanceTask:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async maintenanceHistory (
    @Arg('machineId', () => ID) machineId: string,
    @Arg('limit', () => Int, { nullable: true, defaultValue: 50 }) limit: number,
    @Arg('taskType', () => MaintenanceTaskType, { nullable: true }) taskType: MaintenanceTaskType | undefined,
    @Arg('status', () => MaintenanceStatus, { nullable: true }) status: MaintenanceStatus | undefined,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceHistory[]> {
    const where: { machineId: string; taskType?: MaintenanceTaskType; status?: MaintenanceStatus } = { machineId }

    if (taskType) where.taskType = taskType
    if (status) where.status = status

    const history = await ctx.prisma.maintenanceHistory.findMany({
      where,
      orderBy: { executedAt: 'desc' },
      // Clamp the client-supplied page size to a sane bound; an unclamped `take`
      // lets an authorized caller request a huge/fractional page and exhaust heap.
      take: Math.min(Math.max(1, Math.floor(limit)), 200)
    })

    // Transform database results to match GraphQL types
    return history.map(h => ({
      id: h.id,
      taskId: h.taskId,
      machineId: h.machineId,
      taskType: h.taskType,
      status: h.status,
      triggeredBy: h.triggeredBy,
      executedByUserId: h.executedByUserId,
      executedAt: h.executedAt,
      duration: h.duration,
      result: h.result as Record<string, unknown> | null,
      error: h.error,
      parameters: null // Not stored in history table
    }))
  }

  /**
   * Get maintenance statistics for a VM
   */
  @Query(() => MaintenanceStats)
  @Can('maintenanceTask:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async maintenanceStats (
    @Arg('machineId', () => ID) machineId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceStats> {
    const [
      totalTasks,
      enabledTasks,
      recurringTasks,
      totalExecutions,
      successfulExecutions,
      failedExecutions,
      lastExecution,
      dueTasks
    ] = await Promise.all([
      // Total tasks count
      ctx.prisma.maintenanceTask.count({
        where: { machineId }
      }),
      // Enabled tasks count
      ctx.prisma.maintenanceTask.count({
        where: { machineId, isEnabled: true }
      }),
      // Recurring tasks count
      ctx.prisma.maintenanceTask.count({
        where: { machineId, isRecurring: true }
      }),
      // Total executions count
      ctx.prisma.maintenanceHistory.count({
        where: { machineId }
      }),
      // Successful executions count
      ctx.prisma.maintenanceHistory.count({
        where: { machineId, status: MaintenanceStatus.SUCCESS }
      }),
      // Failed executions count
      ctx.prisma.maintenanceHistory.count({
        where: { machineId, status: MaintenanceStatus.FAILED }
      }),
      // Last execution
      ctx.prisma.maintenanceHistory.findFirst({
        where: { machineId },
        orderBy: { executedAt: 'desc' }
      }),
      // Due tasks count
      ctx.prisma.maintenanceTask.count({
        where: {
          machineId,
          isEnabled: true,
          nextRunAt: {
            lte: new Date()
          }
        }
      })
    ])

    return {
      machineId,
      totalTasks,
      enabledTasks,
      recurringTasks,
      lastExecutionDate: lastExecution?.executedAt,
      totalExecutions,
      successfulExecutions,
      failedExecutions,
      pendingTasks: dueTasks
    }
  }

  /**
   * Create a new maintenance task
   */
  @Mutation(() => MaintenanceTaskResponse)
  @Can('maintenanceTask:create', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async createMaintenanceTask (
    @Arg('input') input: CreateMaintenanceTaskInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTaskResponse> {
    try {
      const user = requireUser(ctx)
      // Create MaintenanceService instance for this request
      const maintenanceService = new MaintenanceService(ctx.prisma)

      const task = await maintenanceService.scheduleTask({
        vmId: input.machineId,
        taskType: input.taskType,
        name: input.name,
        description: input.description,
        isRecurring: input.isRecurring,
        cronSchedule: input.cronSchedule,
        runAt: input.runAt,
        parameters: input.parameters || undefined,
        userId: user.id
      })

      return {
        success: true,
        message: 'Maintenance task created successfully',
        task: {
          id: task.id,
          machineId: task.machineId,
          taskType: task.taskType,
          name: task.name,
          description: task.description,
          isEnabled: task.isEnabled,
          isRecurring: task.isRecurring,
          cronSchedule: task.cronSchedule,
          runAt: task.runAt,
          nextRunAt: task.nextRunAt,
          lastRunAt: task.lastRunAt,
          executionStatus: task.executionStatus,
          parameters: task.parameters as Record<string, unknown> | null,
          createdByUserId: task.createdByUserId,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt
        }
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to create maintenance task'
      }
    }
  }

  /**
   * Update an existing maintenance task
   */
  @Mutation(() => MaintenanceTaskResponse)
  @Can('maintenanceTask:edit', { id: (a) => a.input.id })
  async updateMaintenanceTask (
    @Arg('input') input: UpdateMaintenanceTaskInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTaskResponse> {
    try {
      // Validate against the PERSISTED task so an update can't slip unvalidated
      // parameters or an unparseable cron past the create-path checks and reach
      // the PowerShell execution sink (validateTaskParameters was previously only
      // run on the create path).
      const existing = await ctx.prisma.maintenanceTask.findUnique({
        where: { id: input.id }
      })
      if (!existing) {
        return {
          success: false,
          error: 'Maintenance task not found'
        }
      }

      const updateData: Prisma.MaintenanceTaskUpdateInput = {}
      if (input.name !== undefined) updateData.name = input.name
      if (input.description !== undefined) updateData.description = input.description
      if (input.isEnabled !== undefined) updateData.isEnabled = input.isEnabled
      if (input.isRecurring !== undefined) updateData.isRecurring = input.isRecurring
      if (input.cronSchedule !== undefined) {
        if (input.cronSchedule && !CronParser.isValidCronExpression(input.cronSchedule)) {
          throw new Error('Invalid cron expression')
        }
        updateData.cronSchedule = input.cronSchedule
      }
      if (input.runAt !== undefined) updateData.runAt = input.runAt
      // Recalculate nextRunAt whenever schedule fields change so ProcessMaintenanceQueue picks up the new schedule
      if (input.cronSchedule !== undefined || input.isRecurring !== undefined || input.runAt !== undefined) {
        const nextIsRecurring = input.isRecurring ?? existing.isRecurring
        const nextCron = input.cronSchedule !== undefined ? input.cronSchedule : existing.cronSchedule
        const nextRunAt = input.runAt !== undefined ? input.runAt : existing.runAt
        if (nextIsRecurring && nextCron) {
          updateData.nextRunAt = CronParser.getNextRunTime(nextCron)
        } else if (!nextIsRecurring && nextRunAt) {
          updateData.nextRunAt = nextRunAt
        } else {
          updateData.nextRunAt = null
        }
      }
      if (input.parameters !== undefined) {
        const maintenanceService = new MaintenanceService(ctx.prisma)
        maintenanceService.validateTaskParameters(existing.taskType, input.parameters as Prisma.JsonValue)
        updateData.parameters = input.parameters || Prisma.JsonNull
      }

      const task = await ctx.prisma.maintenanceTask.update({
        where: { id: input.id },
        data: updateData
      })

      return {
        success: true,
        message: 'Maintenance task updated successfully',
        task: {
          id: task.id,
          machineId: task.machineId,
          taskType: task.taskType,
          name: task.name,
          description: task.description,
          isEnabled: task.isEnabled,
          isRecurring: task.isRecurring,
          cronSchedule: task.cronSchedule,
          runAt: task.runAt,
          nextRunAt: task.nextRunAt,
          lastRunAt: task.lastRunAt,
          executionStatus: task.executionStatus,
          parameters: task.parameters as Record<string, unknown> | null,
          createdByUserId: task.createdByUserId,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt
        }
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to update maintenance task'
      }
    }
  }

  /**
   * Delete a maintenance task
   */
  @Mutation(() => MaintenanceTaskResponse)
  @Can('maintenanceTask:delete', { id: (a) => a.id })
  async deleteMaintenanceTask (
    @Arg('id', () => ID) id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTaskResponse> {
    try {
      await ctx.prisma.maintenanceTask.delete({
        where: { id }
      })

      return {
        success: true,
        message: 'Maintenance task deleted successfully'
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to delete maintenance task'
      }
    }
  }

  /**
   * Execute a maintenance task immediately
   */
  @Mutation(() => MaintenanceExecutionResponse)
  @Can('maintenanceTask:execute', { id: (a) => a.taskId })
  async executeMaintenanceTask (
    @Arg('taskId', () => ID) taskId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceExecutionResponse> {
    try {
      const user = requireUser(ctx)
      // Create MaintenanceService instance for this request
      const maintenanceService = new MaintenanceService(ctx.prisma)

      const result = await maintenanceService.executeTask(
        taskId,
        MaintenanceTrigger.MANUAL,
        user.id
      )

      return {
        success: result.success,
        message: result.success ? 'Maintenance task executed successfully' : (result.error || 'Maintenance task failed'),
        error: result.success ? undefined : (result.error || 'Maintenance task failed'),
        execution: undefined
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to execute maintenance task'
      }
    }
  }

  /**
   * Execute immediate maintenance without creating a task
   */
  @Mutation(() => MaintenanceExecutionResponse)
  @Can('maintenanceTask:execute', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async executeImmediateMaintenance (
    @Arg('input') input: ExecuteMaintenanceInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceExecutionResponse> {
    const user = requireUser(ctx)
    try {
      // Create MaintenanceService instance for this request
      const maintenanceService = new MaintenanceService(ctx.prisma)

      const parameters = input.parameters || {}

      const result = await maintenanceService.executeImmediate(
        input.machineId,
        input.taskType,
        parameters,
        user.id
      )

      return {
        success: result.success,
        message: result.success ? 'Immediate maintenance executed successfully' : (result.error || 'Immediate maintenance failed'),
        error: result.success ? undefined : (result.error || 'Immediate maintenance failed'),
        execution: undefined
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to execute immediate maintenance'
      }
    }
  }

  /**
   * Enable or disable a maintenance task
   */
  @Mutation(() => MaintenanceTaskResponse)
  @Can('maintenanceTask:edit', { id: (a) => a.id })
  async toggleMaintenanceTask (
    @Arg('id', () => ID) id: string,
    @Arg('enabled', () => Boolean) enabled: boolean,
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTaskResponse> {
    try {
      const task = await ctx.prisma.maintenanceTask.update({
        where: { id },
        data: { isEnabled: enabled }
      })

      return {
        success: true,
        message: `Maintenance task ${enabled ? 'enabled' : 'disabled'} successfully`,
        task: {
          id: task.id,
          machineId: task.machineId,
          taskType: task.taskType,
          name: task.name,
          description: task.description,
          isEnabled: task.isEnabled,
          isRecurring: task.isRecurring,
          cronSchedule: task.cronSchedule,
          runAt: task.runAt,
          nextRunAt: task.nextRunAt,
          lastRunAt: task.lastRunAt,
          executionStatus: task.executionStatus,
          parameters: task.parameters as Record<string, unknown> | null,
          createdByUserId: task.createdByUserId,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt
        }
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to toggle maintenance task'
      }
    }
  }

  /**
   * Get all due maintenance tasks across all VMs (for cron processing)
   */
  @Query(() => [MaintenanceTask])
  // Fleet-wide list (every VM in every department): getDueTasks does not narrow by
  // owner/department, so gate it to ANY-scope holders. An OWN/DEPARTMENT grant is
  // insufficient here, preventing cross-tenant disclosure of tasks/scripts. The
  // per-minute cron calls MaintenanceService.getDueTasks() directly, not this query.
  @Can('maintenanceTask:view', { minScope: 'ANY' })
  async dueMaintenanceTasks (
    @Ctx() ctx: InfinibayContext
  ): Promise<MaintenanceTask[]> {
    // Create MaintenanceService instance for this request
    const maintenanceService = new MaintenanceService(ctx.prisma)
    const tasks = await maintenanceService.getDueTasks()

    // Transform database results to match GraphQL types
    return tasks.map(task => ({
      id: task.id,
      machineId: task.machineId,
      taskType: task.taskType,
      name: task.name,
      description: task.description,
      isEnabled: task.isEnabled,
      isRecurring: task.isRecurring,
      cronSchedule: task.cronSchedule,
      runAt: task.runAt,
      nextRunAt: task.nextRunAt,
      lastRunAt: task.lastRunAt,
      executionStatus: task.executionStatus,
      parameters: task.parameters as Record<string, unknown> | null,
      createdByUserId: task.createdByUserId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    }))
  }
}
