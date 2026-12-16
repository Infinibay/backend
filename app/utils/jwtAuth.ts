import logger from '@main/logger'
import { Request, Response } from 'express'
import { User } from '@prisma/client'
import jwt from 'jsonwebtoken'
import prisma from './database'
import { AuthenticationMetadata, createAuthenticationMetadata, SafeUser } from './context'

export interface DecodedToken {
  userId: string
  userRole: string
  role?: string
  iat?: number
  exp?: number
}

export interface VerifyAuthResult {
  user: SafeUser | null
  decoded: DecodedToken | null
  meta: AuthenticationMetadata
}

export interface VerifyAuthOptions {
  method: 'context' | 'fallback'
  debugAuth?: boolean
}

/**
 * Categorized JWT authentication errors for better error handling
 */
export class JWTAuthError extends Error {
  constructor (
    public category: string,
    message: string,
    public originalError?: Error
  ) {
    super(message)
    this.name = 'JWTAuthError'
  }
}

export const ACCESS_TOKEN_COOKIE_NAME = 'infinibay_access_token'
export const REFRESH_TOKEN_COOKIE_NAME = 'infinibay_refresh_token'

const DEFAULT_ACCESS_COOKIE_MAX_AGE_SECONDS = 60 * 60 // 1 hour
const DEFAULT_REFRESH_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60 // 30 days

export interface AuthCookieTokens {
  accessToken: string
  refreshToken: string
  accessTokenMaxAgeSeconds?: number
  refreshTokenMaxAgeSeconds?: number
}

/**
 * Determines whether auth cookies should include the `Secure` attribute.
 * - Explicit `COOKIE_SECURE=true` / `COOKIE_SECURE=false` always wins.
 * - Otherwise, enabled in production when the request arrived over HTTPS
 *   (directly via `req.secure` or behind a TLS-terminating reverse proxy
 *   setting `X-Forwarded-Proto: https`). Plain HTTP local/LAN dev stays usable.
 */
export function shouldUseSecureCookies (req?: Request): boolean {
  if (process.env.COOKIE_SECURE === 'true') {
    return true
  }
  if (process.env.COOKIE_SECURE === 'false') {
    return false
  }
  if (process.env.NODE_ENV !== 'production') {
    return false
  }
  if (req?.secure) {
    return true
  }
  const forwardedProto = req?.headers?.['x-forwarded-proto']
  if (typeof forwardedProto === 'string') {
    const firstProto = forwardedProto.split(',')[0].trim().toLowerCase()
    if (firstProto === 'https') {
      return true
    }
  }
  return false
}

/**
 * Sets HttpOnly session cookies (`infinibay_access_token` and
 * `infinibay_refresh_token`) on an Express response. Safe no-op if `res` is
 * unavailable (e.g. WebSocket or unit-test mock contexts).
 */
export function setAuthCookies (
  res: Response | undefined,
  tokens: AuthCookieTokens,
  req?: Request
): void {
  if (!res || typeof res.cookie !== 'function') {
    return
  }

  const secure = shouldUseSecureCookies(req)
  const baseOptions = {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure
  }

  const accessMaxAgeSeconds = tokens.accessTokenMaxAgeSeconds ?? DEFAULT_ACCESS_COOKIE_MAX_AGE_SECONDS
  const refreshMaxAgeSeconds = tokens.refreshTokenMaxAgeSeconds ?? DEFAULT_REFRESH_COOKIE_MAX_AGE_SECONDS

  res.cookie(ACCESS_TOKEN_COOKIE_NAME, tokens.accessToken, {
    ...baseOptions,
    maxAge: accessMaxAgeSeconds * 1000
  })

  res.cookie(REFRESH_TOKEN_COOKIE_NAME, tokens.refreshToken, {
    ...baseOptions,
    maxAge: refreshMaxAgeSeconds * 1000
  })
}

/**
 * Clears HttpOnly session cookies (`infinibay_access_token` and
 * `infinibay_refresh_token`) on logout. Safe no-op if `res` is unavailable.
 */
export function clearAuthCookies (
  res: Response | undefined,
  req?: Request
): void {
  if (!res || typeof res.clearCookie !== 'function') {
    return
  }

  const baseOptions = {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure: shouldUseSecureCookies(req)
  }

  res.clearCookie(ACCESS_TOKEN_COOKIE_NAME, baseOptions)
  res.clearCookie(REFRESH_TOKEN_COOKIE_NAME, baseOptions)
}

/**
 * Extracts the HttpOnly refresh token cookie (`infinibay_refresh_token`) from
 * the incoming HTTP request, if present.
 */
export function extractRefreshTokenFromRequest (req?: Request): string | null {
  return parseCookieValue(req?.headers?.cookie, REFRESH_TOKEN_COOKIE_NAME)
}

