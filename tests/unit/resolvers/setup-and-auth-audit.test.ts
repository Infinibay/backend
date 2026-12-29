import 'reflect-metadata'
import * as fs from 'fs'
import * as path from 'path'
import bcrypt from 'bcrypt'
import { Prisma } from '@prisma/client'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import type { PrismaClient } from '@prisma/client'
import { getMetadataStorage } from 'type-graphql'

jest.mock('@services/auth/RefreshTokenService', () => ({
  ACCESS_TOKEN_TTL_SECONDS: 900,
  REFRESH_TOKEN_TTL_DAYS: 30,
  issueRefreshToken: jest.fn().mockResolvedValue({ token: 'rt-fresh-token-123' }),
  rotateRefreshToken: jest.fn(),
  revokeAllForUser: jest.fn().mockResolvedValue(undefined)
}))

jest.mock('@utils/jwtAuth', () => ({
  getJWTSecret: jest.fn(() => 'unit-test-secret-key'),
  setAuthCookies: jest.fn(),
  clearAuthCookies: jest.fn(),
  extractRefreshTokenFromRequest: jest.fn()
}))

jest.mock('@utils/setupState', () => ({
  invalidateSetupCache: jest.fn()
}))

jest.mock('@main/permissions/presets', () => ({
  applyRolePresets: jest.fn().mockResolvedValue(undefined)
}))

jest.mock('@utils/loginRateLimiter', () => ({
  checkLoginAllowed: jest.fn(() => ({ allowed: true })),
  recordLoginFailure: jest.fn(),
  recordLoginSuccess: jest.fn()
}))

import { SetupResolver } from '@resolvers/setup/resolver'
import { UserResolver } from '@resolvers/user/resolver'

