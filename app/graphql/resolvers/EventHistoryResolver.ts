import { Resolver, Query, Arg, Ctx, ObjectType, Field, Int } from 'type-graphql'
import { InfinibayContext } from '@utils/context'
import { Can } from '@main/permissions'

export type ActivitySeverity = 'info' | 'success' | 'warning' | 'error'

@ObjectType()
export class ActivityEvent {
  @Field()
  id!: string

  @Field()
  resource!: string

  @Field()
  action!: string

  @Field()
  severity!: ActivitySeverity

  @Field()
  title!: string

  @Field()
  summary!: string

  @Field()
  timestamp!: string

  @Field()
  source!: string
}

function normalizeSeverity (raw?: string | null): ActivitySeverity {
  const s = (raw || '').toLowerCase()
  if (s === 'error' || s === 'critical' || s === 'fatal' || s === 'failed' || s === 'timeout') {
    return 'error'
  }
  if (s === 'warn' || s === 'warning' || s === 'cancelled' || s === 'rolled_back') {
    return 'warning'
  }
  if (s === 'success' || s === 'completed' || s === 'ok') {
    return 'success'
  }
  return 'info'
}

function formatActorName (user?: { firstName?: string | null, lastName?: string | null, email?: string | null } | null): string | null {
  if (!user) return null
  const full = `${user.firstName || ''} ${user.lastName || ''}`.trim()
  return full || user.email || null
}

function truncate (text: string, maxLen = 220): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