/**
 * Safely parses a named cookie value from an HTTP Cookie header without
 * external dependencies. Tolerates whitespace, optional quotes, and
 * malformed percent-encoding.
 */
export function parseCookieValue (cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return null
  }

  const pairs = cookieHeader.split(';')
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=')
    if (eqIndex <= 0) continue

    const key = pair.slice(0, eqIndex).trim()
    if (key !== name) continue

    let value = pair.slice(eqIndex + 1).trim()
    if (!value) return null

    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1)
    }

    try {
      const decoded = decodeURIComponent(value).trim()
      return decoded || null
    } catch {
      const trimmed = value.trim()
      return trimmed || null
    }
  }

  return null
}

/**
 * Extracts and normalizes the authentication token from the request.
 * Primary: Authorization header (handles Bearer prefix case-insensitively with trimming).
 * Fallback: HttpOnly `infinibay_access_token` cookie from `req.headers.cookie`.
 */
function extractToken (req: Request): { token: string | null; hasBearer: boolean; source: 'header' | 'cookie' | null } {
  const raw = req.headers.authorization || ''
  const m = raw.match(/^\s*Bearer\s+(.+)$/i)
  const tokenForVerify = (m ? m[1] : raw).trim()
  const hasBearer = !!m

  if (tokenForVerify) {
    return { token: tokenForVerify, hasBearer, source: 'header' }
  }

  const cookieToken = parseCookieValue(req.headers.cookie, ACCESS_TOKEN_COOKIE_NAME)
  if (cookieToken) {
    return { token: cookieToken, hasBearer: false, source: 'cookie' }
  }

  return { token: null, hasBearer: false, source: null }
}

/**
 * Gets the JWT secret with production-safe fallback handling
 */
export function getJWTSecret (): string {
  const secret = process.env.TOKENKEY

  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      const error = new JWTAuthError(
        'missing_secret_production',
        'TOKENKEY environment variable is required in production'
      )
      logger.error('🚨 JWT Critical Error - Missing TOKENKEY in production')
      throw error
    }

    // Non-production: only allow fallback if explicitly enabled
    if (process.env.ALLOW_INSECURE_JWT_FALLBACK !== '1') {
      const error = new JWTAuthError(
        'missing_secret_non_production',
        'TOKENKEY environment variable is required. Set ALLOW_INSECURE_JWT_FALLBACK=1 to use fallback secret in development'
      )
      logger.error('🚨 JWT Critical Error - Missing TOKENKEY and fallback not allowed')
      throw error
    }

    logger.warn('⚠️ JWT Warning - Using insecure fallback secret in development')
    return 'development-fallback-secret'
  }

  // The HMAC secret is the single factor preventing access-token forgery (tokens
  // carry userRole), so a short/low-entropy secret is offline-brute-forceable.
  // Fail closed in production; keep the soft warning in development.
  if (secret.length < 32) {
    if (process.env.NODE_ENV === 'production') {
      const error = new JWTAuthError(
        'weak_secret_production',
        'TOKENKEY must be at least 32 characters in production'
      )
      logger.error('🚨 JWT Critical Error - TOKENKEY too weak in production')
      throw error
    }

    logger.warn('⚠️ JWT Warning - TOKENKEY is short/low-entropy; use >= 32 chars')
  }

  return secret
}

/**
 * Validates decoded JWT token payload
 */
function validateTokenPayload (decoded: any): DecodedToken {
  if (!decoded || typeof decoded !== 'object') {
    throw new JWTAuthError('invalid_payload_format', 'Invalid token payload: not an object')
  }

  if (!decoded.userId || typeof decoded.userId !== 'string' || decoded.userId.trim() === '') {
    throw new JWTAuthError('invalid_payload_userid', 'Invalid token payload: missing or invalid userId')
  }

  const roleField = decoded.userRole || decoded.role
  if (!roleField || typeof roleField !== 'string' || roleField.trim() === '') {
    throw new JWTAuthError('invalid_payload_role', 'Invalid token payload: missing or invalid userRole/role')
  }

  // Require an expiration claim - reject tokens that never expire
  if (!decoded.exp || typeof decoded.exp !== 'number') {
    throw new JWTAuthError('invalid_payload_exp', 'Invalid token payload: missing expiration')
  }

  // Token expiration validation
  if (decoded.exp && Date.now() >= decoded.exp * 1000) {
    throw new JWTAuthError('token_expired', 'Token has expired')
  }

  return {
    userId: decoded.userId,
    userRole: roleField,
    role: decoded.role,
    iat: decoded.iat,
    exp: decoded.exp
  }
}

/**
 * Fetches and validates user from database, returning safe user without sensitive fields
 */
