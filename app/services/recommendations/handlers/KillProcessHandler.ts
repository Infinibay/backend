import { RecommendationType } from '@prisma/client'
import { getVirtioSocketWatcherService } from '@services/VirtioSocketWatcherService'
import { ResolutionHandler } from './index'

const MAX_PIDS = 20

interface TopProcessEntry {
  pid?: number | string
  processName?: string
}

function resolvePids (
  params: Record<string, unknown>,
  recData: Record<string, unknown>
): number[] {
  const pids: number[] = []

  if (params.pid !== undefined && params.pid !== null) {
    const p = Number(params.pid)
    if (Number.isInteger(p) && p > 0) pids.push(p)
  }

  if (Array.isArray(params.pids)) {
    for (const raw of params.pids) {
      const p = Number(raw)
      if (Number.isInteger(p) && p > 0) pids.push(p)
    }
  }

  if (pids.length === 0 && recData.topProcesses) {
    try {
      const parsed = typeof recData.topProcesses === 'string'
        ? JSON.parse(recData.topProcesses)
        : recData.topProcesses

      if (Array.isArray(parsed)) {
        for (const entry of parsed as TopProcessEntry[]) {
          const p = Number(entry?.pid)
          if (Number.isInteger(p) && p > 0) pids.push(p)
        }
      }
    } catch {
      // Ignore malformed topProcesses JSON
    }
  }

  const unique = Array.from(new Set(pids)).slice(0, MAX_PIDS)
  if (unique.length === 0) {
    throw new Error('No valid process ID (pid) found to terminate')
  }
  return unique
}

export const killProcessHandler: ResolutionHandler = {
  actionKey: 'terminate_process',
  types: [RecommendationType.HIGH_CPU_APP, RecommendationType.HIGH_RAM_APP],
  requiresConfirmation: true,
  async run (ctx) {
    const recData = (ctx.recommendation.data || {}) as Record<string, unknown>
    const pids = resolvePids(ctx.params, recData)
    const force = ctx.params.force === true

    const socket = getVirtioSocketWatcherService()
    const terminated: number[] = []
    const failed: Array<{ pid: number; error: string }> = []

    for (let i = 0; i < pids.length; i++) {
      const pid = pids[i]
      const pct = 15 + Math.floor((i / pids.length) * 80)
      await ctx.reportProgress(pct, `Terminating process PID ${pid} (${i + 1}/${pids.length})`)

      try {
        const response = await socket.sendProcessCommand(
          ctx.machineId,
          'ProcessKill',
          { pid, force },
          30000
        )
        if (response.success) {
          terminated.push(pid)
        } else {
          failed.push({ pid, error: response.error || 'Process termination failed' })
        }
      } catch (err: unknown) {
        failed.push({ pid, error: err instanceof Error ? err.message : String(err) })
      }
    }

    if (terminated.length === 0) {
      throw new Error(`Failed to terminate process(es): ${failed.map(f => `${f.pid} (${f.error})`).join(', ')}`)
    }

    await ctx.reportProgress(100, 'Process termination complete')

    const message = failed.length === 0
      ? `Terminated ${terminated.length} process${terminated.length > 1 ? 'es' : ''} (PID ${terminated.join(', ')}).`
      : `Terminated ${terminated.length} process${terminated.length > 1 ? 'es' : ''}, ${failed.length} failed.`

    return {
      message,
      data: { terminated, failed, force }
    }
  }
}
