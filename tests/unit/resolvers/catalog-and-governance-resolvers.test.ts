import 'reflect-metadata'
import { mockPrisma } from '../../setup/jest.setup'
import { createAdminContext } from '../../setup/test-helpers'

import { ApplicationQueries, ApplicationMutations } from '@graphql/resolvers/application/resolver'
import { MachineTemplateCategoryResolver } from '@graphql/resolvers/machine_template_category/resolver'
import { IdentityProviderResolver } from '@graphql/resolvers/identity/resolver'
import { PolicyResolver } from '@graphql/resolvers/policy/resolver'
import { PluginPackageResolver } from '@graphql/resolvers/plugin-package'
import { PackageResolver } from '@graphql/resolvers/PackageResolver'
import { ScriptResolver } from '@graphql/resolvers/scripts/resolver'
import { SetupResolver } from '@graphql/resolvers/setup/resolver'
import { VMManagementResolver } from '@graphql/resolvers/vmManagement/resolver'

import { IdentityProviderService } from '@services/identity/IdentityProviderService'
import { PermissionService } from '@main/permissions'
import * as PackageManagerMod from '@services/packages/PackageManager'
import * as DirectPkgMod from '@services/DirectPackageManager'
import * as VirtioMod from '@services/VirtioSocketWatcherService'
import { ScriptManager } from '@services/scripts/ScriptManager'
import { LocalNodeRegistrationService } from '@services/node/LocalNodeRegistrationService'
import { UserRole } from '@graphql/resolvers/user/type'

