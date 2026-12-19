import { Arg, Ctx, ID, Mutation, Query, Resolver } from 'type-graphql'

import logger from '@main/logger'
import { Can } from '@main/permissions'
import { AUDIT_ACTIONS } from '@main/audit'
import {
  Backup as BackupGql,
  BackupDiskInfo,
  BackupListResult,
  BackupResult,
  BackupRestoreResult,
  BackupSchedule as BackupScheduleGql,
  CreateBackupInput,
  CreateScheduleInput,
  DeleteBackupInput,
  RestoreBackupInput,
  ScheduleListResult,
  UpdateScheduleInput,
  BackupType,
  BackupStatus,
  BackupCompression
} from '@graphql/types/BackupType'
import { SuccessType } from '@resolvers/machine/type'
import { getBackupService } from '@services/BackupService'
import { getBackupScheduleService } from '@services/BackupScheduleService'
import { InfinibayContext } from '@utils/context'
import { UserInputError } from '@utils/errors'

@Resolver()
export class BackupResolver {
  // -------------------------------------------------------------------------
  // Backup queries
  // -------------------------------------------------------------------------

  @Query(() => BackupListResult, { description: 'List all backups for a VM' })
  @Can('backup:view', { id: (a) => a.vmId, scopeVia: 'vm' })
  async backups (
    @Arg('vmId') vmId: string,
    @Ctx() ctx?: InfinibayContext
  ): Promise<BackupListResult> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    const service = getBackupService(ctx.prisma)
    const rows = await service.listBackups(vmId)
    return {
      success: true,
      message: `Found ${rows.length} backup(s)`,
      backups: rows.map(toBackupGql)
    }
  }

  @Query(() => BackupGql, { nullable: true, description: 'Get a single backup by its database ID' })
  @Can('backup:view', { id: (a) => a.id })
  async backup (
    @Arg('id', () => ID) id: string,
    @Ctx() ctx?: InfinibayContext
  ): Promise<BackupGql | null> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')
    const row = await ctx.prisma.backup.findUnique({ where: { id } })
    return row ? toBackupGql(row) : null
  }

  // -------------------------------------------------------------------------
  // Backup mutations
  // -------------------------------------------------------------------------

  @Mutation(() => BackupResult, { description: 'Create a backup of a VM' })
  @Can('backup:create', { id: (a) => a.input.vmId, scopeVia: 'vm' })
  async createBackup (
    @Arg('input') input: CreateBackupInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<BackupResult> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    try {
      const service = getBackupService(ctx.prisma)
      const row = await service.createBackup({
        vmId: input.vmId,
        type: input.type,
        compression: input.compression,
        description: input.description,
        parentBackupId: input.parentBackupId,
        tags: input.tags,
        destinationDir: input.destinationDir,
        diskPaths: input.diskPaths.length > 0 ? input.diskPaths : undefined,
        triggeredBy: ctx.user?.id
      })

      // Row is returned in IN_PROGRESS state; the actual backup runs in the
      // background. `success` here means "queued successfully". Poll the
      // `backups` query for status/progress updates.
      await ctx.audit?.record({
        action: AUDIT_ACTIONS.BACKUP_CREATED,
        resourceType: 'backup',
        resourceId: row.backupId,
        summary: `Created ${row.type} backup for VM ${row.vmId}`,
        metadata: { vmId: row.vmId, type: row.type, compression: input.compression }
      }).catch(() => {})

      return {
        success: true,
        backupId: row.backupId,
        vmId: row.vmId,
        type: row.type as BackupType,
        totalSize: 0,
        durationMs: undefined,
        error: undefined
      }
    } catch (err) {
      logger.error(`createBackup failed: ${err instanceof Error ? err.message : String(err)}`)
      return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
    }
  }

  @Mutation(() => BackupRestoreResult, { description: 'Restore a VM from a backup' })
  @Can('backup:restore', { id: (a) => a.input.vmId, scopeVia: 'vm' })
  async restoreBackup (
    @Arg('input') input: RestoreBackupInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<BackupRestoreResult> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    try {
      const service = getBackupService(ctx.prisma)
      const result = await service.restoreBackup({
        vmId: input.vmId,
        backupId: input.backupId,
        diskPaths: input.diskPaths.length > 0 ? input.diskPaths : undefined,
        overwriteExisting: input.overwriteExisting,
        // Default false: a normal restore never reverts the live source disk in
        // place. Only an explicit operator opt-in passes true to the library.
        allowInPlaceSnapshotRevert: input.allowInPlaceSnapshotRevert ?? false,
        triggeredBy: ctx.user?.id
      })
      await ctx.audit?.record({
        action: AUDIT_ACTIONS.BACKUP_RESTORE_STARTED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.error ?? null,
        resourceType: 'backup',
        resourceId: input.backupId,
        summary: `Restore backup ${input.backupId} for VM ${input.vmId}`,
        metadata: { vmId: input.vmId, overwriteExisting: input.overwriteExisting }
      }).catch(() => {})

      return {
        success: result.success,
        backupId: result.backupId,
        vmId: result.vmId,
        restoredDiskPaths: result.restoredDiskPaths,
        durationMs: result.durationMs,
        error: result.error
      }
    } catch (err) {
      logger.error(`restoreBackup failed: ${err instanceof Error ? err.message : String(err)}`)
      return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
    }
  }

  @Mutation(() => SuccessType, { description: 'Delete a backup' })
  @Can('backup:delete', { id: (a) => a.input.backupId })
  async deleteBackup (
    @Arg('input') input: DeleteBackupInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SuccessType> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    try {
      const service = getBackupService(ctx.prisma)
      // input.backupId is the database ID (friendlier for FE than disk UUID)
      await service.deleteBackup(input.backupId, ctx.user?.id)
      await ctx.audit?.record({
        action: AUDIT_ACTIONS.BACKUP_DELETED,
        resourceType: 'backup',
        resourceId: input.backupId,
        summary: `Deleted backup ${input.backupId}`
      }).catch(() => {})
      return { success: true, message: 'Backup deleted' }
    } catch (err) {
      logger.error(`deleteBackup failed: ${err instanceof Error ? err.message : String(err)}`)
      return { success: false, message: err instanceof Error ? err.message : 'Unknown error' }
    }
  }

  // -------------------------------------------------------------------------
  // Schedule queries
  // -------------------------------------------------------------------------

  @Query(() => ScheduleListResult, { description: 'List backup schedules for a VM (or all if vmId omitted)' })
  @Can('backup:view')
  async backupSchedules (
    @Arg('vmId', () => String, { nullable: true }) vmId: string | undefined,
    @Ctx() ctx?: InfinibayContext
  ): Promise<ScheduleListResult> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    const backupService = getBackupService(ctx.prisma)
    const scheduleService = getBackupScheduleService(ctx.prisma, backupService)
    // Row scoping (authz): narrow schedules to the machines the caller may view.
    // scopedWhere mapped through the `vm` relation returns {} for ANY-scope (no-op,
    // admins keep seeing everything), an owner/department OR for OWN/DEPARTMENT, or
    // a deny sentinel when the grant is absent (fail closed). An explicit vmId no
    // longer bypasses ownership — both filters are ANDed.
    const machineWhere = await ctx.scopedWhere!('backup:view')
    const rows = await scheduleService.listSchedules(vmId, machineWhere)
    return {
      success: true,
      message: `Found ${rows.length} schedule(s)`,
      schedules: rows.map(toScheduleGql)
    }
  }

  // -------------------------------------------------------------------------
  // Schedule mutations
  // -------------------------------------------------------------------------

  @Mutation(() => BackupScheduleGql, { description: 'Create a backup schedule' })
  @Can('backup:schedule', { id: (a) => a.input.vmId, scopeVia: 'vm' })
  async createBackupSchedule (
    @Arg('input') input: CreateScheduleInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<BackupScheduleGql> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    try {
      const backupService = getBackupService(ctx.prisma)
      const scheduleService = getBackupScheduleService(ctx.prisma, backupService)
      const schedule = await scheduleService.createSchedule({
        vmId: input.vmId,
        type: input.type,
        cronExpression: input.cronExpression,
        retentionCount: input.retentionCount ?? undefined,
        destinationDir: input.destinationDir ?? undefined,
        compression: input.compression ?? undefined,
        enabled: input.enabled ?? undefined,
        label: input.label ?? undefined
      }, ctx.user?.id)
      await ctx.audit?.record({
        action: AUDIT_ACTIONS.BACKUP_SCHEDULE_CREATED,
        resourceType: 'backup',
        resourceId: schedule.id,
        resourceName: schedule.label ?? null,
        summary: `Created backup schedule for VM ${input.vmId} (${input.cronExpression})`,
        metadata: { vmId: input.vmId, type: input.type, cronExpression: input.cronExpression }
      }).catch(() => {})
      return toScheduleGql(schedule)
    } catch (err) {
      logger.error(`createBackupSchedule failed: ${err instanceof Error ? err.message : String(err)}`)
      throw new UserInputError(err instanceof Error ? err.message : 'Unknown error')
    }
  }

  @Mutation(() => BackupScheduleGql, { description: 'Update a backup schedule' })
  @Can('backup:schedule', { id: (a) => a.id, scopeVia: 'backupSchedule' })
  async updateBackupSchedule (
    @Arg('id', () => ID) id: string,
    @Arg('input') input: UpdateScheduleInput,
    @Ctx() ctx?: InfinibayContext
  ): Promise<BackupScheduleGql> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    try {
      const backupService = getBackupService(ctx.prisma)
      const scheduleService = getBackupScheduleService(ctx.prisma, backupService)
      const schedule = await scheduleService.updateSchedule(id, {
        type: input.type ?? undefined,
        cronExpression: input.cronExpression ?? undefined,
        retentionCount: input.retentionCount ?? undefined,
        destinationDir: input.destinationDir ?? undefined,
        compression: input.compression ?? undefined,
        enabled: input.enabled ?? undefined,
        label: input.label ?? undefined
      }, ctx.user?.id)
      await ctx.audit?.record({
        action: AUDIT_ACTIONS.BACKUP_SCHEDULE_UPDATED,
        resourceType: 'backup',
        resourceId: id,
        resourceName: schedule.label ?? null,
        summary: `Updated backup schedule ${id}`,
        metadata: { vmId: schedule.vmId, cronExpression: schedule.cronExpression, enabled: schedule.enabled }
      }).catch(() => {})
      return toScheduleGql(schedule)
    } catch (err) {
      logger.error(`updateBackupSchedule failed: ${err instanceof Error ? err.message : String(err)}`)
      throw new UserInputError(err instanceof Error ? err.message : 'Unknown error')
    }
  }

  @Mutation(() => SuccessType, { description: 'Delete a backup schedule' })
  @Can('backup:schedule', { id: (a) => a.id, scopeVia: 'backupSchedule' })
  async deleteBackupSchedule (
    @Arg('id', () => ID) id: string,
    @Ctx() ctx?: InfinibayContext
  ): Promise<SuccessType> {
    if (!ctx?.prisma) throw new UserInputError('Database context not available')

    try {
      const backupService = getBackupService(ctx.prisma)
      const scheduleService = getBackupScheduleService(ctx.prisma, backupService)
      await scheduleService.deleteSchedule(id, ctx.user?.id)
      await ctx.audit?.record({
        action: AUDIT_ACTIONS.BACKUP_SCHEDULE_DELETED,
        resourceType: 'backup',
        resourceId: id,
        summary: `Deleted backup schedule ${id}`
      }).catch(() => {})
      return { success: true, message: 'Schedule deleted' }
    } catch (err) {
      logger.error(`deleteBackupSchedule failed: ${err instanceof Error ? err.message : String(err)}`)
      return { success: false, message: err instanceof Error ? err.message : 'Unknown error' }
    }
  }
}

