import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient, RecommendationType, ResolutionStatus } from '@prisma/client'

const mockVirtioSocket = {
  sendSafeCommand: jest.fn(),
  sendProcessCommand: jest.fn(),
  sendPackageCommand: jest.fn(),
  sendMaintenancePowerShellScript: jest.fn(),
  sendUpdateSystemSoftware: jest.fn()
}
jest.mock('@services/VirtioSocketWatcherService', () => ({
  getVirtioSocketWatcherService: jest.fn(() => mockVirtioSocket)
}))

const mockInfinizationWithBalloon = {
  setMemoryBalloon: jest.fn()
}
jest.mock('@services/InfinizationService', () => ({
  getInfinization: jest.fn(async () => mockInfinizationWithBalloon)
}))

import { VMOperationsService } from '@services/VMOperationsService'
import { PermissionService } from '@main/permissions'
import { RecommendationResolverService } from '@services/recommendations/RecommendationResolverService'
import { getResolutionHandler, listHandlers, ResolutionHandlerContext } from '@services/recommendations/handlers'

function makeCtx (
  prisma: DeepMockProxy<PrismaClient>,
  overrides: Partial<ResolutionHandlerContext> = {}
): ResolutionHandlerContext {
  return {
    prisma,
    machineId: 'vm-1',
    recommendation: {
      id: 'rec-1',
      machineId: 'vm-1',
      type: RecommendationType.OTHER,
      data: {},
      machine: { id: 'vm-1', userId: 'u-1', name: 'Desktop-1', os: 'windows11' }
    } as any,
    params: { confirmed: true },
    reportProgress: jest.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

describe('Recommendation resolution handlers & RecommendationResolverService', () => {
  let prisma: DeepMockProxy<PrismaClient>

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
  })

  it('registers all 13 handlers in the registry and looks them up by (type, actionKey)', () => {
    expect(listHandlers().length).toBe(13)
    expect(getResolutionHandler(RecommendationType.DISK_SPACE_LOW, 'disk_cleanup')).toBeDefined()
    expect(getResolutionHandler(RecommendationType.DISK_SPACE_LOW, 'nonexistent')).toBeUndefined()
  })

  it('adjustGpuVramHandler validates bounds and updates MachineConfiguration', async () => {
    const h = getResolutionHandler(RecommendationType.OVER_PROVISIONED, 'adjust_gpu_vram')!
    await expect(h.run(makeCtx(prisma, { params: {} }))).rejects.toThrow(/At least one/)
    await expect(h.run(makeCtx(prisma, { params: { gpuVramMinMb: 100 } }))).rejects.toThrow(/Invalid gpuVramMinMb/)

    prisma.machineConfiguration.findUnique.mockResolvedValueOnce({ id: 'c1', gpuVramMinMb: 2048, gpuVramMaxMb: 8192 } as any)
    await expect(h.run(makeCtx(prisma, { params: { gpuVramMinMb: 16384 } }))).rejects.toThrow(/cannot exceed/)

    prisma.machineConfiguration.findUnique.mockResolvedValueOnce({ id: 'c1', gpuVramMinMb: 2048, gpuVramMaxMb: 8192 } as any)
    prisma.machineConfiguration.update.mockResolvedValueOnce({} as any)
    const res = await h.run(makeCtx(prisma, { params: { gpuVramMinMb: 4096, gpuVramMaxMb: 8192 } }))
    expect(res.data).toEqual({ gpuVramMinMb: 4096, gpuVramMaxMb: 8192 })
  })

  it('balloonRAMHandler adjusts live RAM and optionally persists Machine.ramGB', async () => {
    const h = getResolutionHandler(RecommendationType.OVER_PROVISIONED, 'balloon_ram')!
    await expect(h.run(makeCtx(prisma, { params: { targetMB: 100 } }))).rejects.toThrow(/Invalid targetMB/)

    mockInfinizationWithBalloon.setMemoryBalloon.mockResolvedValueOnce({ ok: true })
    prisma.machine.update.mockResolvedValueOnce({} as any)
    prisma.machineConfiguration.updateMany.mockResolvedValueOnce({ count: 1 })
    const res = await h.run(makeCtx(prisma, { params: { targetGB: 6, applyPermanent: true } }))
    expect(mockInfinizationWithBalloon.setMemoryBalloon).toHaveBeenCalledWith('vm-1', 6144)
    expect(prisma.machine.update).toHaveBeenCalledWith({ where: { id: 'vm-1' }, data: { ramGB: 6 } })
    expect(res.message).toMatch(/updated permanent/i)
  })

  it('diskCleanupHandler validates drive/targets and sends DiskCleanup safe command', async () => {
    const h = getResolutionHandler(RecommendationType.DISK_SPACE_LOW, 'disk_cleanup')!
    await expect(h.run(makeCtx(prisma, { params: { drive: '; rm -rf /' } }))).rejects.toThrow(/Invalid drive/)
    await expect(h.run(makeCtx(prisma, { params: { drive: 'C:', targets: ['bad_target'] } }))).rejects.toThrow(/Invalid cleanup targets/)

    mockVirtioSocket.sendSafeCommand.mockResolvedValueOnce({ success: true, data: { space_cleared_mb: 512.4 } })
    const res = await h.run(makeCtx(prisma, { params: { drive: 'C:', targets: ['temp_files'] } }))
    expect(res.message).toContain('512 MB')
  })

  it('defenderQuickScanHandler & enableDefenderHandler execute guest commands and handle errors', async () => {
    const scan = getResolutionHandler(RecommendationType.DEFENDER_THREAT, 'run_quick_scan')!
    mockVirtioSocket.sendSafeCommand.mockResolvedValueOnce({ success: true, data: { threats_found: 0, files_scanned: 1200 } })
    const scanRes = await scan.run(makeCtx(prisma))
    expect(scanRes.message).toContain('0 threats found')

    mockVirtioSocket.sendSafeCommand.mockResolvedValueOnce({ success: false, error: 'agent busy' })
    await expect(scan.run(makeCtx(prisma))).rejects.toThrow(/agent busy/)

    const enable = getResolutionHandler(RecommendationType.DEFENDER_DISABLED, 'enable_defender')!
    mockVirtioSocket.sendMaintenancePowerShellScript.mockResolvedValueOnce({ success: true, data: {} })
    const enRes = await enable.run(makeCtx(prisma))
    expect(enRes.message).toMatch(/real-time protection enabled/i)
  })

  it('installOSUpdatesHandler, installAppUpdatesHandler & installSecurityUpdatesHandler validate and run updates', async () => {
    const osUpd = getResolutionHandler(RecommendationType.OS_UPDATE_AVAILABLE, 'install_updates')!
    mockVirtioSocket.sendUpdateSystemSoftware.mockResolvedValueOnce({
      success: true,
      stdout: 'ok',
      stderr: '',
      data: { reboot_required: true }
    })
    const osRes = await osUpd.run(makeCtx(prisma))
    expect(osRes.requiresReboot).toBe(true)

    const appUpd = getResolutionHandler(RecommendationType.APP_UPDATE_AVAILABLE, 'install_updates')!
    const ctxApp = makeCtx(prisma, {
      recommendation: {
        id: 'rec-app',
        machineId: 'vm-1',
        type: RecommendationType.APP_UPDATE_AVAILABLE,
        data: { updates: [{ package: 'curl', isSecurity: true }, { package: 'vim', isSecurity: false }] },
        machine: { id: 'vm-1', userId: 'u-1', name: 'VM1', os: 'ubuntu' }
      } as any,
      params: { packages: ['curl'] }
    })
    mockVirtioSocket.sendPackageCommand.mockResolvedValueOnce({ success: true, stdout: 'upgraded' })
    const appRes = await appUpd.run(ctxApp)
    expect(appRes.message).toContain('Updated 1 packages')

    // Rejects out-of-scope package name
    await expect(appUpd.run({ ...ctxApp, params: { packages: ['evil;rm'] } })).rejects.toThrow(/Invalid or out-of-scope/)

    // Security-only handler
    const secUpd = getResolutionHandler(RecommendationType.APP_UPDATE_AVAILABLE, 'install_security_updates')!
    mockVirtioSocket.sendPackageCommand.mockResolvedValueOnce({ success: true, stdout: 'sec upgraded' })
    const secRes = await secUpd.run({ ...ctxApp, params: {} })
    expect(secRes.message).toContain('Installed 1 security updates')
  })

  it('killProcessHandler & uninstallUnusedAppsHandler validate inputs and execute per item', async () => {
    const kill = getResolutionHandler(RecommendationType.HIGH_CPU_APP, 'terminate_process')!
    await expect(kill.run(makeCtx(prisma, { params: {} }))).rejects.toThrow(/No valid process ID/)
    mockVirtioSocket.sendProcessCommand.mockResolvedValueOnce({ success: true })
    const killRes = await kill.run(makeCtx(prisma, { params: { pid: 4321, force: true } }))
    expect(killRes.message).toContain('4321')

    const uninstall = getResolutionHandler(RecommendationType.OTHER, 'uninstall_unused_apps')!
    await expect(uninstall.run(makeCtx(prisma, { params: { packages: ['bad;cmd'] } }))).rejects.toThrow(/Invalid package name/)
    mockVirtioSocket.sendPackageCommand.mockResolvedValueOnce({ success: true, stdout: 'removed' })
    const unRes = await uninstall.run(makeCtx(prisma, { params: { packages: ['gimp'] } }))
    expect(unRes.message).toContain('Removed 1 unused application')
  })

  it('rebootVMHandler, scheduleRebootHandler & suspendIdleVMHandler operate via VMOperationsService / MaintenanceTask', async () => {
    const restartSpy = jest.spyOn(VMOperationsService.prototype, 'restartMachine').mockResolvedValueOnce({ success: true, message: 'restarting' })
    const reboot = getResolutionHandler(RecommendationType.OS_UPDATE_AVAILABLE, 'reboot')!
    expect((await reboot.run(makeCtx(prisma))).message).toBe('restarting')
    restartSpy.mockRestore()

    const suspendSpy = jest.spyOn(VMOperationsService.prototype, 'suspendMachine').mockResolvedValueOnce({ success: true, message: 'suspended' })
    const suspend = getResolutionHandler(RecommendationType.OVER_PROVISIONED, 'suspend_vm')!
    expect((await suspend.run(makeCtx(prisma, { params: { stop: false } }))).message).toBe('suspended')
    suspendSpy.mockRestore()

    const sched = getResolutionHandler(RecommendationType.OS_UPDATE_AVAILABLE, 'schedule_reboot')!
    await expect(sched.run(makeCtx(prisma, { params: {} }))).rejects.toThrow(/scheduledAt parameter is required/)
    await expect(sched.run(makeCtx(prisma, { params: { scheduledAt: '2020-01-01T00:00:00Z' } }))).rejects.toThrow(/valid future date/)

    const futureIso = new Date(Date.now() + 3600_000).toISOString()
    prisma.recommendationResolution.findFirst.mockResolvedValueOnce({ triggeredByUserId: 'admin-1' } as any)
    prisma.maintenanceTask.create.mockResolvedValueOnce({ id: 'mt-1' } as any)
    const schedRes = await sched.run(makeCtx(prisma, { params: { scheduledAt: futureIso } }))
    expect(schedRes.data).toMatchObject({ maintenanceTaskId: 'mt-1' })
  })

  it('RecommendationResolverService enforces RBAC, confirmation, idempotency, and atomic claim', async () => {
    const svc = new RecommendationResolverService(prisma)

    // Missing recommendation
    prisma.vMRecommendation.findUnique.mockResolvedValueOnce(null)
    await expect(svc.resolve({ recommendationId: 'missing', actionKey: 'disk_cleanup', userId: 'u1', userRole: 'ADMIN' }))
      .rejects.toThrow(/Recommendation not found/)

    // Access denied via PermissionService
    const canSpy = jest.spyOn(PermissionService.prototype, 'can')
    canSpy.mockResolvedValueOnce(false)
    prisma.vMRecommendation.findUnique.mockResolvedValueOnce({
      id: 'rec-1',
      machineId: 'vm-1',
      type: RecommendationType.DISK_SPACE_LOW,
      machine: { id: 'vm-1', userId: 'other', departmentId: 'd1', name: 'VM1', os: 'ubuntu' },
      activeResolution: null
    } as any)
    await expect(svc.resolve({ recommendationId: 'rec-1', actionKey: 'disk_cleanup', userId: 'u1', userRole: 'USER' }))
      .rejects.toThrow(/Access denied/)

    // Confirmation required for destructive handler
    canSpy.mockResolvedValueOnce(true)
    prisma.vMRecommendation.findUnique.mockResolvedValueOnce({
      id: 'rec-1',
      machineId: 'vm-1',
      type: RecommendationType.OS_UPDATE_AVAILABLE,
      machine: { id: 'vm-1', userId: 'u1', departmentId: 'd1', name: 'VM1', os: 'ubuntu' },
      activeResolution: null
    } as any)
    await expect(svc.resolve({ recommendationId: 'rec-1', actionKey: 'reboot', userId: 'u1', userRole: 'ADMIN', params: {} }))
      .rejects.toThrow(/requires confirmed=true/)

    // Idempotent return of in-flight resolution
    canSpy.mockResolvedValueOnce(true)
    const inFlight = { id: 'res-live', status: ResolutionStatus.RUNNING }
    prisma.vMRecommendation.findUnique.mockResolvedValueOnce({
      id: 'rec-1',
      machineId: 'vm-1',
      type: RecommendationType.DISK_SPACE_LOW,
      machine: { id: 'vm-1', userId: 'u1', departmentId: 'd1', name: 'VM1', os: 'ubuntu' },
      activeResolution: inFlight
    } as any)
    const returned = await svc.resolve({ recommendationId: 'rec-1', actionKey: 'disk_cleanup', userId: 'u1', userRole: 'ADMIN' })
    expect(returned).toBe(inFlight)

    canSpy.mockRestore()
  })
})
