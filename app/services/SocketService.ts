import logger from '@main/logger'
import { Server as SocketIOServer } from 'socket.io'
import { Server as HTTPServer } from 'http'
import jwt from 'jsonwebtoken'
import { PrismaClient } from '@prisma/client'
import { getJWTSecret } from '../utils/jwtAuth'

// Interface for authenticated socket
export interface AuthenticatedSocket {
  id: string
  userId: string
  userRole: string
  userNamespace: string
  user: {
    id: string
    email: string
    firstName: string
    lastName: string
    role: string
  }
}

// Socket.io service for managing real-time connections
export class SocketService {
  private io: SocketIOServer | null = null
  private prisma: PrismaClient
  private connectedUsers: Map<string, Set<string>> = new Map()

  constructor (prisma: PrismaClient) {
    this.prisma = prisma
  }

  // Initialize Socket.io server
  initialize (httpServer: HTTPServer): void {
    const corsOrigin = this.resolveCorsOrigin()
    this.io = new SocketIOServer(httpServer, {
      cors: {
        origin: corsOrigin,
        methods: ['GET', 'POST'],
        credentials: true
      },
      transports: ['websocket', 'polling']
    })

    this.setupAuthentication()
    this.setupConnectionHandlers()

    logger.info('🔌 Socket.io service initialized')
    logger.info('🔌 Socket.io CORS origin:', corsOrigin)
  }

  // Resolve the allowed CORS origin(s) for socket.io. Prefer ALLOWED_ORIGINS (the
  // same comma-separated allow-list the HTTP/GraphQL CORS uses) so a single source
  // of truth covers every transport; fall back to FRONTEND_URL, then localhost.
  // We return an ARRAY (not '*') because credentials:true is set and a browser
  // rejects a wildcard Allow-Origin on a credentialed request; socket.io reflects
  // the matching origin from the array, which is credential-safe.
  private resolveCorsOrigin (): string[] {
    const raw = process.env.ALLOWED_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:3000'
    const origins = raw.split(',').map(o => o.trim()).filter(Boolean)
    return origins.length > 0 ? origins : ['http://localhost:3000']
  }

