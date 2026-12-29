import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { DepartmentRole, PrismaClient } from '@prisma/client'

import { BaseService, ServiceConfig } from '@services/base/BaseService'
import { SingletonService } from '@services/base/SingletonService'
import { BackupEventManager } from '@services/BackupEventManager'
import { GoldenImageEventManager } from '@services/GoldenImageEventManager'
import { MigrationEventManager } from '@services/MigrationEventManager'
import { PolicyEventManager } from '@services/PolicyEventManager'
import { RecommendationsEventManager } from '@services/RecommendationsEventManager'
import * as firewallIndex from '@services/firewall'
import { handleInstallReset, clearInstallResetTracking } from '@services/installMonitor/InstallResetTracker'
import { DepartmentMembershipService } from '@services/policy/DepartmentMembershipService'
import { PolicyAuditService } from '@services/policy/PolicyAuditService'
import { reconcilePoolStatusesOnStartup } from '@services/pool/PoolReconcileService'
import { BackgroundTaskService } from '@services/BackgroundTaskService'
import { TemplateEngine } from '@services/scripts/TemplateEngine'
import { ErrorHandler } from '@utils/errors/ErrorHandler'

class TestService extends BaseService {
  initCalled = 0
  shutdownCalled = 0
  failInit = false
  failShutdown = false

  protected async onInitialize (): Promise<void> {
    this.initCalled++
    if (this.failInit) throw new Error('init boom')
  }

  protected async onShutdown (): Promise<void> {
    this.shutdownCalled++
    if (this.failShutdown) throw new Error('shutdown boom')
  }

  public checkInit () { return this.isInitialized() }
  public assertInit () { return this.requireInitialized() }
  public name () { return this.getServiceName() }
  public cfg () { return this.getConfig() }
  public runOp<T> (op: () => Promise<T>) { return this.executeWithErrorHandling(op, { op: 'test' }) }
}

class TestSingleton extends SingletonService {
  constructor (config: ServiceConfig) { super(config) }
  protected async onInitialize (): Promise<void> {}
  protected async onShutdown (): Promise<void> {}
}

