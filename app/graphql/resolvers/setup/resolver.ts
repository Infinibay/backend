import {
  Arg,
  Authorized,
  Mutation,
  Query,
  Resolver
  , Ctx
} from 'type-graphql'
import { Prisma } from '@prisma/client'
import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import { InfinibayContext, requireUser } from '@utils/context'
import { ForbiddenError, UserInputError } from '@utils/errors'
import { invalidateSetupCache } from '@utils/setupState'
import { getJWTSecret, setAuthCookies } from '@utils/jwtAuth'
import { LocalNodeRegistrationService } from '@services/node/LocalNodeRegistrationService'
import { ACCESS_TOKEN_TTL_SECONDS, issueRefreshToken, REFRESH_TOKEN_TTL_DAYS, revokeAllForUser } from '@services/auth/RefreshTokenService'
import { applyRolePresets } from '@main/permissions/presets'

import { DyummyType, SetupStatusType, SetupStepType } from './type'

const APP_SETTINGS_ID = 'default-settings'
// Matches the production admin-seed policy (validateAdminSeedPassword).
const MIN_ADMIN_PASSWORD_LENGTH = 8

export interface SetupResolverInterface {
  setupNode(ctx: InfinibayContext): Promise<DyummyType>
  checkSetupStatus(ctx: InfinibayContext): Promise<DyummyType>
  setupStatus(ctx: InfinibayContext): Promise<SetupStatusType>
  completeSetup(ctx: InfinibayContext): Promise<SetupStatusType>
  setupCreateInitialAdmin(
    email: string,
    firstName: string,
    lastName: string,
    password: string,
    allowWeak: boolean | undefined,
    ctx: InfinibayContext
  ): Promise<SetupStatusType>
  setupChangeAdminPassword(newPassword: string, allowWeak: boolean | undefined, ctx: InfinibayContext): Promise<SetupStatusType>
}

@Resolver()
export class SetupResolver implements SetupResolverInterface {
  @Mutation(() => DyummyType)
  @Authorized('SETUP_MODE')
  async setupNode (
    @Ctx() ctx: InfinibayContext
  ): Promise<DyummyType> {
    /*
    Step:
    1. Check if the node is already setup
    2. If not:
    3. Detect the node hardware (cpu flags, cores, ram, storage)
    4. Detect all the disks (hdd,ssd and nvme) but not the usb drives
    5. Create the adecuated Btrfs Raid level acoording to the number of disks (raid10 for 4 disks, raid5 for 3 disks, raid6 for 2 disks)
       and mount it in /mnt/storage
    6. TODO: Check if there are other nodes in the network
    7. TODO: Connect to the other nodes and create a cluster if there is another node
    8. Create a postgresql database in the new btrfs volume (/mnt/storage/postgres)
    9. Migrate prisma schema to the new database
    10. TODO: Import the main admin user from /user.json.p7m
     */

    const service = new LocalNodeRegistrationService(ctx.prisma)
    const node = await service.registerLocalNode()

    return {
      value: node.id
    }
  }

  @Query(() => DyummyType)
  @Authorized('SETUP_MODE')
  async checkSetupStatus (
    @Ctx() ctx: InfinibayContext
  ): Promise<DyummyType> {
    const nodes = await ctx.prisma.node.count()

    return {
      value: nodes > 0 ? 'configured' : 'not_configured'
    }
  }

  /**
   * First-run setup status. PUBLIC by design: the frontend redirect gate reads
   * it both before login (while setup is open) and afterwards (to bounce /setup
   * back into the app once closed). It exposes only whether setup is complete and
   * which steps remain — no sensitive data.
   */
  @Query(() => SetupStatusType)
  async setupStatus (
    @Ctx() ctx: InfinibayContext
  ): Promise<SetupStatusType> {
    const isAdmin = ctx.user?.role === 'ADMIN' || ctx.user?.role === 'SUPER_ADMIN'
    return await buildSetupStatus(ctx.prisma, isAdmin)
  }

  /**
   * Close first-run setup. Requires an authenticated admin (the first admin logs
   * in during /setup). Refuses while the insecure dev-default admin password is
   * still in place, so the operator cannot ship a system reachable with
   * admin@example.com / password.
   */
  @Mutation(() => SetupStatusType)
  @Authorized('ADMIN')
  async completeSetup (
    @Ctx() ctx: InfinibayContext
  ): Promise<SetupStatusType> {
    const settings = await ctx.prisma.appSettings.findUnique({
      where: { id: APP_SETTINGS_ID },
      select: { setupCompleted: true, devModeAdmin: true }
    })

    if (settings?.setupCompleted) {
      // Idempotent: already closed.
      return await buildSetupStatus(ctx.prisma, true)
    }

    if (settings?.devModeAdmin) {
      throw new UserInputError('Change the default administrator password before finishing setup.')
    }

    await ctx.prisma.appSettings.update({
      where: { id: APP_SETTINGS_ID },
      data: {
        setupCompleted: true,
        setupPhase: 'completed',
        setupCompletedAt: new Date()
      }
    })
    // Close the setupMode window immediately (don't wait for the cache TTL).
    invalidateSetupCache()

    return await buildSetupStatus(ctx.prisma, true)
  }

