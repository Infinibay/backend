import { RecommendationType } from '@prisma/client'
import { ResolutionHandler } from './index'

const MIN_VRAM_MB = 256
const MAX_VRAM_MB = 131072 // 128 GB safety upper bound

export const adjustGpuVramHandler: ResolutionHandler = {
  actionKey: 'adjust_gpu_vram',
  types: [
    RecommendationType.OTHER,
    RecommendationType.OVER_PROVISIONED,
    RecommendationType.UNDER_PROVISIONED
  ],
  requiresConfirmation: true,
  async run (ctx) {
    const recData = (ctx.recommendation.data || {}) as Record<string, unknown>

    const rawMin = ctx.params.gpuVramMinMb ?? ctx.params.vramMinMb ?? recData.recommendedVramMinMb
    const rawMax = ctx.params.gpuVramMaxMb ?? ctx.params.vramMaxMb ?? recData.recommendedVramMaxMb

    const gpuVramMinMb = rawMin !== undefined && rawMin !== null ? Math.round(Number(rawMin)) : undefined
    const gpuVramMaxMb = rawMax !== undefined && rawMax !== null ? Math.round(Number(rawMax)) : undefined

    if (gpuVramMinMb === undefined && gpuVramMaxMb === undefined) {
      throw new Error('At least one of gpuVramMinMb or gpuVramMaxMb must be provided')
    }

    if (gpuVramMinMb !== undefined && (!Number.isFinite(gpuVramMinMb) || gpuVramMinMb < MIN_VRAM_MB || gpuVramMinMb > MAX_VRAM_MB)) {
      throw new Error(`Invalid gpuVramMinMb: ${String(rawMin)}`)
    }
    if (gpuVramMaxMb !== undefined && (!Number.isFinite(gpuVramMaxMb) || gpuVramMaxMb < MIN_VRAM_MB || gpuVramMaxMb > MAX_VRAM_MB)) {
      throw new Error(`Invalid gpuVramMaxMb: ${String(rawMax)}`)
    }

    const existing = await ctx.prisma.machineConfiguration.findUnique({
      where: { machineId: ctx.machineId },
      select: { id: true, gpuMode: true, gpuVramMinMb: true, gpuVramMaxMb: true }
    })

    if (!existing) {
      throw new Error('MachineConfiguration not found for this VM')
    }

    const effectiveMin = gpuVramMinMb ?? existing.gpuVramMinMb ?? 2048
    const effectiveMax = gpuVramMaxMb ?? existing.gpuVramMaxMb ?? 8192

    if (effectiveMin > effectiveMax) {
      throw new Error(`gpuVramMinMb (${effectiveMin}MB) cannot exceed gpuVramMaxMb (${effectiveMax}MB)`)
    }

    await ctx.reportProgress(30, `Updating GPU VRAM bounds (${effectiveMin}MB min / ${effectiveMax}MB max)`)

    await ctx.prisma.machineConfiguration.update({
      where: { machineId: ctx.machineId },
      data: {
        ...(gpuVramMinMb !== undefined ? { gpuVramMinMb } : {}),
        ...(gpuVramMaxMb !== undefined ? { gpuVramMaxMb } : {})
      }
    })

    await ctx.reportProgress(100, 'GPU VRAM configuration updated')

    return {
      message: `Updated shared GPU VRAM bounds to ${effectiveMin}MB min / ${effectiveMax}MB max.`,
      data: {
        gpuVramMinMb: effectiveMin,
        gpuVramMaxMb: effectiveMax
      }
    }
  }
}
