import { RecommendationType } from '@prisma/client'
import { getVirtioSocketWatcherService } from '@services/VirtioSocketWatcherService'
import { ResolutionHandler } from './index'

const SCAN_TIMEOUT_MS = 5 * 60 * 1000

export const defenderQuickScanHandler: ResolutionHandler = {
  actionKey: 'run_quick_scan',
  types: [RecommendationType.DEFENDER_THREAT],
  requiresConfirmation: false,
  async run (ctx) {
    await ctx.reportProgress(20, 'Starting Windows Defender quick scan')

    const socket = getVirtioSocketWatcherService()
    const response = await socket.sendSafeCommand(
      ctx.machineId,
      { action: 'RunDefenderQuickScan' },
      SCAN_TIMEOUT_MS
    )

    if (!response.success) {
      throw new Error(response.error || 'Windows Defender quick scan failed')
    }

    await ctx.reportProgress(100, 'Windows Defender quick scan complete')

    const data = (response.data || {}) as Record<string, unknown>
    const threatsFound = typeof data.threats_found === 'number' ? data.threats_found : undefined
    const filesScanned = typeof data.files_scanned === 'number' ? data.files_scanned : undefined

    const message = threatsFound !== undefined
      ? `Windows Defender quick scan completed (${threatsFound} threat${threatsFound !== 1 ? 's' : ''} found${filesScanned !== undefined ? `, ${filesScanned} files scanned` : ''}).`
      : 'Windows Defender quick scan completed.'

    return {
      message,
      data
    }
  }
}