describe('BaseService, SingletonService, EventManagers & helper services', () => {
  let prisma: DeepMockProxy<PrismaClient>

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
    ErrorHandler.initialize(prisma, { dispatchEvent: jest.fn() } as any)
  })

  describe('BaseService & SingletonService', () => {
    it('manages lifecycle, guards requireInitialized, and delegates errors to ErrorHandler', async () => {
      const errorHandler = { handleError: jest.fn().mockResolvedValue(undefined) } as any
      const svc = new TestService({ name: 'alpha', dependencies: { prisma, errorHandler } })

      expect(svc.checkInit()).toBe(false)
      expect(() => svc.assertInit()).toThrow(/not initialized/)
      expect(svc.name()).toBe('alpha')
      expect(svc.cfg().name).toBe('alpha')

      await svc.initialize()
      await svc.initialize() // idempotent
      expect(svc.initCalled).toBe(1)
      expect(svc.checkInit()).toBe(true)
      expect(() => svc.assertInit()).not.toThrow()

      expect(await svc.runOp(async () => 42)).toBe(42)
      await expect(svc.runOp(async () => { throw new Error('op fail') })).rejects.toThrow('op fail')
      expect(errorHandler.handleError).toHaveBeenCalled()

      svc.failShutdown = true
      await expect(svc.shutdown()).resolves.toBeUndefined() // shutdown swallows errors

      const failing = new TestService({ name: 'beta', dependencies: { prisma, errorHandler } })
      failing.failInit = true
      await expect(failing.initialize()).rejects.toThrow('init boom')
    })

    it('manages named singleton instances and teardown', async () => {
      await SingletonService.destroyAll()
      const a1 = TestSingleton.getInstance({ name: 's1', dependencies: { prisma } })
      const a2 = TestSingleton.getInstance({ name: 's1', dependencies: { prisma } })
      expect(a1).toBe(a2)
      expect(SingletonService.getInstanceCount()).toBe(1)
      expect(SingletonService.hasInstance('s1')).toBe(true)
      expect(SingletonService.getInstanceNames()).toContain('s1')

      await SingletonService.destroyInstance('s1')
      expect(SingletonService.hasInstance('s1')).toBe(false)
    })
  })

  describe('EventManagers (Backup, GoldenImage, Migration, Policy, Recommendations) & firewall barrel', () => {
    it('fans out events to admins + VM owners cleanly', async () => {
      expect(firewallIndex.FirewallManagerV2).toBeDefined()

      const socketService = {
        sendToUsers: jest.fn(),
        sendToUser: jest.fn(),
        sendToAdmins: jest.fn(),
        emitToRoom: jest.fn()
      } as any

      prisma.user.findMany.mockResolvedValue([{ id: 'admin-1' }] as any)
      prisma.machine.findUnique.mockResolvedValue({ userId: 'owner-1' } as any)

      // BackupEventManager
      const backupMgr = new BackupEventManager(socketService, prisma, 'backups')
      await backupMgr.handleEvent('create', { id: 'b1', vmId: 'vm-1' }, 'admin-1')
      expect(socketService.sendToUser).toHaveBeenCalledWith('admin-1', 'backups', 'create', expect.objectContaining({ status: 'success' }))
      expect(socketService.sendToUser).toHaveBeenCalledWith('owner-1', 'backups', 'create', expect.objectContaining({ status: 'success' }))
      await backupMgr.handleEvent('create', null as any) // handles missing payload

      // GoldenImageEventManager
      socketService.sendToUser.mockClear()
      const giMgr = new GoldenImageEventManager(socketService, prisma)
      await giMgr.handleEvent('update', { id: 'gi-1', progressPercent: 50 })
      expect(socketService.sendToUser).toHaveBeenCalledWith('admin-1', 'golden_images', 'update', expect.objectContaining({ status: 'success' }))
      await giMgr.handleEvent('delete', { id: 'gi-1' })

      // MigrationEventManager
      socketService.sendToUser.mockClear()
      const migMgr = new MigrationEventManager(socketService, prisma)
      await migMgr.handleEvent('update', { id: 'm1', vmId: 'vm-1', phase: 'copying' })
      expect(socketService.sendToUser).toHaveBeenCalledWith('admin-1', 'migrations', 'update', expect.any(Object))
      expect(socketService.sendToUser).toHaveBeenCalledWith('owner-1', 'migrations', 'update', expect.any(Object))

      // PolicyEventManager
      socketService.sendToUsers.mockClear()
      const polMgr = new PolicyEventManager(socketService, prisma)
      await polMgr.handleEvent('update', { roleId: 'r1' })
      expect(socketService.sendToUsers).toHaveBeenCalledWith(['admin-1'], 'policy', 'update', { data: { roleId: 'r1' } })

      // RecommendationsEventManager
      socketService.sendToUser.mockClear()
      const recMgr = new RecommendationsEventManager(socketService, prisma)
      await recMgr.handleEvent('update', { machineId: 'vm-1', count: 3 })
      expect(socketService.sendToUser).toHaveBeenCalledWith('admin-1', 'recommendations', 'update', expect.any(Object))
      expect(socketService.sendToUser).toHaveBeenCalledWith('owner-1', 'recommendations', 'update', expect.any(Object))
    })
  })

  describe('InstallResetTracker', () => {
    afterEach(() => {
      clearInstallResetTracking('vm-loop')
      jest.restoreAllMocks()
    })

    it('ignores completed VMs and trips after 8 debounced resets during install', async () => {
      // Completed VM is ignored
      prisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-done', configuration: { setupComplete: true } } as any)
      await handleInstallReset(prisma, 'vm-done')
      expect(prisma.machine.update).not.toHaveBeenCalled()

      // Installing VM: 8 spaced resets -> force stop + mark error
      prisma.machine.findUnique.mockResolvedValue({ id: 'vm-loop', configuration: { setupComplete: false } } as any)
      prisma.machine.update.mockResolvedValue({ id: 'vm-loop', status: 'error' } as any)

      let fakeNow = 1_000_000
      jest.spyOn(Date, 'now').mockImplementation(() => fakeNow)

      // Rapid duplicate within 3s debounce does not count
      await handleInstallReset(prisma, 'vm-loop')
      fakeNow += 500
      await handleInstallReset(prisma, 'vm-loop')
      expect(prisma.machine.update).not.toHaveBeenCalled()

      // 7 more spaced resets -> hits MAX_INSTALL_RESETS (8)
      for (let i = 0; i < 7; i++) {
        fakeNow += 5_000
        await handleInstallReset(prisma, 'vm-loop')
      }
      expect(prisma.machine.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'vm-loop' },
        data: expect.objectContaining({ status: 'error' })
      }))
    })
  })

  describe('DepartmentMembershipService, PolicyAuditService & PoolReconcileService', () => {
    it('manages department memberships with validation', async () => {
      const svc = new DepartmentMembershipService(prisma)

      prisma.departmentMembership.findMany.mockResolvedValueOnce([{ id: 'm1' }] as any)
      expect(await svc.list('d1')).toEqual([{ id: 'm1' }])

      prisma.department.findUnique.mockResolvedValueOnce(null)
      await expect(svc.setMember('missing', 'u1', DepartmentRole.MANAGER)).rejects.toThrow(/Department not found/)

      prisma.department.findUnique.mockResolvedValueOnce({ id: 'd1' } as any)
      prisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', deleted: true } as any)
      await expect(svc.setMember('d1', 'u1', DepartmentRole.MANAGER)).rejects.toThrow(/User not found/)

      prisma.department.findUnique.mockResolvedValueOnce({ id: 'd1' } as any)
      prisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', deleted: false } as any)
      prisma.departmentMembership.upsert.mockResolvedValueOnce({ id: 'dm-1', role: DepartmentRole.MANAGER } as any)
      expect(await svc.setMember('d1', 'u1', DepartmentRole.MANAGER)).toEqual({ id: 'dm-1', role: DepartmentRole.MANAGER })

      prisma.departmentMembership.deleteMany.mockResolvedValueOnce({ count: 1 })
      expect(await svc.removeMember('d1', 'u1')).toBe(true)

      prisma.departmentMembership.findMany.mockResolvedValueOnce([{ departmentId: 'd1' }, { departmentId: 'd2' }] as any)
      expect(await svc.departmentIdsForUser('u1')).toEqual(['d1', 'd2'])

      prisma.departmentMembership.findUnique.mockResolvedValueOnce({ role: DepartmentRole.MANAGER } as any)
      expect(await svc.isManager('u1', 'd1')).toBe(true)
    })

    it('records and lists policy audit entries without failing caller on DB errors', async () => {
      const svc = new PolicyAuditService(prisma)
      prisma.policyAuditLog.create.mockResolvedValueOnce({} as any)
      await svc.record({ actorId: 'u1', action: 'role.create', targetType: 'role', targetId: 'r1', summary: 'Created role' })
      expect(prisma.policyAuditLog.create).toHaveBeenCalled()

      prisma.policyAuditLog.create.mockRejectedValueOnce(new Error('DB err'))
      await expect(svc.record({ action: 'role.delete', targetType: 'role', summary: 'fail' })).resolves.toBeUndefined()

      prisma.policyAuditLog.findMany.mockResolvedValueOnce([])
      await svc.list(9999)
      expect(prisma.policyAuditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 500 }))
    })

    it('reconciles crashed rebuilding and stale starting pool machines on startup', async () => {
      prisma.machine.updateMany
        .mockResolvedValueOnce({ count: 2 })
        .mockResolvedValueOnce({ count: 1 })
      prisma.machine.count.mockResolvedValueOnce(2)

      await reconcilePoolStatusesOnStartup(prisma, { startingTtlMs: 60_000 })
      expect(prisma.machine.updateMany).toHaveBeenCalledTimes(2)
      expect(prisma.machine.count).toHaveBeenCalledTimes(1)
    })
  })

  describe('BackgroundTaskService', () => {
    it('executes tasks, retries transient errors, invokes onError on exhaustion, and reports status', async () => {
      const eventManager = { dispatchEvent: jest.fn().mockResolvedValue(undefined) } as any
      const svc = new BackgroundTaskService(prisma, eventManager)

      let attempts = 0
      await svc.executeTask({
        id: 'task-ok',
        name: 'retry-test',
        execute: async () => {
          attempts++
          if (attempts < 2) throw new Error('transient')
        },
        retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1, maxBackoffMs: 5 }
      })
      expect(attempts).toBe(2)

      const onError = jest.fn().mockResolvedValue(undefined)
      await svc.executeTask({
        id: 'task-fail',
        name: 'always-fail',
        execute: async () => { throw new Error('permanent') },
        onError,
        retryPolicy: { maxRetries: 1, backoffMs: 1, backoffMultiplier: 1, maxBackoffMs: 5 }
      })
      expect(onError).toHaveBeenCalledWith(expect.any(Error))
    })
  })

  describe('TemplateEngine', () => {
    it('interpolates values, applies defaults, validates required/undefined vars, and redacts passwords', () => {
      const engine = new TemplateEngine()
      const defs: any[] = [
        { name: 'HOST', type: 'string', required: true },
        { name: 'PORT', type: 'number', required: false, default: 8080 },
        { name: 'PASS', type: 'password', required: true }
      ]

      expect(engine.interpolate('http://${{ inputs.HOST }}:${{ inputs.PORT }} ${{ inputs.FLAGS }} ${{ inputs.META }}', {
        HOST: 'box',
        FLAGS: ['a', 'b'],
        META: { k: 1 }
      }, defs)).toBe('http://box:8080 a,b {"k":1}')

      expect(() => engine.interpolate('${{ inputs.HOST }}', {}, defs)).toThrow(/Missing required input/)
      expect(() => engine.validateRequiredInputs(defs, { HOST: 'box', PASS: '' })).toThrow(/Missing required inputs: PASS/)
      expect(engine.extractTemplateVariables('${{ inputs.A }} and ${{ inputs.B }} and ${{ inputs.A }}')).toEqual(['A', 'B'])
      expect(() => engine.validateTemplateVariables('${{ inputs.UNKNOWN }}', defs)).toThrow(/undefined input variables: UNKNOWN/)
      expect(engine.sanitizeForLogging({ HOST: 'box', PASS: 'secret123' }, defs)).toEqual({ HOST: 'box', PASS: '***' })
    })
  })
})
