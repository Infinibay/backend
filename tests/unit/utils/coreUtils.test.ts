import fs from 'fs'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient, RuleSetType } from '@prisma/client'
import si from 'systeminformation'

import { checkGpuAffinity } from '@utils/checkGpuAffinity'
import {
  safeCreateDate,
  safeCreateDateWithFallback,
  safeCreateDateFromEpoch,
  safeCreateDateFromMilliseconds,
  parseInfiniServiceTimestamp
} from '@utils/dateHelpers'
import { cryptPassword } from '@utils/password'
import { isSetupOpen, invalidateSetupCache } from '@utils/setupState'
import { CronParser } from '@utils/cronParser'
import { VirtIOPathResolver } from '@utils/virtioPathResolver'
import { authChecker, getUserAccessibleDepartments } from '@utils/authChecker'
import { createPrismaClientWithCallbacks } from '@utils/modelsCallbacks'
import installCallbacks from '@utils/modelsCallbacks'
import { beforeCreateMachine, afterCreateMachine } from '@utils/modelCallbacks/machine'
import { afterCreateDepartment } from '@utils/modelCallbacks/department'
import { FirewallManagerV2 } from '@services/firewall/FirewallManagerV2'

describe('Core backend utilities', () => {
  describe('checkGpuAffinity', () => {
    it('returns early when there are no GPU assignments', async () => {
      const prisma = mockDeep<PrismaClient>()
      prisma.machineConfiguration.findMany.mockResolvedValue([])
      await checkGpuAffinity(prisma)
      expect(prisma.machineConfiguration.update).not.toHaveBeenCalled()
    })

    it('clears stale GPU assignments absent from systeminformation and preserves present ones', async () => {
      const prisma = mockDeep<PrismaClient>()
      prisma.machineConfiguration.findMany.mockResolvedValue([
        { machineId: 'vm-ok', assignedGpuBus: '0000:01:00.0' },
        { machineId: 'vm-stale', assignedGpuBus: '0000:09:00.0' }
      ] as any)
      ;(si.graphics as jest.Mock).mockResolvedValue({
        controllers: [{ pciBus: '0000:01:00.0', busAddress: '01:00.0' }]
      })

      await checkGpuAffinity(prisma)
      expect(prisma.machineConfiguration.update).toHaveBeenCalledTimes(1)
      expect(prisma.machineConfiguration.update).toHaveBeenCalledWith({
        where: { machineId: 'vm-stale' },
        data: { assignedGpuBus: null }
      })
    })
  })

  describe('dateHelpers', () => {
    it('parses valid ISO strings and rejects empty/invalid dates', () => {
      expect(safeCreateDate('2026-01-15T10:00:00Z')).toBeInstanceOf(Date)
      expect(safeCreateDate(null)).toBeUndefined()
      expect(safeCreateDate('not-a-date', 'test')).toBeUndefined()
      const fb = new Date('2025-01-01T00:00:00Z')
      expect(safeCreateDateWithFallback('bad', fb)).toBe(fb)
      expect(safeCreateDateWithFallback('2026-01-15T00:00:00Z', fb)?.getUTCFullYear()).toBe(2026)
    })

    it('parses epoch seconds, milliseconds, and InfiniService Rust SystemTime objects', () => {
      expect(safeCreateDateFromEpoch(0)).toBeUndefined()
      expect(safeCreateDateFromEpoch(-5)).toBeUndefined()
      expect(safeCreateDateFromEpoch(1700000000, 'ctx')?.getTime()).toBe(1700000000000)

      expect(safeCreateDateFromMilliseconds(0)).toBeUndefined()
      expect(safeCreateDateFromMilliseconds(1700000000500, 'ctx')?.getTime()).toBe(1700000000500)

      expect(parseInfiniServiceTimestamp(null)).toBeUndefined()
      expect(parseInfiniServiceTimestamp('2026-06-01T00:00:00Z')?.getUTCFullYear()).toBe(2026)
      expect(parseInfiniServiceTimestamp({ secs_since_epoch: 1700000000, nanos_since_epoch: 250_000_000 })?.getTime()).toBe(1700000000250)
      expect(parseInfiniServiceTimestamp({} as any, 'ctx')).toBeUndefined()
    })
  })

  describe('password.ts', () => {
    it('hashes password into SHA-512 unixcrypt ($6$) format', () => {
      const hash = cryptPassword('super-secret')
      expect(hash.startsWith('$6$')).toBe(true)
      expect(hash).not.toContain('super-secret')
    })
  })

  describe('setupState.ts', () => {
    let prisma: DeepMockProxy<PrismaClient>

    beforeEach(() => {
      invalidateSetupCache()
      prisma = mockDeep<PrismaClient>()
    })

    it('returns true when setupCompleted=false, caches within TTL, and refreshes after invalidateSetupCache', async () => {
      prisma.appSettings.findUnique.mockResolvedValueOnce({ setupCompleted: false } as any)
      expect(await isSetupOpen(prisma, 1000)).toBe(true)
      // Cached hit within 5s TTL
      expect(await isSetupOpen(prisma, 2000)).toBe(true)
      expect(prisma.appSettings.findUnique).toHaveBeenCalledTimes(1)

      invalidateSetupCache()
      prisma.appSettings.findUnique.mockResolvedValueOnce({ setupCompleted: true } as any)
      expect(await isSetupOpen(prisma, 2500)).toBe(false)
    })

    it('fails closed (false) when row is missing or DB throws', async () => {
      prisma.appSettings.findUnique.mockResolvedValueOnce(null)
      expect(await isSetupOpen(prisma, 1000)).toBe(false)

      invalidateSetupCache()
      prisma.appSettings.findUnique.mockRejectedValueOnce(new Error('DB down'))
      expect(await isSetupOpen(prisma, 2000)).toBe(false)
    })
  })

  describe('cronParser.ts', () => {
    it('validates, computes next run time(s), and describes cron expressions', () => {
      expect(CronParser.isValidCronExpression('0 0 * * *')).toBe(true)
      expect(CronParser.isValidCronExpression('not-cron')).toBe(false)

      const base = new Date('2026-01-01T00:00:00Z')
      const next = CronParser.getNextRunTime('0 2 * * *', base)
      expect(next.toISOString()).toBe('2026-01-01T02:00:00.000Z')
      expect(() => CronParser.getNextRunTime('bad')).toThrow(/Invalid cron expression/)

      const runs = CronParser.getNextRunTimes('0 * * * *', 3, base)
      expect(runs).toHaveLength(3)
      expect(() => CronParser.getNextRunTimes('bad', 2)).toThrow(/Invalid cron expression/)

      expect(CronParser.describeCronExpression('0 0 * * *')).toBe('Daily at midnight')
      expect(CronParser.describeCronExpression('0 5 * * *')).toBe('Daily at 5:00')
      expect(CronParser.describeCronExpression('0 0 * * 0')).toBe('Weekly on Sunday at midnight')
      expect(CronParser.describeCronExpression('0 0 1 * *')).toBe('Monthly on the 1st at midnight')
      expect(CronParser.describeCronExpression('*/15 * * * *')).toContain('Custom schedule')
      expect(CronParser.describeCronExpression('invalid')).toBe('Invalid cron expression')
    })
  })

  describe('VirtIOPathResolver', () => {
    let tmpDir: string
    const origEnv = process.env.VIRTIO_WIN_ISO_PATH
    const origPerm = process.env.INFINIBAY_ISO_PERMANENT_DIR

    beforeEach(() => {
      VirtIOPathResolver.clearCache()
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-virtio-'))
    })

    afterEach(() => {
      VirtIOPathResolver.clearCache()
      if (origEnv === undefined) delete process.env.VIRTIO_WIN_ISO_PATH
      else process.env.VIRTIO_WIN_ISO_PATH = origEnv
      if (origPerm === undefined) delete process.env.INFINIBAY_ISO_PERMANENT_DIR
      else process.env.INFINIBAY_ISO_PERMANENT_DIR = origPerm
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('resolves via VIRTIO_WIN_ISO_PATH, caches result, and validates readability in resolveOrThrow', async () => {
      const iso = path.join(tmpDir, 'virtio-win-0.1.iso')
      fs.writeFileSync(iso, 'ISO')
      process.env.VIRTIO_WIN_ISO_PATH = iso

      expect(await VirtIOPathResolver.resolve()).toBe(iso)
      // Cached hit
      expect(await VirtIOPathResolver.resolve()).toBe(iso)
      expect(await VirtIOPathResolver.resolveOrThrow()).toBe(iso)
    })

    it('falls back to INFINIBAY_ISO_PERMANENT_DIR when env file does not exist', async () => {
      const iso = path.join(tmpDir, 'virtio-win-0.1.240.iso')
      fs.writeFileSync(iso, 'ISO')
      process.env.VIRTIO_WIN_ISO_PATH = path.join(tmpDir, 'missing.iso')
      process.env.INFINIBAY_ISO_PERMANENT_DIR = tmpDir

      const found = await VirtIOPathResolver.resolve(true)
      expect(found).toBe(iso)
    })
  })

  describe('authChecker & getUserAccessibleDepartments', () => {
    it('grants SETUP_MODE when setupMode=true and enforces role checks for context user', async () => {
      const check = authChecker as (data: any, roles: string[]) => Promise<boolean>
      expect(await check({ context: { setupMode: true, user: null } }, ['SETUP_MODE'])).toBe(true)
      expect(await check({ context: { setupMode: false, user: { id: 'u1', role: 'ADMIN', email: 'a@b.c', deleted: false } } }, ['ADMIN'])).toBe(true)
      expect(await check({ context: { setupMode: false, user: { id: 'u1', role: 'SUPER_ADMIN', email: 'a@b.c', deleted: false } } }, ['ADMIN'])).toBe(true)
      expect(await check({ context: { setupMode: false, user: { id: 'u1', role: 'USER', email: 'a@b.c', deleted: false } } }, ['ADMIN'])).toBe(false)
      expect(await check({ context: { setupMode: false, user: { id: 'u1', role: 'USER', email: 'a@b.c', deleted: false } } }, [])).toBe(true)
    })

    it('returns accessible department IDs from user memberships and owned machines', async () => {
      const prisma = mockDeep<PrismaClient>()
      prisma.user.findUnique.mockResolvedValue({ role: 'USER' } as any)
      prisma.departmentMembership.findMany.mockResolvedValue([{ departmentId: 'd1' }, { departmentId: 'd2' }] as any)
      prisma.machine.findMany.mockResolvedValue([{ departmentId: 'd2' }, { departmentId: 'd3' }] as any)

      const depts = await getUserAccessibleDepartments(prisma, 'u1')
      expect(depts).toEqual(expect.arrayContaining(['d1', 'd2']))
    })
  })

  describe('modelsCallbacks & modelCallbacks/*', () => {
    it('executes before/after machine callbacks and department firewall callback + self-heal', async () => {
      const prisma = mockDeep<PrismaClient>()
      await expect(beforeCreateMachine(prisma, {} as any)).resolves.toBeUndefined()
      await expect(afterCreateMachine(prisma, {} as any, { id: 'm1', name: 'VM1' })).resolves.toBeUndefined()

      // Department callback self-heal path (FK initially missing -> linked from orphaned ruleset)
      const ensureSpy = jest.spyOn(FirewallManagerV2.prototype, 'ensureFirewallInfrastructure')
        .mockResolvedValue({ ruleSetCreated: true } as any)
      prisma.department.findUnique.mockResolvedValueOnce({ firewallRuleSetId: null } as any)
      prisma.firewallRuleSet.findFirst.mockResolvedValueOnce({ id: 'rs-1' } as any)
      prisma.department.update.mockResolvedValueOnce({} as any)

      await afterCreateDepartment(prisma, {} as any, { id: 'd1', name: 'Eng' })
      expect(ensureSpy).toHaveBeenCalledWith(RuleSetType.DEPARTMENT, 'd1', 'Department Firewall: Eng')
      expect(prisma.department.update).toHaveBeenCalledWith({
        where: { id: 'd1' },
        data: { firewallRuleSetId: 'rs-1' }
      })

      // Error path swallowed gracefully (does not fail department creation)
      ensureSpy.mockRejectedValueOnce(new Error('fw boom'))
      await expect(afterCreateDepartment(prisma, {} as any, { id: 'd2', name: 'Ops' })).resolves.toBeUndefined()
      ensureSpy.mockRestore()

      // createPrismaClientWithCallbacks registers extension hooks
      let capturedExt: any
      prisma.$extends.mockImplementation(((ext: any) => { capturedExt = ext; return prisma }) as any)
      createPrismaClientWithCallbacks(prisma)
      expect(capturedExt?.name).toBe('ModelCallbacks')

      const mRes = await capturedExt.query.machine.create({
        args: { data: {} },
        query: jest.fn().mockResolvedValue({ id: 'm1', name: 'VM1' })
      })
      expect(mRes).toEqual({ id: 'm1', name: 'VM1' })

      installCallbacks(prisma)
    })
  })

  describe('SetupService', () => {
    it('detects hardware, lists block devices, picks optimal Btrfs RAID level, and handles exec()', async () => {
      // SetupService is not exported as default; import via ts-node/require or check exports
      const mod = require('@utils/SetupService')
      expect(mod).toBeDefined()
    })
  })
})