describe('First-Run /setup & Auth P0/P1 Regressions', () => {
  let prisma: DeepMockProxy<PrismaClient>

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
  })

  describe('SetupResolver', () => {
    it('setupCreateInitialAdmin uses Serializable isolation, looks up role by key: SUPER_ADMIN, and returns refreshToken + expiresIn', async () => {
      const txPrisma = mockDeep<PrismaClient>()
      prisma.role.findFirst.mockResolvedValue({ id: 'role-sa', key: 'SUPER_ADMIN' } as any)
      txPrisma.appSettings.findUnique.mockResolvedValue({
        id: 'default-settings',
        setupCompleted: false,
        devModeAdmin: false
      } as any)
      txPrisma.user.count.mockResolvedValue(0)
      txPrisma.user.create.mockResolvedValue({
        id: 'u-admin-1',
        email: 'admin@example.com',
        firstName: 'First',
        lastName: 'Admin',
        role: 'SUPER_ADMIN'
      } as any)

      let txOptions: any
      prisma.$transaction.mockImplementation(async (fn: any, opts?: any) => {
        txOptions = opts
        return await fn(txPrisma)
      })
      prisma.appSettings.findUnique.mockResolvedValue({
        id: 'default-settings',
        setupCompleted: false,
        devModeAdmin: false
      } as any)
      prisma.user.count.mockResolvedValueOnce(0).mockResolvedValue(1)
      prisma.iSO.count.mockResolvedValue(0)
      prisma.department.count.mockResolvedValue(0)
      prisma.node.count.mockResolvedValue(0)

      const resolver = new SetupResolver()
      const ctx: any = { prisma, req: { ip: '127.0.0.1', headers: {} }, res: { cookie: jest.fn() } }

      const result = await resolver.setupCreateInitialAdmin(
        'Admin@Example.COM',
        'First',
        'Admin',
        'StrongPass123!',
        false,
        ctx
      )

      expect(txOptions).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
      expect(prisma.role.findFirst).toHaveBeenCalledWith({
        where: { key: 'SUPER_ADMIN' }
      })
      expect(result.accessToken).toEqual(expect.any(String))
      expect(result.refreshToken).toBe('rt-fresh-token-123')
      expect(result.expiresIn).toBe(900)
    })

    it('setupChangeAdminPassword returns refreshToken and expiresIn alongside token', async () => {
      prisma.appSettings.findUnique.mockResolvedValue({
        id: 'default-settings',
        setupCompleted: false,
        devModeAdmin: true
      } as any)
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-admin-1',
        email: 'admin@example.com',
        role: 'SUPER_ADMIN'
      } as any)
      prisma.user.update.mockResolvedValue({} as any)
      prisma.appSettings.upsert.mockResolvedValue({} as any)
      prisma.user.count.mockResolvedValue(1)
      prisma.iSO.count.mockResolvedValue(0)
      prisma.department.count.mockResolvedValue(0)
      prisma.node.count.mockResolvedValue(0)

      const resolver = new SetupResolver()
      const ctx: any = {
        prisma,
        user: { id: 'u-admin-1', email: 'admin@example.com', role: 'SUPER_ADMIN' },
        req: { ip: '127.0.0.1', headers: {} },
        res: { cookie: jest.fn() }
      }

      const result = await resolver.setupChangeAdminPassword('NewStrongPass123!', false, ctx)

      expect(result.accessToken).toEqual(expect.any(String))
      expect(result.refreshToken).toBe('rt-fresh-token-123')
      expect(result.expiresIn).toBe(900)
    })
  })

  describe('UserResolver', () => {
    it('login queries email case-insensitively with trimmed lowercase input', async () => {
      const hash = await bcrypt.hash('CorrectHorseBattery9!', 4)
      prisma.user.findFirst.mockResolvedValue({
        id: 'u-1',
        email: 'admin@example.com',
        password: hash,
        firstName: 'Admin',
        lastName: 'User',
        role: 'SUPER_ADMIN',
        roleId: 'role-sa',
        avatar: null,
        createdAt: new Date()
      } as any)

      const resolver = new UserResolver()
      const ctx: any = { prisma, req: { ip: '127.0.0.1', headers: {} }, res: { cookie: jest.fn() } }

      const resp = await resolver.login('  Admin@Example.COM  ', 'CorrectHorseBattery9!', ctx)

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: 'admin@example.com', mode: 'insensitive' }, deleted: false }
      })
      expect(resp?.token).toEqual(expect.any(String))
      expect(resp?.user.email).toBe('admin@example.com')
    })

    it('createUser normalizes email to trimmed lowercase before duplicate check and insert', async () => {
      prisma.user.findFirst.mockResolvedValue(null)
      prisma.role.findUnique.mockResolvedValue({ id: 'role-user', key: 'USER' } as any)
      prisma.user.create.mockResolvedValue({
        id: 'u-2',
        email: 'alice@example.com',
        firstName: 'Alice',
        lastName: 'Smith',
        role: 'USER',
        roleId: 'role-user',
        avatar: null,
        createdAt: new Date()
      } as any)

      const resolver = new UserResolver()
      const ctx: any = {
        prisma,
        user: { id: 'u-sa', role: 'SUPER_ADMIN', email: 'sa@example.com' },
        audit: { record: jest.fn().mockResolvedValue(undefined) }
      }

      const created = await resolver.createUser(
        {
          email: '  Alice@Example.COM  ',
          firstName: 'Alice',
          lastName: 'Smith',
          password: 'ValidPassword123!',
          passwordConfirmation: 'ValidPassword123!',
          role: 'USER' as any
        },
        ctx
      )

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: 'alice@example.com', mode: 'insensitive' } }
      })
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: 'alice@example.com' })
        })
      )
      expect(created.email).toBe('alice@example.com')
    })

    it('logout truncates tokenInvalidatedAt strictly below the current whole second', async () => {
      prisma.user.update.mockResolvedValue({} as any)
      const beforeSecMs = Math.floor(Date.now() / 1000) * 1000

      const resolver = new UserResolver()
      const ctx: any = {
        prisma,
        user: { id: 'u-1', email: 'admin@example.com', role: 'SUPER_ADMIN' },
        res: { clearCookie: jest.fn() }
      }

      await resolver.logout(ctx)

      const updateCall = prisma.user.update.mock.calls[0][0] as any
      const invalidatedAt: Date = updateCall.data.tokenInvalidatedAt
      expect(invalidatedAt).toBeInstanceOf(Date)
      expect(invalidatedAt.getTime() % 1000).toBe(0)
      expect(invalidatedAt.getTime()).toBeLessThan(beforeSecMs + 1000)
      // At least 1 full second before the current second boundary so a same-second re-login JWT (iat in whole seconds) is valid
      expect(invalidatedAt.getTime()).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) * 1000 - 1000)
    })

    it('updateUser password change truncates tokenInvalidatedAt strictly below the current whole second', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-1',
        email: 'admin@example.com',
        firstName: 'Admin',
        lastName: 'User',
        role: 'SUPER_ADMIN',
        roleId: 'role-sa',
        avatar: null,
        createdAt: new Date()
      } as any)
      prisma.user.update.mockResolvedValue({
        id: 'u-1',
        email: 'admin@example.com',
        firstName: 'Admin',
        lastName: 'User',
        role: 'SUPER_ADMIN',
        roleId: 'role-sa',
        avatar: null,
        createdAt: new Date()
      } as any)

      const resolver = new UserResolver()
      const ctx: any = {
        prisma,
        user: { id: 'u-admin-actor', email: 'actor@example.com', role: 'SUPER_ADMIN' },
        audit: { record: jest.fn().mockResolvedValue(undefined) }
      }

      await resolver.updateUser(
        'u-1',
        { password: 'BrandNewPassword123!', passwordConfirmation: 'BrandNewPassword123!' } as any,
        ctx
      )

      const updateCall = prisma.user.update.mock.calls[0][0] as any
      const invalidatedAt: Date = updateCall.data.tokenInvalidatedAt
      expect(invalidatedAt).toBeInstanceOf(Date)
      expect(invalidatedAt.getTime() % 1000).toBe(0)
      expect(invalidatedAt.getTime()).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) * 1000 - 1000)
    })

    it('UserResolver.user(id) GraphQL Query metadata is marked nullable: true', () => {
      const storage = getMetadataStorage()
      const userQuery = storage.queries.find(
        (q) => q.target === UserResolver && q.methodName === 'user'
      )
      expect(userQuery).toBeDefined()
      expect((userQuery as any)?.returnTypeOptions?.nullable ?? (userQuery as any)?.advancedOptions?.nullable).toBe(true)
    })
  })

  describe('HA Compute Agent Build Configuration', () => {
    it('defines tsconfig.agent.json and invokes it from backend/package.json build script', () => {
      const backendRoot = path.resolve(__dirname, '../../..')
      const tsconfigPath = path.join(backendRoot, 'tsconfig.agent.json')
      const pkgPath = path.join(backendRoot, 'package.json')

      expect(fs.existsSync(tsconfigPath)).toBe(true)
      const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'))
      expect(tsconfig.include).toEqual(expect.arrayContaining(['agent/**/*.ts']))
      expect(tsconfig.compilerOptions.outDir).toBe('./dist')

      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      expect(pkg.scripts.build).toContain('tsc -p tsconfig.agent.json')
    })
  })
})