  /**
   * Change the authenticated admin's password during first-run setup and clear
   * the `devModeAdmin` flag atomically. Used by /setup Step 0 when the system was
   * bootstrapped with the insecure dev-default credentials. No current-password
   * check: the caller is already an authenticated admin and is being *forced* to
   * replace the known-weak default.
   */
  @Mutation(() => SetupStatusType)
  @Authorized('ADMIN')
  async setupChangeAdminPassword (
    @Arg('newPassword') newPassword: string,
    @Arg('allowWeak', () => Boolean, { nullable: true }) allowWeak: boolean | undefined,
    @Ctx() ctx: InfinibayContext
  ): Promise<SetupStatusType> {
    const user = requireUser(ctx)

    const settings = await ctx.prisma.appSettings.findUnique({
      where: { id: APP_SETTINGS_ID },
      select: { setupCompleted: true, devModeAdmin: true }
    })
    if (!(settings?.devModeAdmin === true || !settings?.setupCompleted)) {
      throw new ForbiddenError('Setup admin password change is disabled after setup has completed.')
    }

    if (!newPassword) {
      throw new UserInputError('Password cannot be empty.')
    }
    if (!allowWeak) {
      if (newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
        throw new UserInputError(`Password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`)
      }
      if (newPassword === 'password') {
        throw new UserInputError('Choose a password other than the default.')
      }
    }

    const hashed = await bcrypt.hash(newPassword, parseInt(process.env.BCRYPT_ROUNDS || '10', 10))

    // Truncate revocation timestamp to the previous whole second so a freshly
    // signed JWT issued right after (whose `iat` has 1-second resolution) is
    // strictly newer than `tokenInvalidatedAt`, while all prior tokens are revoked.
    const revokedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000)

    await ctx.prisma.$transaction([
      ctx.prisma.user.update({
        where: { id: user.id },
        data: { password: hashed, tokenInvalidatedAt: revokedAt }
      }),
      ctx.prisma.appSettings.update({ where: { id: APP_SETTINGS_ID }, data: { devModeAdmin: false } })
    ])
    await revokeAllForUser(ctx.prisma, user.id)

    // Re-issue fresh access + refresh tokens so Steps 1-5 of /setup stay authenticated.
    const freshToken = jwt.sign(
      { userId: user.id, userRole: user.role },
      getJWTSecret(),
      { expiresIn: ACCESS_TOKEN_TTL_SECONDS }
    )
    const refresh = await issueRefreshToken(ctx.prisma, user.id)
    if (ctx.res) {
      setAuthCookies(
        ctx.res,
        {
          accessToken: freshToken,
          refreshToken: refresh.token,
          accessTokenMaxAgeSeconds: ACCESS_TOKEN_TTL_SECONDS,
          refreshTokenMaxAgeSeconds: REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60
        },
        ctx.req
      )
    }

