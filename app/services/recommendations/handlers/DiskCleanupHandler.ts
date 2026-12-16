import { RecommendationType } from '@prisma/client'
import { getVirtioSocketWatcherService } from '@services/VirtioSocketWatcherService'
import { ResolutionHandler } from './index'

const ALLOWED_CLEANUP_TARGETS = ['temp_files', 'browser_cache', 'system_cache', 'recycle_bin']
const CLEANUP_TIMEOUT_MS = 5 * 60 * 1000

export const diskCleanupHandler: ResolutionHandler = {
  actionKey: 'disk_cleanup',
  types: [RecommendationType.DISK_SPACE_LOW],
  requiresConfirmation: false,
  async run (ctx) {
    const recData = (ctx.recommendation.data || {}) as Record<string, unknown>
    const osLower = (ctx.recommendation.machine.os || '').toLowerCase()
    const isLinux = osLower.includes('linux') || osLower.includes('ubuntu') || osLower.includes('debian') || osLower.includes('fedora')

    const rawDrive = typeof ctx.params.drive === 'string' && ctx.params.drive.trim()
      ? ctx.params.drive.trim()
      : typeof recData.drive === 'string' && recData.drive.trim()
        ? recData.drive.trim()
        : (isLinux ? '/' : 'C:')

    // Validate drive / mount point format
    if (!/^[A-Za-z]:\\?$/.test(rawDrive) && !/^\/[A-Za-z0-9._/-]*$/.test(rawDrive)) {
      throw new Error(`Invalid drive or mount point: ${rawDrive}`)
    }

    let targets = ALLOWED_CLEANUP_TARGETS
    if (Array.isArray(ctx.params.targets) && ctx.params.targets.length > 0) {
      const requested = ctx.params.targets.filter((t): t is string => typeof t === 'string')
      if (requested.length === 0 || !requested.every(t => ALLOWED_CLEANUP_TARGETS.includes(t))) {
        throw new Error('Invalid cleanup targets specified')
      }
      targets = requested
    }

    await ctx.reportProgress(20, `Running disk cleanup on ${rawDrive}`)

    const socket = getVirtioSocketWatcherService()
    const response = await socket.sendSafeCommand(
      ctx.machineId,
      {
        action: 'DiskCleanup',
        params: {
          drive: rawDrive,
          targets
        }
      },
      CLEANUP_TIMEOUT_MS
    )

    if (!response.success) {
      throw new Error(response.error || 'Disk cleanup command failed')
    }

    await ctx.reportProgress(95, 'Disk cleanup completed')

    const data = (response.data || {}) as Record<string, unknown>
    const clearedMB = typeof data.space_cleared_mb === 'number' ? Math.round(data.space_cleared_mb) : null
    const message = clearedMB !== null
      ? `Disk cleanup on ${rawDrive} freed ${clearedMB} MB.`
      : `Disk cleanup completed on ${rawDrive}.`

    return {
      message,
      data: {
        drive: rawDrive,
        targets,
        ...data
      }
    }
  }
}