@Resolver()
export class EventHistoryResolver {
  /**
   * Unified persisted activity feed synthesized from existing audit, execution,
   * backup, install, and system event tables so `/events` retains history across
   * page reloads.
   */
  @Query(() => [ActivityEvent], { deprecationReason: 'Use auditEvents query instead.' })
  @Can('audit:view', { minScope: 'ANY' })
  async recentActivityEvents (
    @Ctx() { prisma }: InfinibayContext,
    @Arg('limit', () => Int, { nullable: true }) limit?: number,
    @Arg('resource', () => String, { nullable: true }) resource?: string
  ): Promise<ActivityEvent[]> {
    const safeLimit = Math.min(Math.max(limit ?? 50, 1), 100)
    const perSource = Math.min(safeLimit, 40)
    const filter = resource?.trim().toLowerCase()
    const isAll = !filter || filter === 'all' || filter === 'errors'

    const wantVms = isAll || filter === 'vms' || filter === 'desktops'
    const wantScripts = isAll || filter === 'scripts'
    const wantBackups = isAll || filter === 'backups'
    const wantInfra = isAll || filter === 'infrastructure' || filter === 'policies'

    const [
      systemEvents,
      installLogs,
      agentEvents,
      scriptExecutions,
      scriptAuditLogs,
      backups,
      policyAuditLogs,
      migrationJobs,
      backgroundTasks,
      errorLogs
    ] = await Promise.all([
      wantVms
        ? prisma.systemEvent.findMany({
          orderBy: { timestamp: 'desc' },
          take: perSource,
          include: { machine: { select: { name: true } } }
        }).catch(() => [])
        : Promise.resolve([]),
      wantVms
        ? prisma.machineInstallLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource,
          include: { machine: { select: { name: true } } }
        }).catch(() => [])
        : Promise.resolve([]),
      wantVms
        ? prisma.agentEvent.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource,
          include: { machine: { select: { name: true } } }
        }).catch(() => [])
        : Promise.resolve([]),
      wantScripts
        ? prisma.scriptExecution.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource,
          include: {
            script: { select: { name: true } },
            machine: { select: { name: true } }
          }
        }).catch(() => [])
        : Promise.resolve([]),
      wantScripts
        ? prisma.scriptAuditLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource,
          include: {
            script: { select: { name: true } },
            user: { select: { firstName: true, lastName: true, email: true } }
          }
        }).catch(() => [])
        : Promise.resolve([]),
      wantBackups
        ? prisma.backup.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource,
          include: { vm: { select: { name: true } } }
        }).catch(() => [])
        : Promise.resolve([]),
      wantInfra
        ? prisma.policyAuditLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource,
          include: { actor: { select: { firstName: true, lastName: true, email: true } } }
        }).catch(() => [])
        : Promise.resolve([]),
      wantInfra
        ? prisma.migrationJob.findMany({
          orderBy: { updatedAt: 'desc' },
          take: perSource
        }).catch(() => [])
        : Promise.resolve([]),
      wantInfra
        ? prisma.backgroundTaskLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: perSource
        }).catch(() => [])
        : Promise.resolve([]),
      wantInfra
        ? prisma.errorLog.findMany({
          orderBy: { timestamp: 'desc' },
          take: perSource
        }).catch(() => [])
        : Promise.resolve([])
    ])

    const items: ActivityEvent[] = []

    for (const ev of systemEvents) {
      const vmName = ev.machine?.name || 'Desktop'
      items.push({
        id: `sysev:${ev.id}`,
        resource: 'vms',
        action: ev.eventType,
        severity: normalizeSeverity(ev.severity),
        title: ev.title || ev.eventType.replace(/_/g, ' '),
        summary: truncate(`${vmName} · ${ev.description}`),
        timestamp: ev.timestamp.toISOString(),
        source: 'history'
      })
    }

    for (const log of installLogs) {
      const vmName = log.machine?.name || 'Desktop'
      items.push({
        id: `install:${log.id}`,
        resource: 'vms',
        action: `install:${log.phase}`,
        severity: normalizeSeverity(log.level),
        title: `Desktop install · ${log.phase}`,
        summary: truncate(`${vmName} · ${log.message}`),
        timestamp: log.createdAt.toISOString(),
        source: 'history'
      })
    }

    for (const ev of agentEvents) {
      const vmName = ev.machine?.name || 'Desktop'
      items.push({
        id: `agent:${ev.id}`,
        resource: 'vms',
        action: `agent:${ev.source}`,
        severity: normalizeSeverity(ev.severity),
        title: `Guest agent · ${ev.source}`,
        summary: truncate(`${vmName} · ${ev.message}`),
        timestamp: (ev.occurredAt || ev.createdAt).toISOString(),
        source: 'history'
      })
    }

    for (const exec of scriptExecutions) {
      const statusLower = exec.status.toLowerCase()
      const scriptName = exec.script?.name || 'Script'
      const vmName = exec.machine?.name || 'Desktop'
      const detail = exec.error
        ? exec.error
        : exec.exitCode !== null && exec.exitCode !== undefined
          ? `exit code ${exec.exitCode}`
          : exec.executionType.toLowerCase().replace(/_/g, ' ')
      items.push({
        id: `scriptexec:${exec.id}`,
        resource: 'scripts',
        action: `execution_${statusLower}`,
        severity: normalizeSeverity(exec.status),
        title: `${scriptName} (${statusLower})`,
        summary: truncate(`${vmName} · ${detail}`),
        timestamp: (exec.completedAt || exec.startedAt || exec.createdAt).toISOString(),
        source: 'history'
      })
    }

    for (const log of scriptAuditLogs) {
      const actionLower = log.action.toLowerCase()
      const actor = formatActorName(log.user) || 'System'
      const scriptName = log.script?.name || 'Script'
      const severity: ActivitySeverity =
        actionLower === 'deleted' || actionLower === 'rejected'
          ? 'warning'
          : actionLower === 'created' || actionLower === 'approved'
            ? 'success'
            : 'info'
      items.push({
        id: `scriptaudit:${log.id}`,
        resource: 'scripts',
        action: actionLower,
        severity,
        title: `Script ${actionLower} · ${scriptName}`,
        summary: truncate(`By ${actor}`),
        timestamp: log.createdAt.toISOString(),
        source: 'history'
      })
    }

    for (const backup of backups) {
      const statusLower = backup.status.toLowerCase()
      const vmName = backup.vm?.name || 'Desktop'
      const detail = backup.errorMessage || backup.description || `${backup.type.toLowerCase()} backup`
      items.push({
        id: `backup:${backup.id}`,
        resource: 'backups',
        action: statusLower,
        severity: normalizeSeverity(backup.status),
        title: `${backup.type.toLowerCase()} backup · ${statusLower}`,
        summary: truncate(`${vmName} · ${detail}`),
        timestamp: (backup.completedAt || backup.createdAt).toISOString(),
        source: 'history'
      })
    }

    for (const log of policyAuditLogs) {
      const actor = formatActorName(log.actor)
      items.push({
        id: `policy:${log.id}`,
        resource: 'infrastructure',
        action: log.action,
        severity: 'info',
        title: `Policy · ${log.action.replace(/[._]/g, ' ')}`,
        summary: truncate(actor ? `${log.summary} (${actor})` : log.summary),
        timestamp: log.createdAt.toISOString(),
        source: 'history'
      })
    }

    for (const job of migrationJobs) {
      items.push({
        id: `migration:${job.id}`,
        resource: 'infrastructure',
        action: `migration_${job.phase}`,
        severity: normalizeSeverity(job.phase),
        title: `VM migration (${job.mode}) · ${job.phase}`,
        summary: truncate(job.error ? `VM ${job.machineId.slice(0, 8)} · ${job.error}` : `VM ${job.machineId.slice(0, 8)} → node ${job.targetNodeId.slice(0, 8)}`),
        timestamp: job.updatedAt.toISOString(),
        source: 'history'
      })
    }

    for (const task of backgroundTasks) {
      items.push({
        id: `bgtask:${task.id}`,
        resource: 'infrastructure',
        action: `task_${task.status.toLowerCase()}`,
        severity: normalizeSeverity(task.status),
        title: `Background task · ${task.taskName}`,
        summary: truncate(task.error || `Status: ${task.status}`),
        timestamp: (task.endTime || task.startTime || task.createdAt).toISOString(),
        source: 'history'
      })
    }

    for (const err of errorLogs) {
      items.push({
        id: `errlog:${err.id}`,
        resource: 'infrastructure',
        action: `error:${err.code}`,
        severity: err.resolved ? 'warning' : 'error',
        title: `System error · ${err.code}`,
        summary: truncate(err.message),
        timestamp: err.timestamp.toISOString(),
        source: 'history'
      })
    }

    let result = items
    if (filter === 'errors') {
      result = result.filter((item) => item.severity === 'error')
    } else if (!isAll && filter) {
      const targetResource = filter === 'desktops' ? 'vms' : filter
      result = result.filter((item) => item.resource === targetResource)
    }

    result.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    return result.slice(0, safeLimit)
  }
}