  // Setup JWT authentication middleware
  private setupAuthentication (): void {
    this.io?.use(async (socket: any, next) => {
      logger.info('🔐 Socket.io authentication attempt from:', socket.handshake.address)
      try {
        const rawToken = socket.handshake.auth?.token || socket.handshake.headers?.authorization

        if (!rawToken || typeof rawToken !== 'string') {
          logger.info('🔐 No token provided in Socket.io handshake')
          return next(new Error('Authentication token required'))
        }

        const bearerMatch = rawToken.match(/^\s*Bearer\s+(.+)$/i)
        const token = (bearerMatch ? bearerMatch[1] : rawToken).trim()
        if (!token) {
          logger.info('🔐 Empty token provided in Socket.io handshake')
          return next(new Error('Authentication token required'))
        }

        // Verify JWT token (throws in production if TOKENKEY missing)
        const decoded = jwt.verify(token, getJWTSecret()) as jwt.JwtPayload

        if (!decoded || typeof decoded !== 'object' || !decoded.userId || typeof decoded.userId !== 'string') {
          return next(new Error('Invalid token payload'))
        }

        const tokenRole = decoded.userRole || decoded.role
        if (!tokenRole || typeof tokenRole !== 'string') {
          return next(new Error('Invalid token payload: missing role'))
        }

        if (!decoded.exp || typeof decoded.exp !== 'number') {
          return next(new Error('Invalid token payload: missing expiration'))
        }

        if (Date.now() >= decoded.exp * 1000) {
          return next(new Error('Token has expired'))
        }

        // Fetch user from database with security-relevant fields matching jwtAuth.ts
        const user = await this.prisma.user.findUnique({
          where: { id: decoded.userId },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            deleted: true,
            tokenInvalidatedAt: true,
            identityProviderId: true
          }
        })

        if (!user) {
          return next(new Error('User not found'))
        }

        if (user.deleted) {
          return next(new Error('User account is deleted'))
        }

        if (tokenRole !== user.role) {
          return next(new Error('Token role does not match user role'))
        }

        if (user.tokenInvalidatedAt && decoded.iat && (decoded.iat * 1000) < user.tokenInvalidatedAt.getTime()) {
          return next(new Error('Token has been revoked'))
        }

        if (user.identityProviderId) {
          const provider = await this.prisma.identityProvider.findUnique({
            where: { id: user.identityProviderId },
            select: { id: true, enabled: true }
          })
          if (!provider || provider.enabled === false) {
            return next(new Error('Identity provider is disabled'))
          }
        }

        // Generate a namespace for this user session
        // Since namespace field doesn't exist in the database, we generate it per session
        const userNamespace = this.generateUserNamespace(user.id)

        // Attach user info to socket (excluding internal validation fields)
        socket.userId = user.id
        socket.userRole = user.role
        socket.userNamespace = userNamespace
        socket.user = {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role
        }

        next()
      } catch (error) {
        logger.error('🔐 Socket authentication error:', error)
        next(new Error('Authentication failed'))
      }
    })
  }

  // Setup connection event handlers
  private setupConnectionHandlers (): void {
    this.io?.on('connection', (socket: any) => {
      const authSocket = socket as AuthenticatedSocket

      logger.info(`🔌 User connected: ${authSocket.user.email} (${authSocket.id})`)

      // Track socket ID per user (supports multiple open tabs without clobbering)
      let userSockets = this.connectedUsers.get(authSocket.userId)
      if (!userSockets) {
        userSockets = new Set<string>()
        this.connectedUsers.set(authSocket.userId, userSockets)
      }
      userSockets.add(authSocket.id)

      // Join user to their personal namespace room
      socket.join(authSocket.userNamespace)

      // Join admin users to admin room (for admin-only events)
      if ((authSocket.userRole === 'ADMIN' || authSocket.userRole === 'SUPER_ADMIN')) {
        socket.join('admin')
      }

      // Handle disconnection
      socket.on('disconnect', (reason: string) => {
        logger.info(`🔌 User disconnected: ${authSocket.user.email} (${reason})`)
        const sockets = this.connectedUsers.get(authSocket.userId)
        if (sockets) {
          sockets.delete(authSocket.id)
          if (sockets.size === 0) {
            this.connectedUsers.delete(authSocket.userId)
          }
        }
      })

      // Send welcome message with namespace info
      socket.emit('connected', {
        message: 'Real-time connection established',
        namespace: authSocket.userNamespace,
        user: authSocket.user,
        timestamp: new Date().toISOString()
      })
    })
  }

  // Generate unique namespace for user (fallback for users without stored namespace)
  private generateUserNamespace (userId: string): string {
    // Format: user_<full userId>
    // SECURITY: key the personal Socket.IO room on the FULL user id. User ids are
    // v4 UUIDs, so an 8-char prefix is only 32 bits and collides at scale (birthday
    // bound ~65k users); two distinct users sharing that prefix would join the same
    // room and receive each other's per-user events (VM metrics, script results,
    // firewall/remediation payloads), breaking tenant isolation. The full id is
    // collision-free and Socket.IO room names are unbounded, so no length concern.
    return `user_${userId}`
  }

  // Send event to specific user namespace
  sendToUserNamespace (namespace: string, resource: string, action: string, payload: any): void {
    if (!this.io) {
      logger.warn('⚠️ Socket.io not initialized, cannot send event')
      return
    }

    const eventName = `${namespace}:${resource}:${action}`

    this.io.to(namespace).emit(eventName, {
      status: payload.status || 'success',
      error: payload.error || null,
      data: payload.data || null,
      timestamp: new Date().toISOString()
    })

    logger.info(`📡 Sent event ${eventName} to namespace ${namespace}`)
  }

  // Send event to specific user by userId
  sendToUser (userId: string, resource: string, action: string, payload: any): void {
    const userSockets = this.connectedUsers.get(userId)
    if (userSockets && userSockets.size > 0) {
      this.sendToUserNamespace(this.generateUserNamespace(userId), resource, action, payload)
    }
  }

  // Send event to multiple users
  sendToUsers (userIds: string[], resource: string, action: string, payload: any): void {
    userIds.forEach(userId => {
      this.sendToUser(userId, resource, action, payload)
    })
  }

  // Send event to all admin users
  sendToAdmins (resource: string, action: string, payload: any): void {
    if (!this.io) return

    const eventName = `admin:${resource}:${action}`

    this.io.to('admin').emit(eventName, {
      status: payload.status || 'success',
      error: payload.error || null,
      data: payload.data || null,
      timestamp: new Date().toISOString()
    })

    logger.info(`👑 Sent admin event ${eventName}`)
  }

  // Emit event to a specific room
  emitToRoom (room: string, eventName: string, payload: any): void {
    if (!this.io) {
      logger.warn(`⚠️ Cannot emit to room ${room}: Socket.io not initialized`)
      return
    }

    this.io.to(room).emit(eventName, payload)
    logger.info(`📡 Sent event ${eventName} to room ${room}`)
  }

  // Get connection statistics
  getStats (): { connectedUsers: number; userIds: string[] } {
    return {
      connectedUsers: this.connectedUsers.size,
      userIds: Array.from(this.connectedUsers.keys())
    }
  }

  // Get Socket.io server instance (for EventManager)
  getIO (): SocketIOServer | null {
    return this.io
  }
}

// Singleton instance
let socketService: SocketService | null = null

export const createSocketService = (prisma: PrismaClient): SocketService => {
  if (!socketService) {
    socketService = new SocketService(prisma)
  }
  return socketService
}

export const getSocketService = (): SocketService => {
  if (!socketService) {
    throw new Error('Socket service not initialized. Call createSocketService first.')
  }
  return socketService
}