async function fetchAndValidateUser (decoded: DecodedToken, debugAuth?: boolean): Promise<SafeUser> {
  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    select: {
      id: true,
      email: true,
      deleted: true,
      firstName: true,
      lastName: true,
      role: true,
      createdAt: true,
      updatedAt: true,
      tokenInvalidatedAt: true,
      identityProviderId: true
      // Explicitly exclude 'password' and 'token' fields for security
    }
  })

  if (!user) {
    throw new JWTAuthError('user_not_found', 'User not found in database')
  }

  if (user.deleted) {
    throw new JWTAuthError('user_deleted', 'User account is deleted')
  }

  // Role validation - ensure token role matches database role
  if (user.role !== decoded.userRole) {
    logger.warn('⚠️ JWT Security Warning - Role mismatch detected:', {
      tokenRole: '[REDACTED]',
      databaseRole: '[REDACTED]',
      userId: '[REDACTED]'
    })
    throw new JWTAuthError('role_mismatch', 'Token role does not match user role')
  }

  // Token revocation - reject access tokens issued before the revocation cutoff
  if (user.tokenInvalidatedAt && decoded.iat && (decoded.iat * 1000) < user.tokenInvalidatedAt.getTime()) {
    throw new JWTAuthError('token_revoked', 'Token has been revoked')
  }

  // Provider disabled - reject if the user's identity provider is missing or disabled
  if (user.identityProviderId) {
    const provider = await prisma.identityProvider.findUnique({
      where: { id: user.identityProviderId },
      select: {
        id: true,
        enabled: true
      }
    })

    if (!provider || provider.enabled === false) {
      throw new JWTAuthError('provider_disabled', 'Identity provider is disabled')
    }
  }

  // Strip the extra fields used only for validation so they don't leak in SafeUser
  const { tokenInvalidatedAt, identityProviderId, ...safeUser } = user

  // Return user as SafeUser type (password and token fields are already excluded by Prisma select)
  return safeUser as SafeUser
}

/**
 * Categorizes JWT verification errors
 */
function categorizeJWTError (error: any): JWTAuthError {
  let category = 'unknown'
  let message = error instanceof Error ? error.message : String(error)

  if (error instanceof JWTAuthError) {
    return error
  }

  if (error instanceof jwt.TokenExpiredError) {
    category = 'token_expired'
    message = 'Token has expired'
  } else if (error instanceof jwt.JsonWebTokenError) {
    category = 'invalid_signature'
    message = 'Invalid token signature or format'
  } else if (error instanceof jwt.NotBeforeError) {
    category = 'not_active'
    message = 'Token is not active yet'
  }

  return new JWTAuthError(category, message, error)
}

/**
 * Verifies JWT authentication from request
 * @param req Express request object
 * @param options Verification options
 * @returns Verification result with user, decoded token, and metadata
 */
export async function verifyRequestAuth (
  req: Request,
  options: VerifyAuthOptions
): Promise<VerifyAuthResult> {
  const { method, debugAuth = false } = options

  // Extract token from Authorization header
  const { token, hasBearer } = extractToken(req)

  if (!token) {
    if (debugAuth) {
      logger.info('🔑 JWT Debug - No authorization token provided')
    }

    return {
      user: null,
      decoded: null,
      meta: createAuthenticationMetadata(method, 'unauthenticated')
    }
  }

  try {
    // Get JWT secret with production-safe fallback handling
    const secret = getJWTSecret()

    // Verify JWT token
    const rawDecoded = jwt.verify(token, secret)

    // Validate token payload
    const decoded = validateTokenPayload(rawDecoded)

    // Fetch and validate user
    const user = await fetchAndValidateUser(decoded, debugAuth)

    // Create success metadata
    const meta = createAuthenticationMetadata(method, 'authenticated', {
      tokenExpiration: decoded.exp ? new Date(decoded.exp * 1000) : undefined,
      tokenRole: decoded.userRole
    })

    return {
      user,
      decoded,
      meta
    }
  } catch (error) {
    // Categorize and log specific error types
    const jwtError = categorizeJWTError(error)

    // Log categorized error
    logger.error(`${method} token verification failed [${jwtError.category}]:`, jwtError.message)

    // Determine status from error category
    let status: AuthenticationMetadata['status']
    switch (jwtError.category) {
    case 'token_expired':
      status = 'token_expired'
      break
    case 'invalid_signature':
    case 'invalid_payload_format':
    case 'invalid_payload_userid':
    case 'invalid_payload_role':
    case 'invalid_payload_exp':
    case 'token_revoked':
    case 'provider_disabled':
    case 'not_active':
      status = 'token_invalid'
      break
    case 'user_not_found':
      status = 'user_not_found'
      break
    case 'user_deleted':
      status = 'user_deleted'
      break
    case 'role_mismatch':
      status = 'role_mismatch'
      break
    default:
      status = 'unauthenticated'
    }

    // Create failure metadata
    const meta = createAuthenticationMetadata(method, status, {
      warnings: [jwtError.message]
    })

    return {
      user: null,
      decoded: null,
      meta
    }
  }
}
