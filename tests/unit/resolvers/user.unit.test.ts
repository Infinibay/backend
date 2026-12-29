import 'reflect-metadata'
import bcrypt from 'bcrypt'
import { UserResolver } from '@graphql/resolvers/user/resolver'
import { UserRole, UserOrderByField } from '@graphql/resolvers/user/type'
import { OrderByDirection } from '@utils/pagination'
import { mockPrisma } from '../../setup/jest.setup'
import { createAdminContext } from '../../setup/test-helpers'
import { createMockUser, createMockAdminUser } from '../../setup/mock-factories'
import * as RefreshTokenService from '@services/auth/RefreshTokenService'

describe('UserResolver — hermetic unit tests', () => {
  let resolver: UserResolver
  let ctx: any

  beforeEach(() => {
    jest.clearAllMocks()
    resolver = new UserResolver()
    ctx = createAdminContext()
    ctx.user = { ...createMockAdminUser({ id: 'super-1', role: UserRole.SUPER_ADMIN }), role: 'SUPER_ADMIN' } as any
    ctx.res = { cookie: jest.fn(), clearCookie: jest.fn() } as any
    ctx.scopedWhere = jest.fn().mockResolvedValue({})
    ctx.audit = { record: jest.fn().mockResolvedValue(undefined) }
  })

  it('currentUser returns namespace for authenticated user and null when absent', async () => {
    const me = await resolver.currentUser(ctx)
    expect(me?.id).toBe('super-1')
    expect(me?.namespace).toBe('user_super-1')

    expect(await resolver.currentUser({ ...ctx, user: null })).toBeNull()
  })

  it('user(id) returns active user and hides soft-deleted or missing users', async () => {
    const u = createMockUser({ id: 'u-1', deleted: false })
    mockPrisma.user.findUnique.mockResolvedValueOnce(u)
    expect((await resolver.user('u-1', ctx))?.email).toBe(u.email)

    mockPrisma.user.findUnique.mockResolvedValueOnce(createMockUser({ id: 'u-del', deleted: true }))
    expect(await resolver.user('u-del', ctx)).toBeNull()

    mockPrisma.user.findUnique.mockResolvedValueOnce(null)
    expect(await resolver.user('missing', ctx)).toBeNull()
  })

  it('users() lists active users with ordering and pagination', async () => {
    const list = [createMockUser({ id: 'u-1' }), createMockUser({ id: 'u-2' })]
    mockPrisma.user.findMany.mockResolvedValueOnce(list)
    const result = await resolver.users(
      { fieldName: UserOrderByField.EMAIL, direction: OrderByDirection.ASC },
      { take: 10, skip: 0 },
      ctx
    )
    expect(result).toHaveLength(2)
    expect(mockPrisma.user.findMany).toHaveBeenCalled()
  })

  it('login verifies credentials, rejects wrong password/unknown user, and issues JWT + refresh token on success', async () => {
    const hash = await bcrypt.hash('CorrectPass123!', 4)
    const user = createMockUser({ id: 'u-login', email: 'login-ok@example.com', password: hash, deleted: false })

    // Unknown user -> AuthenticationError
    mockPrisma.user.findFirst.mockResolvedValueOnce(null)
    await expect(resolver.login('nobody@example.com', 'WrongPass!', ctx)).rejects.toThrow()

    // Wrong password
    mockPrisma.user.findFirst.mockResolvedValueOnce(user)
    await expect(resolver.login(user.email, 'WrongPass123!', ctx)).rejects.toThrow()

    // Valid login
    mockPrisma.user.findFirst.mockResolvedValueOnce(user)
    const issueSpy = jest.spyOn(RefreshTokenService, 'issueRefreshToken').mockResolvedValueOnce({
      token: 'raw-refresh-tok',
      expiresAt: new Date(Date.now() + 86400_000)
    } as any)

    const res = await resolver.login(user.email, 'CorrectPass123!', ctx)
    expect(res?.token).toBeTruthy()
    expect(res?.refreshToken).toBe('raw-refresh-tok')
    expect(res?.user.id).toBe('u-login')
    issueSpy.mockRestore()
  })

  it('refreshToken rotates token and logout revokes all tokens for user', async () => {
    const user = createMockUser({ id: 'u-ref', deleted: false })
    const rotSpy = jest.spyOn(RefreshTokenService, 'rotateRefreshToken').mockResolvedValueOnce({
      userId: user.id,
      token: 'new-raw-refresh',
      expiresAt: new Date(Date.now() + 86400_000)
    } as any)
    mockPrisma.user.findFirst.mockResolvedValueOnce(user)

    const refreshed = await resolver.refreshToken('old-refresh', ctx)
    expect(refreshed.token).toBeTruthy()
    expect(refreshed.refreshToken).toBe('new-raw-refresh')
    rotSpy.mockRestore()

    const revSpy = jest.spyOn(RefreshTokenService, 'revokeAllForUser').mockResolvedValueOnce(undefined as any)
    expect(await resolver.logout(ctx)).toBe(true)
    expect(revSpy).toHaveBeenCalledWith(mockPrisma, 'super-1')
    revSpy.mockRestore()
  })

  it('createUser validates password/email/uniqueness and creates user', async () => {
    // Mismatched password confirmation
    await expect(resolver.createUser({
      email: 'new@example.com',
      password: 'Password123!',
      passwordConfirmation: 'Different123!',
      firstName: 'New',
      lastName: 'User',
      role: UserRole.USER
    }, ctx)).rejects.toThrow()

    // Short password
    await expect(resolver.createUser({
      email: 'new@example.com',
      password: '123',
      passwordConfirmation: '123',
      firstName: 'New',
      lastName: 'User',
      role: UserRole.USER
    }, ctx)).rejects.toThrow()

    // Duplicate email
    mockPrisma.user.findUnique.mockResolvedValueOnce(createMockUser({ email: 'dup@example.com' }))
    await expect(resolver.createUser({
      email: 'dup@example.com',
      password: 'Password123!',
      passwordConfirmation: 'Password123!',
      firstName: 'Dup',
      lastName: 'User',
      role: UserRole.USER
    }, ctx)).rejects.toThrow()

    // Success
    mockPrisma.user.findUnique.mockResolvedValueOnce(null)
    mockPrisma.role.findUnique.mockResolvedValueOnce({ id: 'role-user', key: 'USER' } as any)
    const created = createMockUser({ id: 'u-new', email: 'fresh@example.com', firstName: 'Fresh', lastName: 'User' })
    mockPrisma.user.create.mockResolvedValueOnce(created)
    const out = await resolver.createUser({
      email: 'fresh@example.com',
      password: 'Password123!',
      passwordConfirmation: 'Password123!',
      firstName: 'Fresh',
      lastName: 'User',
      role: UserRole.USER
    }, ctx)
    expect(out.id).toBe('u-new')
  })

  it('updateUser and destroyUser enforce safety checks and soft-delete cleanly', async () => {
    const existing = createMockUser({ id: 'u-upd', email: 'upd@example.com', role: UserRole.USER })
    mockPrisma.user.findUnique.mockResolvedValueOnce(existing)
    mockPrisma.user.update.mockResolvedValueOnce({ ...existing, firstName: 'Updated' })

    const updated = await resolver.updateUser('u-upd', { firstName: 'Updated' }, ctx)
    expect(updated.firstName).toBe('Updated')

    // Self-delete blocked
    await expect(resolver.destroyUser('super-1', ctx)).rejects.toThrow()

    // Normal soft delete
    mockPrisma.user.findUnique.mockResolvedValueOnce(existing)
    mockPrisma.user.update.mockResolvedValueOnce({ ...existing, deleted: true })
    const revSpy = jest.spyOn(RefreshTokenService, 'revokeAllForUser').mockResolvedValueOnce(undefined as any)
    const ok = await resolver.destroyUser('u-upd', ctx)
    expect(ok).toBe(true)
    revSpy.mockRestore()
  })
})
