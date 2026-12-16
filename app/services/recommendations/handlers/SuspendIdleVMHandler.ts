import { RecommendationType } from '@prisma/client'
import { VMOperationsService } from '@services/VMOperationsService'
import { ResolutionHandler } from './index'

export const suspendIdleVMHandler: ResolutionHandler = {
  actionKey: 'suspend_vm',
  types: [RecommendationType.OTHER, RecommendationType.OVER_PROVISIONED],
  requiresConfirmation: true,
  async run (ctx) {
    const shouldStop = ctx.params.stop === true
    const verb = shouldStop ? 'Stopping' : 'Suspending'

    await ctx.reportProgress(20, `${verb} idle VM ${ctx.recommendation.machine.name}`)

    const ops = new VMOperationsService(ctx.prisma)
    const result = shouldStop
      ? await ops.gracefulPowerOff(ctx.machineId)
      : await ops.suspendMachine(ctx.machineId)

    if (!result.success) {
      throw new Error(result.error || `Failed to ${shouldStop ? 'stop' : 'suspend'} idle VM`)
    }

    await ctx.reportProgress(100, `Idle VM ${shouldStop ? 'stopped' : 'suspended'}`)

    return {
      message: result.message || `Idle VM ${shouldStop ? 'stopped' : 'suspended'} successfully.`,
      data: {
        success: true,
        action: shouldStop ? 'stop' : 'suspend'
      }
    }
  }
}