// ---------------------------------------------------------------------------
// Row → GraphQL mapping
// ---------------------------------------------------------------------------

type PrismaBackupRow = Awaited<ReturnType<ReturnType<typeof getBackupService>['listBackups']>>[number]
type PrismaScheduleRow = Awaited<ReturnType<ReturnType<typeof getBackupScheduleService>['listSchedules']>>[number]

function toBackupGql (row: PrismaBackupRow): BackupGql {
  return {
    id: row.id,
    backupId: row.backupId,
    vmId: row.vmId,
    type: row.type as BackupType,
    status: row.status as BackupStatus,
    disks: parseDiskInfos(row.diskPaths),
    totalSize: Number(row.totalSize),
    totalOriginalSize: Number(row.totalOriginalSize),
    compression: row.compression as BackupCompression,
    description: row.description ?? undefined,
    tags: Array.isArray(row.tags) ? row.tags.filter((t: unknown): t is string => typeof t === 'string') : undefined,
    parentBackupId: row.parentBackupId ?? undefined,
    errorMessage: row.errorMessage ?? undefined,
    progressPercent: row.progressPercent ?? undefined,
    durationMs: row.durationMs ?? undefined,
    createdAt: row.createdAt,
    completedAt: row.completedAt ?? undefined
  }
}

