import 'reflect-metadata'
import * as si from 'systeminformation'
import { mockPrisma } from '../../setup/jest.setup'
import { createAdminContext } from '../../setup/test-helpers'

import { AppSettingsResolver } from '@graphql/resolvers/AppSettingsResolver'
import { FeatureFlagResolver } from '@graphql/resolvers/FeatureFlagResolver'
import { DataVersionResolver } from '@graphql/resolvers/DataVersionResolver'
import { EventHistoryResolver } from '@graphql/resolvers/EventHistoryResolver'
import { AuditResolver } from '@graphql/resolvers/AuditResolver'
import { SystemResolver } from '@graphql/resolvers/system/resolver'
import allResolvers from '@graphql/resolvers'
import { SelfHealService } from '@services/SelfHealService'
import { GpuPoolManager } from '@services/gpu/GpuPoolManager'
import * as verifyAuditChainMod from '@main/audit/verifyAuditChain'

describe('Admin, Settings, Audit, EventHistory & System Resolvers', () => {
  let ctx: any

  beforeEach(() => {
    jest.clearAllMocks()
    ctx = createAdminContext()
    ctx.scopedWhere = jest.fn().mockResolvedValue({})
    ctx.permissionGrants = jest.fn().mockResolvedValue(new Map([['audit:view', 'ANY'], ['audit:verify', 'ANY']]))
    ctx.audit = { record: jest.fn().mockResolvedValue(undefined) }
  })

  it('resolvers/index.ts exports the full resolver tuple', () => {
    expect(Array.isArray(allResolvers)).toBe(true)
    expect(allResolvers.length).toBeGreaterThan(20)
  })

  describe('AppSettingsResolver', () => {
    const resolver = new AppSettingsResolver()
    const baseSettings = {
      id: 'default-settings',
      theme: 'dark',
      wallpaper: 'default.jpg',
      logoUrl: null,
      interfaceSize: 'normal',
      brandName: 'Infinibay',
      themePreset: null,
      accentColor: null,
      accent2Color: null,
      accent3Color: null,
      createdAt: new Date(),
      updatedAt: new Date()
    }

    it('gets and updates app settings with audit logging', async () => {
      mockPrisma.appSettings.upsert.mockResolvedValueOnce(baseSettings as any)
      const got = await resolver.getAppSettings(ctx)
      expect(got.theme).toBe('dark')

      mockPrisma.appSettings.upsert.mockResolvedValueOnce({ ...baseSettings, theme: 'light', brandName: 'Acme' } as any)
      mockPrisma.appSettings.update.mockResolvedValueOnce({ ...baseSettings, theme: 'light', brandName: 'Acme' } as any)
      const updated = await resolver.updateAppSettings({ theme: 'light', brandName: 'Acme' } as any, ctx)
      expect(updated.theme).toBe('light')
      expect(ctx.audit.record).toHaveBeenCalled()
    })
  })

  describe('FeatureFlagResolver', () => {
    const resolver = new FeatureFlagResolver()

    it('lists feature flags, toggles known flag, and rejects unknown flag with UserInputError', async () => {
      mockPrisma.featureFlag.findMany.mockResolvedValueOnce([])
      const flags = await resolver.featureFlags(ctx)
      expect(flags.length).toBeGreaterThan(0)

      const firstKey = flags[0].key
      mockPrisma.featureFlag.upsert.mockResolvedValueOnce({ key: firstKey, enabled: true, updatedAt: new Date(), updatedById: ctx.user.id } as any)
      const set = await resolver.setFeatureFlag(firstKey, true, ctx)
      expect(set.key).toBe(firstKey)
      expect(set.enabled).toBe(true)

      await expect(resolver.setFeatureFlag('nonexistent_flag_key', true, ctx)).rejects.toThrow()
    })
  })

  describe('DataVersionResolver', () => {
    const resolver = new DataVersionResolver()

    it('aggregates entity counts and max updatedAt, and falls back gracefully on DB error', async () => {
      const now = new Date()
      mockPrisma.machine.aggregate.mockResolvedValueOnce({ _count: { id: 4 }, _max: { updatedAt: now } } as any)
      mockPrisma.department.aggregate.mockResolvedValueOnce({ _count: { id: 2 }, _max: { updatedAt: now } } as any)
      mockPrisma.application.aggregate.mockResolvedValueOnce({ _count: { id: 5 }, _max: { updatedAt: now } } as any)
      mockPrisma.user.aggregate.mockResolvedValueOnce({ _count: { id: 3 }, _max: { updatedAt: now } } as any)
      mockPrisma.appSettings.aggregate.mockResolvedValueOnce({ _count: { id: 1 }, _max: { updatedAt: now } } as any)

      const versions = await resolver.dataVersions(ctx)
      expect(versions.vms.count).toBe(4)
      expect(versions.departments.count).toBe(2)

      mockPrisma.machine.aggregate.mockRejectedValueOnce(new Error('DB err'))
      const fallback = await resolver.dataVersions(ctx)
      expect(fallback.vms.count).toBe(0)
    })
  })

  describe('EventHistoryResolver', () => {
    const resolver = new EventHistoryResolver()

    it('merges recent activity from multiple tables and sorts newest-first', async () => {
      const t1 = new Date('2026-01-01T10:00:00Z')
      const t2 = new Date('2026-01-01T12:00:00Z')
      mockPrisma.systemEvent.findMany.mockResolvedValueOnce([
        { id: 'se-1', eventType: 'boot', severity: 'INFO', message: 'VM started', timestamp: t1, machine: { name: 'VM1' } }
      ] as any)
      mockPrisma.machineInstallLog.findMany.mockResolvedValueOnce([
        { id: 'il-1', phase: 'qemu_start', level: 'info', source: 'host', message: 'Booting', createdAt: t2, machine: { name: 'VM1' } }
      ] as any)
      mockPrisma.agentEvent.findMany.mockResolvedValueOnce([])
      mockPrisma.scriptExecution.findMany.mockResolvedValueOnce([])
      mockPrisma.scriptAuditLog.findMany.mockResolvedValueOnce([])
      mockPrisma.backup.findMany.mockResolvedValueOnce([])
      mockPrisma.policyAuditLog.findMany.mockResolvedValueOnce([])
      mockPrisma.migrationJob.findMany.mockResolvedValueOnce([])
      mockPrisma.backgroundTaskLog.findMany.mockResolvedValueOnce([])
      mockPrisma.errorLog.findMany.mockResolvedValueOnce([])

      const events = await resolver.recentActivityEvents(ctx, 20, 'all')
      expect(events.length).toBeGreaterThanOrEqual(2)
      expect(new Date(events[0].timestamp).getTime()).toBeGreaterThanOrEqual(new Date(events[1].timestamp).getTime())
    })
  })

  describe('AuditResolver', () => {
    const resolver = new AuditResolver()

    it('queries auditEvents, auditEvent by id, and runs verifyAuditChain', async () => {
      const row = {
        id: 'ae-1',
        seq: BigInt(1),
        timestamp: new Date(),
        actorType: 'USER',
        actorId: 'u-1',
        actorEmail: 'admin@example.com',
        actorName: 'Admin',
        actorRole: 'ADMIN',
        action: 'vm.start',
        category: 'vm',
        resourceType: 'Machine',
        resourceId: 'm-1',
        resourceName: 'VM1',
        departmentId: null,
        status: 'SUCCESS',
        severity: 'INFO',
        summary: 'Started VM',
        changes: null,
        metadata: null,
        ipAddress: '127.0.0.1',
        userAgent: 'jest',
        requestId: 'req-1',
        errorCode: null,
        errorMessage: null,
        prevHash: null,
        eventHash: 'abc'
      }
      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([row] as any)
      mockPrisma.auditEvent.count.mockResolvedValueOnce(1)

      const page = await resolver.auditEvents(ctx, {}, undefined, 25)
      expect(page.items).toHaveLength(1)
      expect(page.totalCount).toBe(1)

      mockPrisma.auditEvent.findFirst.mockResolvedValueOnce(row as any)
      const single = await resolver.auditEvent(ctx, 'ae-1')
      expect(single?.id).toBe('ae-1')

      const verifySpy = jest.spyOn(verifyAuditChainMod, 'verifyAuditChain').mockResolvedValueOnce({
        ok: true, checkedRows: 10, firstSeq: '1', lastSeq: '10', firstBrokenSeq: null
      })
      const verified = await resolver.verifyAuditChain(ctx)
      expect(verified.ok).toBe(true)
      expect(verified.checkedRows).toBe(10)
      verifySpy.mockRestore()
    })
  })

  describe('SystemResolver', () => {
    const resolver = new SystemResolver()

    it('returns system resources, GPU pool telemetry, diagnostics, and runs self-heal fix', async () => {
      const cpuSpy = jest.spyOn(si, 'cpu').mockResolvedValueOnce({ cores: 16 } as any)
      const loadSpy = jest.spyOn(si, 'currentLoad').mockResolvedValueOnce({ currentLoad: 32.5 } as any)
      const memSpy = jest.spyOn(si, 'mem').mockResolvedValueOnce({ total: 32 * 1024 ** 3, available: 16 * 1024 ** 3 } as any)
      const fsSpy = jest.spyOn(si, 'fsSize').mockResolvedValueOnce([
        { mount: '/', size: 500 * 1024 ** 3, used: 100 * 1024 ** 3, available: 400 * 1024 ** 3 }
      ] as any)

      const res = await resolver.getSystemResources(ctx)
      expect(res.cpu.total).toBe(16)
      expect(res.cpu.available).toBe(15)
      expect(res.memory.total).toBe(32)
      expect(res.disk.total).toBe(500)
      cpuSpy.mockRestore()
      loadSpy.mockRestore()
      memSpy.mockRestore()
      fsSpy.mockRestore()

      const poolSpy = jest.spyOn(GpuPoolManager.prototype, 'getGpuTelemetry').mockResolvedValueOnce({
        enabled: true,
        driDir: '/dev/dri',
        maxVmsPerGpu: 4,
        totalGpus: 0,
        sharedReadyGpus: 0,
        totalVramMb: 0,
        usedVramMb: 0,
        totalUsableVramMb: 0,
        totalReservedMinVramMb: 0,
        totalBurstFreeVramMb: 0,
        totalActiveVms: 0,
        totalCapacityVms: 0,
        gpus: []
      } as any)
      const tel = await resolver.gpuPoolTelemetry(ctx)
      expect(tel).toBeDefined()
      poolSpy.mockRestore()

      const diagSpy = jest.spyOn(SelfHealService, 'runDiagnostics').mockResolvedValueOnce([])
      expect(await resolver.systemDiagnostics(ctx)).toEqual([])
      diagSpy.mockRestore()

      const fixSpy = jest.spyOn(SelfHealService, 'applyFix').mockResolvedValueOnce({
        success: true, message: 'done', fixedCount: 1
      })
      const fixRes = await resolver.runSelfHealFix('CLEANUP_STALE_NODES', null, ctx)
      expect(fixRes.success).toBe(true)
      fixSpy.mockRestore()
    })
  })
})
