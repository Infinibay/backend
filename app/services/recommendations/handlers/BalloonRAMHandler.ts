import { RecommendationType } from '@prisma/client'
import { getInfinization } from '@services/InfinizationService'
import { ResolutionHandler } from './index'

const MIN_BALLOON_MB = 512
const MAX_BALLOON_MB = 524288 // 512 GB upper safety bound

type InfinizationWithBalloon = {
  setMemoryBalloon?: (vmId: string, targetMB: number) => Promise<unknown>
  getMemoryBalloon?: (vmId: string) => Promise<unknown>
}

function resolveTargetMB (
  params: Record<string, unknown>,
  recData: Record<string, unknown>
): number {
  if (params.targetMB !== undefined && params.targetMB !== null) {
    return Math.round(Number(params.targetMB))
  }
  if (params.targetGB !== undefined && params.targetGB !== null) {
    return Math.round(Number(params.targetGB) * 1024)
  }
  if (recData.recommendedGB !== undefined && recData.recommendedGB !== null) {
    return Math.round(Number(recData.recommendedGB) * 1024)
  }
  return NaN
}

export const balloonRAMHandler: ResolutionHandler = {
  actionKey: 'balloon_ram',
  types: [RecommendationType.OVER_PROVISIONED, RecommendationType.UNDER_PROVISIONED],
  requiresConfirmation: true,
  async run (ctx) {
    const recData = (ctx.recommendation.data || {}) as Record<string, unknown>
    const targetMB = resolveTargetMB(ctx.params, recData)

    if (!Number.isFinite(targetMB) || targetMB < MIN_BALLOON_MB || targetMB > MAX_BALLOON_MB) {
      throw new Error(`Invalid targetMB (${String(targetMB)}). Must be between ${MIN_BALLOON_MB} and ${MAX_BALLOON_MB} MB.`)
    }

    const applyPermanent = ctx.params.applyPermanent === true

    await ctx.reportProgress(20, `Adjusting live VM memory to ${targetMB} MB via QMP balloon`)

    const infinization = (await getInfinization()) as unknown as InfinizationWithBalloon
    if (typeof infinization.setMemoryBalloon !== 'function') {
      throw new Error('Live memory ballooning (setMemoryBalloon) is not available in the current infinization runtime')
    }

    const balloonResult = await infinization.setMemoryBalloon(ctx.machineId, targetMB)
    const targetGB = Math.max(1, Math.round((targetMB / 1024) * 10) / 10)

    if (applyPermanent) {
      await ctx.reportProgress(75, `Persisting permanent RAM allocation (${Math.max(1, Math.round(targetMB / 1024))} GB)`)
      const permanentRamGB = Math.max(1, Math.round(targetMB / 1024))
      await ctx.prisma.machine.update({
        where: { id: ctx.machineId },
        data: { ramGB: permanentRamGB }
      })
      await ctx.prisma.machineConfiguration.updateMany({
        where: { machineId: ctx.machineId },
        data: { memoryBalloon: true }
      })
    }

    await ctx.reportProgress(100, 'Memory balloon adjustment complete')

    const message = applyPermanent
      ? `Adjusted live VM RAM to ${targetMB} MB (${targetGB} GB) and updated permanent Machine.ramGB.`
      : `Adjusted live VM RAM to ${targetMB} MB (${targetGB} GB) without reboot.`

    return {
      message,
      data: {
        targetMB,
        targetGB,
        applyPermanent,
        balloonResult: balloonResult ?? { success: true }
      }
    }
  }
}