function parseDiskInfos (raw: unknown): BackupDiskInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const disks: BackupDiskInfo[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (typeof obj.sourcePath !== 'string') continue
    if (typeof obj.backupPath !== 'string') continue
    if (typeof obj.originalSize !== 'number') continue
    if (typeof obj.backupSize !== 'number') continue
    if (typeof obj.format !== 'string') continue
    const disk: BackupDiskInfo = {
      sourcePath: obj.sourcePath,
      backupPath: obj.backupPath,
      originalSize: obj.originalSize,
      backupSize: obj.backupSize,
      format: obj.format,
      backingFile: typeof obj.backingFile === 'string' ? obj.backingFile : undefined
    }
    disks.push(disk)
  }
  return disks.length > 0 ? disks : undefined
}

function toScheduleGql (row: PrismaScheduleRow): BackupScheduleGql {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    vmId: row.vmId,
    type: row.type as BackupType,
    cronExpression: row.cronExpression,
    retentionCount: row.retentionCount,
    destinationDir: row.destinationDir ?? '',
    compression: row.compression as BackupCompression,
    enabled: row.enabled,
    label: row.label ?? undefined,
    lastRunAt: row.lastRunAt ?? undefined,
    nextRunAt: row.nextRunAt ?? undefined,
    lastBackupId: row.lastBackupId ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}