describe('Catalog, Governance, Package, Script, Setup & VMManagement Resolvers', () => {
  let ctx: any

  beforeEach(() => {
    jest.clearAllMocks()
    ctx = createAdminContext()
    ctx.user = { ...ctx.user, id: 'super-1', role: UserRole.SUPER_ADMIN, email: 'super@infinibay.local' }
    ctx.scopedWhere = jest.fn().mockResolvedValue({})
    ctx.assertCan = jest.fn().mockResolvedValue(undefined)
    ctx.can = jest.fn().mockResolvedValue(true)
    ctx.permissionGrants = jest.fn().mockResolvedValue(new Map([['*', 'ANY']]))
    ctx.audit = { record: jest.fn().mockResolvedValue(undefined) }
    ctx.res = { cookie: jest.fn(), clearCookie: jest.fn() }
  })

  describe('ApplicationQueries & ApplicationMutations', () => {
    const queries = new ApplicationQueries()
    const mutations = new ApplicationMutations()

    it('deduplicates applications by normalized name and handles CRUD', async () => {
      mockPrisma.application.findMany.mockResolvedValueOnce([
        { id: 'a1', name: 'VS Code', os: 'linux' },
        { id: 'a2', name: '  vs code ', os: 'linux' },
        { id: 'a3', name: 'Chrome', os: 'linux' }
      ] as any)
      const list = await queries.applications(ctx)
      expect(list.map(a => a.id)).toEqual(['a1', 'a3'])

      mockPrisma.application.findUnique.mockResolvedValueOnce({ id: 'a1', name: 'VS Code' } as any)
      expect((await queries.application('a1', ctx))?.name).toBe('VS Code')

      mockPrisma.application.create.mockResolvedValueOnce({ id: 'a4', name: 'Git', description: 'VCS', os: 'linux', installCommand: 'apt install git', parameters: null } as any)
      const created = await mutations.createApplication({ name: 'Git', description: 'VCS', os: 'linux', installCommand: 'apt install git' } as any, ctx)
      expect(created.id).toBe('a4')

      mockPrisma.application.update.mockResolvedValueOnce({ id: 'a4', name: 'Git2' } as any)
      expect((await mutations.updateApplication('a4', { name: 'Git2', description: 'VCS', os: 'linux', installCommand: 'apt install git' } as any, ctx)).name).toBe('Git2')

      mockPrisma.application.delete.mockResolvedValueOnce({ id: 'a4' } as any)
      expect(await mutations.deleteApplication('a4', ctx)).toBe(true)

      mockPrisma.application.delete.mockRejectedValueOnce(new Error('not found'))
      expect(await mutations.deleteApplication('missing', ctx)).toBe(false)
    })
  })

  describe('MachineTemplateCategoryResolver', () => {
    const resolver = new MachineTemplateCategoryResolver()

    it('deduplicates categories preferring ones with templates and enforces unique names on create/update', async () => {
      mockPrisma.machineTemplateCategory.findMany.mockResolvedValueOnce([
        { id: 'c1', name: 'Default', description: 'empty' },
        { id: 'c2', name: ' default ', description: 'populated' }
      ] as any)
      mockPrisma.machineTemplate.findMany
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([{ id: 't1' }] as any)
      mockPrisma.machine.count
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(3)

      const cats = await resolver.machineTemplateCategories(ctx)
      expect(cats).toHaveLength(1)
      expect(cats[0].id).toBe('c2')
      expect(cats[0].totalMachines).toBe(3)

      mockPrisma.machineTemplateCategory.findUnique.mockResolvedValueOnce(null)
      expect(await resolver.machineTemplateCategory('missing', ctx)).toBeNull()

      mockPrisma.machineTemplateCategory.findFirst.mockResolvedValueOnce({ id: 'c1', name: 'Default' } as any)
      await expect(resolver.createMachineTemplateCategory({ name: 'Default', description: '' } as any, ctx)).rejects.toThrow(/already exists/i)

      mockPrisma.machineTemplateCategory.findFirst.mockResolvedValueOnce(null)
      mockPrisma.machineTemplateCategory.create.mockResolvedValueOnce({ id: 'c3', name: 'GPU', description: 'GPU VMs' } as any)
      expect((await resolver.createMachineTemplateCategory({ name: 'GPU', description: 'GPU VMs' } as any, ctx)).id).toBe('c3')

      mockPrisma.machineTemplateCategory.findUnique.mockResolvedValueOnce(null)
      await expect(resolver.updateMachineTemplateCategory('missing', { name: 'X' } as any, ctx)).rejects.toThrow(/not found/i)

      mockPrisma.machineTemplateCategory.findUnique.mockResolvedValueOnce({ id: 'c3', name: 'GPU' } as any)
      mockPrisma.machineTemplateCategory.findFirst.mockResolvedValueOnce(null)
      mockPrisma.machineTemplateCategory.update.mockResolvedValueOnce({ id: 'c3', name: 'AI GPU' } as any)
      expect((await resolver.updateMachineTemplateCategory('c3', { name: 'AI GPU' } as any, ctx)).name).toBe('AI GPU')
    })
  })

  describe('IdentityProviderResolver', () => {
    const resolver = new IdentityProviderResolver()
    const baseProvider = {
      id: 'idp-1',
      name: 'Corp AD',
      providerType: 'ACTIVE_DIRECTORY',
      status: 'CONFIGURED',
      enabled: true,
      domain: 'corp.local',
      host: 'dc1.corp.local',
      port: 636,
      useTls: true,
      tlsCa: null,
      tlsInsecureSkipVerify: false,
      baseDn: 'DC=corp,DC=local',
      bindDn: 'CN=svc,DC=corp,DC=local',
      bindPasswordSecret: 'enc',
      userFilter: null,
      groupFilter: null,
      attributes: null,
      lastTestAt: null,
      lastSyncAt: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date()
    }

    it('lists/fetches providers, sync runs, mappings, creates/updates/deletes, and guards SUPER_ADMIN mapping', async () => {
      mockPrisma.identityProvider.findMany.mockResolvedValueOnce([baseProvider] as any)
      const list = await resolver.identityProviders(ctx)
      expect(list[0].hasBindPassword).toBe(true)

      mockPrisma.identityProvider.findUnique.mockResolvedValueOnce(baseProvider as any)
      expect((await resolver.identityProvider('idp-1', ctx))?.name).toBe('Corp AD')

      mockPrisma.identityProvider.findUnique.mockResolvedValueOnce(null)
      await expect(resolver.identitySyncRuns('missing', ctx)).rejects.toThrow(/not found/i)

      mockPrisma.identityProvider.findUnique.mockResolvedValueOnce({ id: 'idp-1' } as any)
      mockPrisma.identitySyncRun.findMany.mockResolvedValueOnce([{
        id: 'run-1', providerId: 'idp-1', status: 'SUCCESS', startedAt: new Date(), finishedAt: new Date(),
        usersCreated: 1, usersUpdated: 2, usersDisabled: 0, groupsSeen: 3, message: 'ok', error: null
      }] as any)
      expect(await resolver.identitySyncRuns('idp-1', ctx)).toHaveLength(1)

      const buildCreateSpy = jest.spyOn(IdentityProviderService.prototype, 'buildCreateData').mockResolvedValueOnce({ name: 'Corp AD' } as any)
      mockPrisma.identityProvider.create.mockResolvedValueOnce(baseProvider as any)
      expect((await resolver.createIdentityProvider({ name: 'Corp AD' } as any, ctx)).id).toBe('idp-1')
      buildCreateSpy.mockRestore()

      const buildUpdSpy = jest.spyOn(IdentityProviderService.prototype, 'buildUpdateData').mockResolvedValueOnce({ name: 'Corp AD 2' } as any)
      mockPrisma.identityProvider.update.mockResolvedValueOnce({ ...baseProvider, name: 'Corp AD 2' } as any)
      expect((await resolver.updateIdentityProvider('idp-1', { name: 'Corp AD 2' } as any, ctx)).name).toBe('Corp AD 2')
      buildUpdSpy.mockRestore()

      mockPrisma.identityProvider.delete.mockResolvedValueOnce(baseProvider as any)
      expect(await resolver.deleteIdentityProvider('idp-1', ctx)).toBe(true)

      // Non-SUPER_ADMIN cannot map a group to SUPER_ADMIN
      const nonSuperCtx = { ...ctx, user: { ...ctx.user, role: UserRole.ADMIN } }
      await expect(resolver.upsertIdentityGroupRoleMapping({
        providerId: 'idp-1',
        groupDn: 'CN=Domain Admins,DC=corp,DC=local',
        role: UserRole.SUPER_ADMIN
      } as any, nonSuperCtx)).rejects.toThrow(/SUPER_ADMIN/)
    })
  })

  describe('PolicyResolver', () => {
    const resolver = new PolicyResolver()

    it('returns permissionRegistry, lists/creates/updates/deletes roles, and blocks modifying SUPER_ADMIN or deleting system roles', async () => {
      const reg = await resolver.permissionRegistry()
      expect(reg.resources.length).toBeGreaterThan(5)
      expect(reg.groups.length).toBeGreaterThan(0)

      const roleRow = {
        id: 'r-1', key: 'custom', name: 'Custom', description: 'desc', isSystem: false, priority: 10,
        permissions: [{ permission: 'vm:view', scope: 'OWN' }], _count: { users: 2 }
      }
      mockPrisma.role.findMany.mockResolvedValueOnce([roleRow] as any)
      expect((await resolver.roles(ctx))[0].userCount).toBe(2)

      mockPrisma.role.findUnique.mockResolvedValueOnce(roleRow as any)
      expect((await resolver.role('r-1', ctx))?.key).toBe('custom')

      // Invalid permission rejected
      await expect(resolver.createRole({ name: 'Bad', permissions: [{ permission: 'not:real', scope: 'OWN' }] } as any, ctx))
        .rejects.toThrow(/Unknown permission/i)

      const grantSpy = jest.spyOn(PermissionService.prototype, 'assertCanGrant').mockResolvedValue(undefined)
      mockPrisma.role.findUnique.mockResolvedValueOnce(null)
      mockPrisma.role.create.mockResolvedValueOnce(roleRow as any)
      mockPrisma.policyAuditLog.create.mockResolvedValueOnce({} as any)
      const created = await resolver.createRole({ name: 'Custom', permissions: [{ permission: 'vm:view', scope: 'OWN' }] } as any, ctx)
      expect(created.id).toBe('r-1')
      grantSpy.mockRestore()

      // Guard SUPER_ADMIN modification
      mockPrisma.role.findUnique.mockResolvedValueOnce({ ...roleRow, key: 'SUPER_ADMIN', isSystem: true } as any)
      await expect(resolver.updateRole({ id: 'r-super', name: 'Hacked' } as any, ctx)).rejects.toThrow(/SUPER_ADMIN/)

      // Guard system role deletion
      mockPrisma.role.findUnique.mockResolvedValueOnce({ ...roleRow, isSystem: true } as any)
      await expect(resolver.deleteRole('r-sys', ctx)).rejects.toThrow(/System roles/)

      // Normal role deletion
      mockPrisma.role.findUnique.mockResolvedValueOnce(roleRow as any)
      mockPrisma.role.delete.mockResolvedValueOnce(roleRow as any)
      mockPrisma.policyAuditLog.create.mockResolvedValueOnce({} as any)
      expect(await resolver.deleteRole('r-1', ctx)).toBe(true)
    })
  })

  describe('PluginPackageResolver & PackageResolver', () => {
    it('PluginPackageResolver lists, enables, disables, and blocks uninstalling built-in or traversal paths', async () => {
      const resolver = new PluginPackageResolver()
      const pkgRow = {
        id: 'p1', name: 'ext-pkg', version: '1.0.0', displayName: 'Ext', description: 'desc',
        author: 'Infinibay', license: 'MIT', isBuiltin: false, isEnabled: true,
        capabilities: {}, installedAt: new Date(), updatedAt: new Date(), checkers: []
      }
      mockPrisma.package.findMany.mockResolvedValueOnce([pkgRow] as any)
      expect((await resolver.packages(ctx))[0].name).toBe('ext-pkg')

      mockPrisma.package.findUnique.mockResolvedValueOnce(pkgRow as any)
      expect((await resolver.package('ext-pkg', ctx))?.id).toBe('p1')

      const pmSpy = jest.spyOn(PackageManagerMod, 'getPackageManager').mockReturnValueOnce({
        getPackageStatuses: () => [{ name: 'ext-pkg', version: '1.0.0', isLoaded: true, isEnabled: true, isBuiltin: false, checkerCount: 1 }]
      } as any)
      expect((await resolver.packageStatuses(ctx))[0].isLoaded).toBe(true)
      pmSpy.mockRestore()

      mockPrisma.package.findUnique.mockResolvedValueOnce(pkgRow as any)
      mockPrisma.package.update.mockResolvedValueOnce({ ...pkgRow, isEnabled: false } as any)
      expect((await resolver.disablePackage('ext-pkg', ctx))?.isEnabled).toBe(false)

      // Built-in uninstall blocked
      mockPrisma.package.findUnique.mockResolvedValueOnce({ ...pkgRow, isBuiltin: true } as any)
      await expect(resolver.uninstallPackage('core-pkg', ctx)).rejects.toThrow(/built-in/i)

      // Path traversal blocked
      mockPrisma.package.findUnique.mockResolvedValueOnce({ ...pkgRow, name: '../etc', isBuiltin: false } as any)
      await expect(resolver.uninstallPackage('../etc', ctx)).rejects.toThrow(/Invalid package path/i)
    })

    it('PackageResolver lists/searches/manages packages and maps errors cleanly', async () => {
      const resolver = new PackageResolver()
      const virtioSpy = jest.spyOn(VirtioMod, 'getVirtioSocketWatcherService').mockReturnValue({} as any)
      const mockMgr = {
        listPackages: jest.fn().mockResolvedValueOnce([{ name: 'vim', version: '9.0', installed: true }]),
        searchPackages: jest.fn().mockRejectedValueOnce(new Error('timeout waiting')),
        managePackage: jest.fn().mockResolvedValueOnce({ success: true, message: 'installed' })
      }
      const dpmSpy = jest.spyOn(DirectPkgMod, 'getDirectPackageManager').mockReturnValue(mockMgr as any)

      const pkgs = await resolver.listInstalledPackages('vm-1', ctx)
      expect(pkgs[0].name).toBe('vim')

      await expect(resolver.searchPackages('vm-1', 'vim', ctx)).rejects.toThrow(/timed out/i)

      mockPrisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1', userId: 'u1', name: 'VM1' } as any)
      const res = await resolver.managePackage({ machineId: 'vm-1', packageName: 'vim', action: 'INSTALL' } as any, ctx)
      expect(res.success).toBe(true)

      mockPrisma.machine.findUnique.mockResolvedValueOnce(null)
      const missing = await resolver.managePackage({ machineId: 'none', packageName: 'vim', action: 'INSTALL' } as any, ctx)
      expect(missing.success).toBe(false)

      dpmSpy.mockRestore()
      virtioSpy.mockRestore()
    })
  })

  describe('ScriptResolver', () => {
    const resolver = new ScriptResolver()

    it('lists/fetches scripts, validates scriptExecutions limit bounds, and returns null on missing script', async () => {
      const scriptRow = {
        id: 'sc-1', name: 'Ping', description: 'd', category: 'ops', filePath: 'ping.sh',
        createdById: null, createdAt: new Date(), updatedAt: new Date(),
        parsedInputs: [{ name: 'HOST', type: 'string' }], _count: { executions: 2, departmentAssignments: 1 }
      }
      const listSpy = jest.spyOn(ScriptManager.prototype, 'listScripts').mockResolvedValueOnce([scriptRow] as any)
      const list = await resolver.scripts(null, ctx)
      expect(list[0].isSystem).toBe(true)
      expect(list[0].executionCount).toBe(2)
      listSpy.mockRestore()

      const getSpy = jest.spyOn(ScriptManager.prototype, 'getScript').mockRejectedValueOnce(new Error('Script not found'))
      expect(await resolver.script('missing', ctx)).toBeNull()
      getSpy.mockRestore()

      await expect(resolver.scriptExecutions('vm-1', null, 500, ctx)).rejects.toThrow(/cannot exceed 100/i)
      await expect(resolver.scriptExecutions('vm-1', null, 0, ctx)).rejects.toThrow(/positive/i)

      mockPrisma.scriptExecution.findMany.mockResolvedValueOnce([])
      expect(await resolver.scriptExecutions('vm-1', null, 20, ctx)).toEqual([])
    })
  })

  describe('SetupResolver & VMManagementResolver', () => {
    it('SetupResolver reports checkSetupStatus, setupNode, and blocks completeSetup when devModeAdmin is true', async () => {
      const resolver = new SetupResolver()
      const regSpy = jest.spyOn(LocalNodeRegistrationService.prototype, 'registerLocalNode').mockResolvedValueOnce({ id: 'node-local' } as any)
      expect((await resolver.setupNode(ctx)).value).toBe('node-local')
      regSpy.mockRestore()

      mockPrisma.node.count.mockResolvedValueOnce(1)
      expect((await resolver.checkSetupStatus(ctx)).value).toBe('configured')

      mockPrisma.appSettings.findUnique.mockResolvedValueOnce({ setupCompleted: false, devModeAdmin: true } as any)
      await expect(resolver.completeSetup(ctx)).rejects.toThrow(/default administrator password/i)
    })

    it('VMManagementResolver lists services & packages via VirtioSocketWatcher and rejects missing VMs', async () => {
      const mockWatcher = {
        sendSafeCommand: jest.fn().mockResolvedValueOnce({
          success: true,
          data: [{ name: 'sshd', display_name: 'OpenSSH', status: 'running', startup_type: 'auto' }]
        }),
        sendPackageCommand: jest.fn().mockResolvedValueOnce({
          success: true,
          data: [{ name: 'curl', version: '8.5', source: 'apt' }]
        })
      } as any
      const resolver = new VMManagementResolver(mockWatcher)

      mockPrisma.machine.findUnique.mockResolvedValueOnce(null)
      await expect(resolver.listVMServices('missing', ctx)).rejects.toThrow(/VM not found/i)

      mockPrisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1' } as any)
      const svcs = await resolver.listVMServices('vm-1', ctx)
      expect(svcs[0]).toMatchObject({ name: 'sshd', canStop: true, canStart: false })

      mockPrisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1' } as any)
      const pkgs = await resolver.listVMPackages('vm-1', ctx)
      expect(pkgs[0]).toMatchObject({ name: 'curl', version: '8.5' })
    })
  })
})
