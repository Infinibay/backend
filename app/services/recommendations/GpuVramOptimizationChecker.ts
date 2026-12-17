import logger from '@main/logger'
import { DEFAULT_VM_VRAM_MIN_MB, DEFAULT_VM_VRAM_MAX_MB, SharedGpuInfo } from '../gpu/GpuPoolManager'
import { RecommendationChecker, RecommendationContext, RecommendationResult } from './BaseRecommendationChecker'

/**
 * GpuVramOptimizationChecker - Evaluates shared InfiniGPU VMs to detect
 * over-reserved minimum VRAM allocations or VMs running near their VRAM burst ceiling.
 */
export class GpuVramOptimizationChecker extends RecommendationChecker {
  getName (): string { return 'GpuVramOptimizationChecker' }
  getCategory (): string { return 'Resource Optimization' }

  isApplicable (context: RecommendationContext): boolean {
    return context.machineConfiguration?.gpuMode === 'shared'
  }

  private resolveTargetGpu (
    gpus: SharedGpuInfo[],
    renderNode: string | null | undefined
  ): SharedGpuInfo | null {
    if (!gpus || gpus.length === 0) return null
    if (renderNode) {
      const match = gpus.find(g => g.renderNode === renderNode || g.nodeName === renderNode)
      if (match) return match
    }
    return gpus.find(g => g.sharedReady) || gpus[0] || null
  }

  async analyze (context: RecommendationContext): Promise<RecommendationResult[]> {
    const results: RecommendationResult[] = []
    const config = context.machineConfiguration

    if (!config || config.gpuMode !== 'shared') {
      return results
    }

    const telemetry = context.gpuTelemetry
    if (!telemetry || !Array.isArray(telemetry.gpus) || telemetry.gpus.length === 0) {
      return results
    }

    try {
      const gpu = this.resolveTargetGpu(telemetry.gpus, config.gpuRenderNode)
      if (!gpu || gpu.vramTotalMb <= 0) {
        return results
      }

      const currentVramMinMb = config.gpuVramMinMb ?? DEFAULT_VM_VRAM_MIN_MB
      const currentVramMaxMb = config.gpuVramMaxMb ?? DEFAULT_VM_VRAM_MAX_MB
      const activeVmCount = Math.max(1, gpu.activeVmCount)

      // Estimate per-VM live VRAM usage from the shared GPU's active allocation/usage
      const perVmUsedMb = Math.round(
        Math.max(gpu.vramUsedMb, gpu.vramAllocatedCurrentMb) / activeVmCount
      )

      // Case 1: Minimum VRAM reservation is significantly higher than live usage
      if (currentVramMinMb >= 1536 && perVmUsedMb < currentVramMinMb * 0.4 && gpu.utilizationPercent < 35) {
        const recommendedVramMinMb = Math.max(
          512,
          Math.min(
            currentVramMinMb - 512,
            Math.ceil((Math.max(perVmUsedMb, 256) * 1.5) / 256) * 256
          )
        )
        const reclaimableVramMb = currentVramMinMb - recommendedVramMinMb

        if (reclaimableVramMb >= 512) {
          results.push({
            type: 'OTHER',
            text: `Shared GPU (${gpu.model}) has ${currentVramMinMb}MB minimum VRAM reserved, but live usage is ~${perVmUsedMb}MB (${gpu.utilizationPercent}% GPU util)`,
            actionText: `Lower minimum reserved VRAM from ${currentVramMinMb}MB to ${recommendedVramMinMb}MB to free ${reclaimableVramMb}MB of reserved VRAM for other shared VMs`,
            data: {
              subType: 'GPU_VRAM_OPTIMIZATION',
              checkType: 'GPU_VRAM_OPTIMIZATION',
              direction: 'decrease',
              renderNode: gpu.renderNode,
              gpuModel: gpu.model,
              currentVramMinMb,
              currentVramMaxMb,
              recommendedVramMinMb,
              recommendedVramMaxMb: currentVramMaxMb,
              estimatedVmVramUsedMb: perVmUsedMb,
              reclaimableVramMb,
              gpuUtilizationPercent: gpu.utilizationPercent,
              activeVmCount,
              severity: reclaimableVramMb >= 2048 ? 'high' : 'medium'
            }
          })
          return results
        }
      }

      // Case 2: Live VRAM usage is approaching or saturating gpuVramMaxMb
      const nearMax = perVmUsedMb >= currentVramMaxMb * 0.85
      const burstPressured = gpu.vramBurstFreeMb < 512 && gpu.utilizationPercent >= 75

      if ((nearMax || burstPressured) && gpu.vramUsableMb > currentVramMaxMb) {
        const targetMax = Math.ceil((currentVramMaxMb * 1.5) / 512) * 512
        const recommendedVramMaxMb = Math.min(gpu.vramUsableMb, targetMax)

        if (recommendedVramMaxMb > currentVramMaxMb) {
          results.push({
            type: 'OTHER',
            text: `Shared GPU (${gpu.model}) VRAM usage (~${perVmUsedMb}MB) is near the ${currentVramMaxMb}MB burst ceiling (${gpu.utilizationPercent}% GPU util)`,
            actionText: `Increase maximum burst VRAM from ${currentVramMaxMb}MB to ${recommendedVramMaxMb}MB to prevent GPU memory throttling`,
            data: {
              subType: 'GPU_VRAM_OPTIMIZATION',
              checkType: 'GPU_VRAM_OPTIMIZATION',
              direction: 'increase',
              renderNode: gpu.renderNode,
              gpuModel: gpu.model,
              currentVramMinMb,
              currentVramMaxMb,
              recommendedVramMinMb: currentVramMinMb,
              recommendedVramMaxMb,
              estimatedVmVramUsedMb: perVmUsedMb,
              gpuUtilizationPercent: gpu.utilizationPercent,
              activeVmCount,
              severity: nearMax && gpu.utilizationPercent >= 80 ? 'high' : 'medium'
            }
          })
        }
      }
    } catch (error) {
      logger.warn('GpuVramOptimizationChecker: Failed to analyze GPU VRAM allocation:', error)
    }

    return results
  }
}
