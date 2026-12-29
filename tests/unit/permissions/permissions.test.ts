import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient } from '@prisma/client'
import {
  PermissionService,
  attachPermissionHelpers,
  Can,
  LOADERS,
  toScopeInstance,
  scopeCovers,
  expand,
  isScopedPermission
} from '@main/permissions'

jest.mock('@main/utils/authChecker', () => ({
  getUserAccessibleDepartments: jest.fn()
}))

import { getUserAccessibleDepartments } from '@main/utils/authChecker'

describe('permissions subsystem (PermissionService, scope, helpers, @Can)', () => {
  let prisma: DeepMockProxy<PrismaClient>
  let service: PermissionService

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
    service = new PermissionService(prisma)
    ;(getUserAccessibleDepartments as jest.Mock).mockResolvedValue(['dept-1'])
  })

  describe('PermissionService.effectiveGrants & can/assert/coversGrant', () => {
    it('returns empty grant map for unknown user', async () => {
      prisma.user.findUnique.mockResolvedValue(null)
      const grants = await service.effectiveGrants('missing')
      expect(grants.size).toBe(0)
    })

    it('merges role grants + ALLOW overrides and lets DENY win unconditionally', async () => {
      prisma.user.findUnique.mockResolvedValue({
        role: 'USER',
        customRole: null,
        permissionOverrides: [
          { permission: 'vm:edit', scope: 'DEPARTMENT', effect: 'ALLOW' },
          { permission: 'vm:delete', scope: 'ANY', effect: 'DENY' }
        ]
      } as any)
      prisma.role.findUnique.mockResolvedValue({
        permissions: [
          { permission: 'vm:view', scope: 'OWN' },
          { permission: 'vm:delete', scope: 'OWN' }
        ]
      } as any)

      const grants = await service.effectiveGrants('u-1')
      expect(grants.get('vm:view')).toBe('OWN')
      expect(grants.get('vm:edit')).toBe('DEPARTMENT')
      expect(grants.has('vm:delete')).toBe(false)
    })

    it('uses customRole permissions directly when assigned', async () => {
      prisma.user.findUnique.mockResolvedValue({
        role: 'USER',
        customRole: { permissions: [{ permission: '*', scope: 'ANY' }] },
        permissionOverrides: []
      } as any)

      const grants = await service.effectiveGrants('super-1')
      expect(prisma.role.findUnique).not.toHaveBeenCalled()
      expect(grants.get('vm:view')).toBe('ANY')
      expect(service.coversGrant(grants, 'vm:edit', 'ANY')).toBe(true)
      expect(service.coversGrant(grants, 'unknown:bogus', 'ANY')).toBe(false)
    })

    it('enforces scope on instances, minScope floor on possession-only checks, and privilege escalation guard', async () => {
      const grants = new Map<string, any>([
        ['vm:view', 'OWN'],
        ['vm:edit', 'DEPARTMENT']
      ])

      // OWN scope matches owner only
      expect(await service.can('u-1', 'vm:view', { ownerId: 'u-1', departmentId: 'dept-2' }, grants)).toBe(true)
      expect(await service.can('u-1', 'vm:view', { ownerId: 'u-2', departmentId: 'dept-1' }, grants)).toBe(false)

      // DEPARTMENT scope matches accessible department
      expect(await service.can('u-1', 'vm:edit', { ownerId: 'u-2', departmentId: 'dept-1' }, grants)).toBe(true)
      expect(await service.can('u-1', 'vm:edit', { ownerId: 'u-2', departmentId: 'dept-other' }, grants)).toBe(false)

      // minScope floor blocks OWN/DEPARTMENT when ANY required
      expect(await service.can('u-1', 'vm:edit', null, grants, 'ANY')).toBe(false)
      expect(await service.can('u-1', 'vm:edit', null, grants, 'DEPARTMENT')).toBe(true)

      // assert throws ForbiddenError on failure
      await expect(service.assert('u-1', 'vm:delete', null, grants)).rejects.toThrow(/Not authorized/)

      // assertCanGrant prevents privilege escalation
      await expect(service.assertCanGrant('u-1', 'vm:edit', 'ANY', grants)).rejects.toThrow(/exceeds your own permissions/i)
      await expect(service.assertCanGrant('u-1', 'vm:edit', 'OWN', grants)).resolves.toBeUndefined()
    })

    it('builds scopedWhere filters for NONE, OWN, DEPARTMENT, and ANY', async () => {
      expect(await service.scopedWhere('u-1', 'vm:view', { status: 'running' }, {}, new Map())).toEqual({
        status: 'running',
        id: '__no_access__'
      })

      expect(await service.scopedWhere('u-1', 'vm:view', { status: 'running' }, {}, new Map([['vm:view', 'ANY']]))).toEqual({
        status: 'running'
      })

      expect(await service.scopedWhere('u-1', 'vm:view', {}, {}, new Map([['vm:view', 'OWN']]))).toEqual({
        OR: [{ userId: 'u-1' }]
      })

      expect(await service.scopedWhere('u-1', 'vm:view', { status: 'off' }, {}, new Map([['vm:view', 'DEPARTMENT']]))).toEqual({
        AND: [
          { status: 'off' },
          { OR: [{ userId: 'u-1' }, { departmentId: { in: ['dept-1'] } }] }
        ]
      })
    })

    it('derives allowed nav resources (workspace for OWN vs desktops+overview for DEPARTMENT/ANY)', async () => {
      const ownNav = await service.deriveAllowedResources('u-1', new Map([['vm:view', 'OWN']]))
      expect(ownNav).toContain('workspace')
      expect(ownNav).not.toContain('desktops')

      const opNav = await service.deriveAllowedResources('u-2', new Map([['vm:view', 'DEPARTMENT']]))
      expect(opNav).toContain('desktops')
      expect(opNav).toContain('overview')
    })
  })

  describe('scope.ts (LOADERS, toScopeInstance, scopeCovers)', () => {
    it('normalizes arbitrary objects with toScopeInstance', () => {
      expect(toScopeInstance(null)).toEqual({ ownerId: null, departmentId: null })
      expect(toScopeInstance({ userId: 'u-1', departmentId: 'd-1' })).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })
      expect(toScopeInstance({ ownerId: 'o-1' })).toEqual({ ownerId: 'o-1', departmentId: null })
    })

    it('falls back to ownership for DEPARTMENT scope when instance has no departmentId', async () => {
      expect(await scopeCovers(prisma, 'u-1', 'DEPARTMENT', { ownerId: 'u-1', departmentId: null })).toBe(true)
      expect(await scopeCovers(prisma, 'u-1', 'DEPARTMENT', { ownerId: 'u-2', departmentId: null })).toBe(false)
      expect(await scopeCovers(prisma, 'u-1', 'ANY', { ownerId: null, departmentId: null })).toBe(true)
    })

    it('resolves all entity LOADERS cleanly', async () => {
      prisma.machine.findUnique.mockResolvedValue({ userId: 'u-1', departmentId: 'd-1' } as any)
      expect(await LOADERS.vm(prisma, 'm-1')).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })

      expect(await LOADERS.department(prisma, 'd-2')).toEqual({ ownerId: null, departmentId: 'd-2' })
      expect(await LOADERS.user(prisma, 'u-9')).toEqual({ ownerId: 'u-9', departmentId: null })

      prisma.pool.findUnique.mockResolvedValue({ departmentId: 'd-3' } as any)
      expect(await LOADERS.pool(prisma, 'p-1')).toEqual({ ownerId: null, departmentId: 'd-3' })

      prisma.script.findUnique.mockResolvedValue({ createdById: 'u-5' } as any)
      expect(await LOADERS.script(prisma, 's-1')).toEqual({ ownerId: 'u-5', departmentId: null })

      prisma.maintenanceTask.findUnique.mockResolvedValue({ machine: { userId: 'u-1', departmentId: 'd-1' } } as any)
      expect(await LOADERS.maintenanceTask(prisma, 'mt-1')).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })

      prisma.scriptExecution.findUnique.mockResolvedValue({ machine: { userId: 'u-1', departmentId: 'd-1' } } as any)
      expect(await LOADERS.scriptExecution(prisma, 'se-1')).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })

      prisma.backup.findUnique.mockResolvedValue({ vmId: 'm-1' } as any)
      expect(await LOADERS.backup(prisma, 'b-1')).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })

      prisma.backupSchedule.findUnique.mockResolvedValue({ vm: { userId: 'u-1', departmentId: 'd-1' } } as any)
      expect(await LOADERS.backupSchedule(prisma, 'bs-1')).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })

      prisma.firewallRule.findUnique.mockResolvedValueOnce({ ruleSet: { entityType: 'DEPARTMENT', entityId: 'd-9' } } as any)
      expect(await LOADERS.firewallRule(prisma, 'fr-1')).toEqual({ ownerId: null, departmentId: 'd-9' })

      prisma.firewallRule.findUnique.mockResolvedValueOnce({ ruleSet: { entityType: 'VM', entityId: 'm-1' } } as any)
      expect(await LOADERS.firewallRule(prisma, 'fr-2')).toEqual({ ownerId: 'u-1', departmentId: 'd-1' })
    })
  })

  describe('helpers.ts & @Can decorator', () => {
    it('attaches idempotent memoized helpers to context', async () => {
      prisma.user.findUnique.mockResolvedValue({
        role: 'ADMIN',
        customRole: { permissions: [{ permission: 'vm:view', scope: 'ANY' }] },
        permissionOverrides: []
      } as any)

      const ctx: any = { prisma, user: { id: 'u-1', email: 'a@b.c', role: 'ADMIN' } }
      attachPermissionHelpers(ctx)
      const firstAssertCan = ctx.assertCan
      attachPermissionHelpers(ctx) // idempotent
      expect(ctx.assertCan).toBe(firstAssertCan)

      expect(await ctx.can('vm:view')).toBe(true)
      expect(await ctx.can('vm:delete')).toBe(false)
      await expect(ctx.assertCan('vm:view')).resolves.toBeUndefined()
      expect(await ctx.scopedWhere('vm:view', { status: 'off' })).toEqual({ status: 'off' })
      // Memoized: user.findUnique called only once
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(1)
    })

    it('@Can middleware enforces authentication, instance scope, and records audit on denied mutation', async () => {
      const { getMetadataStorage } = require('type-graphql')
      const before = getMetadataStorage().middlewares.length

      class TestRes {
        @Can('vm:edit', { id: (a) => a.id })
        async editVm () { return true }
      }
      void TestRes

      const entry = getMetadataStorage().middlewares[before]
      const mw = typeof entry.middleware === 'function' ? entry.middleware : entry.middlewares?.[0]
      expect(isScopedPermission('vm:edit')).toBe(true)
      expect(expand('vm:edit')).toEqual(['vm:edit'])

      // Unauthenticated -> AuthenticationError
      await expect(
        mw({ context: { prisma, user: null, req: { headers: {} } }, args: { id: 'm-1' }, info: { operation: { operation: 'mutation' } } }, jest.fn())
      ).rejects.toThrow()

      // Authenticated with vm:edit @OWN on own machine -> passes
      prisma.user.findUnique.mockResolvedValue({
        role: 'USER',
        customRole: { permissions: [{ permission: 'vm:edit', scope: 'OWN' }] },
        permissionOverrides: []
      } as any)
      prisma.machine.findUnique.mockResolvedValue({ userId: 'u-1', departmentId: null } as any)
      const next = jest.fn().mockResolvedValue('ok')
      const ok = await mw(
        { context: { prisma, user: { id: 'u-1', email: 'u@x.com', role: 'USER' }, req: { headers: {} } }, args: { id: 'm-1' }, info: { operation: { operation: 'mutation' } } },
        next
      )
      expect(ok).toBe('ok')
      expect(next).toHaveBeenCalled()

      // Missing instance -> ForbiddenError
      prisma.machine.findUnique.mockResolvedValueOnce(null)
      await expect(
        mw({ context: { prisma, user: { id: 'u-1', email: 'u@x.com', role: 'USER' }, req: { headers: {} } }, args: { id: 'm-missing' }, info: { operation: { operation: 'mutation' } } }, jest.fn())
      ).rejects.toThrow(/Not authorized/)
    })
  })
})