    const status = await buildSetupStatus(ctx.prisma, true)
    return {
      ...status,
      accessToken: freshToken,
      refreshToken: refresh.token,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS
    }
  }

  /**
   * Create the initial Super Admin account during first-run browser /setup.
   * Strictly fail-closed: only succeeds when setup is still open AND zero users exist.
   * Immediately signs the new Super Admin in (JWT + HttpOnly cookies) so the wizard continues seamlessly.
   */
  @Mutation(() => SetupStatusType)
  async setupCreateInitialAdmin (
    @Arg('email') email: string,
    @Arg('firstName') firstName: string,
    @Arg('lastName') lastName: string,
    @Arg('password') password: string,
    @Arg('allowWeak', () => Boolean, { nullable: true }) allowWeak: boolean | undefined,
    @Ctx() ctx: InfinibayContext
  ): Promise<SetupStatusType> {
    const settings = await ctx.prisma.appSettings.findUnique({
      where: { id: APP_SETTINGS_ID },
      select: { setupCompleted: true }
    })
    if (settings?.setupCompleted) {
      throw new ForbiddenError('Initial setup has already completed.')
    }

    const existingUsers = await ctx.prisma.user.count()
    if (existingUsers > 0) {
      throw new ForbiddenError('An administrator account already exists. Please sign in instead.')
    }

    const cleanEmail = email.trim().toLowerCase()
    const cleanFirst = firstName.trim() || 'Admin'
    const cleanLast = lastName.trim() || 'User'
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new UserInputError('Enter a valid email address.')
    }
    if (!password) {
      throw new UserInputError('Password cannot be empty.')
    }
    if (!allowWeak) {
      if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
        throw new UserInputError(`Password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`)
      }
      if (password === 'password') {
        throw new UserInputError('Choose a password other than the default.')
      }
    }

    const hashedPassword = await bcrypt.hash(password, parseInt(process.env.BCRYPT_ROUNDS || '10', 10))

    // Ensure system role presets exist before assigning SUPER_ADMIN roleId
    let superAdminRole = await ctx.prisma.role.findFirst({ where: { key: 'SUPER_ADMIN' } })
    if (!superAdminRole) {
      await applyRolePresets(ctx.prisma)
      superAdminRole = await ctx.prisma.role.findFirst({ where: { key: 'SUPER_ADMIN' } })
    }

    const createdUser = await ctx.prisma.$transaction(async (tx) => {
      const countInTx = await tx.user.count()
      if (countInTx > 0) {
        throw new ForbiddenError('An administrator account already exists. Please sign in instead.')
      }
      const user = await tx.user.create({
        data: {
          email: cleanEmail,
          password: hashedPassword,
          firstName: cleanFirst,
          lastName: cleanLast,
          role: 'SUPER_ADMIN',
          roleId: superAdminRole?.id ?? null,
          deleted: false
        }
      })
      await tx.appSettings.upsert({
        where: { id: APP_SETTINGS_ID },
        update: { devModeAdmin: false, setupPhase: 'in_progress' },
        create: {
          id: APP_SETTINGS_ID,
          theme: 'system',
          wallpaper: 'wallpaper1.jpg',
          logoUrl: null,
          interfaceSize: 'xl',
          setupCompleted: false,
          setupPhase: 'in_progress',
          devModeAdmin: false,
          setupStartedAt: new Date()
        }
      })
      return user
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })

    const accessToken = jwt.sign(
      { userId: createdUser.id, userRole: createdUser.role },
      getJWTSecret(),
      { expiresIn: ACCESS_TOKEN_TTL_SECONDS }
    )
    const refresh = await issueRefreshToken(ctx.prisma, createdUser.id)
    if (ctx.res) {
      setAuthCookies(
        ctx.res,
        {
          accessToken,
          refreshToken: refresh.token,
          accessTokenMaxAgeSeconds: ACCESS_TOKEN_TTL_SECONDS,
          refreshTokenMaxAgeSeconds: REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60
        },
        ctx.req
      )
    }

    invalidateSetupCache()
    const status = await buildSetupStatus(ctx.prisma, true)
    return {
      ...status,
      accessToken,
      refreshToken: refresh.token,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS
    }
  }
}

/** Assemble the SetupStatus payload (status + the onboarding step checklist). */
async function buildSetupStatus (
  prisma: InfinibayContext['prisma'],
  isAdmin = false
): Promise<SetupStatusType> {
  const settings = await prisma.appSettings.findUnique({
    where: { id: APP_SETTINGS_ID },
    select: { setupCompleted: true, setupPhase: true, devModeAdmin: true }
  })

  const [isoCount, userCount] = await Promise.all([
    prisma.iSO.count({ where: { isAvailable: true } }).catch(() => 0),
    prisma.user.count().catch(() => 0)
  ])

  const status = new SetupStatusType()
  const completed = settings?.setupCompleted ?? false
  const rawDevModeAdmin = settings?.devModeAdmin ?? false
  const exposeDevModeAdmin = !completed || isAdmin
  status.completed = completed
  status.phase = settings?.setupPhase ?? 'pending'
  status.devModeAdmin = exposeDevModeAdmin ? rawDevModeAdmin : false
  status.needsAdminSetup = !completed && userCount === 0
  status.steps = [
    step('admin_password', status.needsAdminSetup ? 'Create administrator account' : 'Set a secure administrator password', !status.needsAdminSetup && !status.devModeAdmin),
    step('permissions', 'Review group permissions', true),
    step('users', 'Create additional users', true),
    step('isos', 'Install at least one OS image (ISO)', isoCount > 0),
    step('migration', 'Choose the migration mode', true)
  ]
  return status
}

function step (key: string, label: string, done: boolean): SetupStepType {
  const s = new SetupStepType()
  s.key = key
  s.label = label
  s.done = done
  return s
}
