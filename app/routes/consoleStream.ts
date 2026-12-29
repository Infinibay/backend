import { IncomingMessage, Server } from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { Duplex } from 'node:stream'
import { Request } from 'express'
import { WebSocketServer, WebSocket, RawData } from 'ws'
import logger from '@main/logger'
import prisma from '@utils/database'
import { verifyRequestAuth } from '@utils/jwtAuth'
import { GraphicPortService } from '@utils/VirtManager/graphicPortService'
import { PermissionService, toScopeInstance } from '@main/permissions'
import {
  checkInfiniGpuHostHealth,
  getInfiniGpuSessionManager,
  InfiniGpuHostUnavailableError,
  notifyHostDaemonAttach
} from '@services/console/InfiniGpuSessionManager'
import { GOLDEN_IMAGE_BUILD_BUSY_MESSAGE } from '../constants/machine-status'

const debug = logger.child({ module: 'console-stream' })

const FRAME_MAGIC = Buffer.from('IGPU', 'ascii')
const PROTOCOL_VERSION = 1
const HEADER_LEN = 16
const VIDEO_META_LEN = 26
const MAX_PAYLOAD_LEN = 64 * 1024 * 1024
const PRE_AUTH_MAX_PAYLOAD_LEN = 16 * 1024
const MAX_WS_MESSAGE_BYTES = 64 * 1024
const AUTH_TIMEOUT_MS = 10_000
const SOFT_WS_BACKPRESSURE_BYTES = 4 * 1024 * 1024
const HARD_WS_BACKPRESSURE_BYTES = 16 * 1024 * 1024

const STREAM_PATH_RE = /^\/api\/machines\/([^/]+)\/stream\/?$/

const MSG_TYPE = {
  AUTH_HELLO: 0x01,
  AUTH_ACK: 0x02,
  VIDEO_FRAME: 0x10,
  INPUT_EVENT: 0x20,
  PING: 0x40,
  PONG: 0x41
} as const

interface DecodedFrame {
  msgType: number
  flags: number
  seq: number
  payload: Buffer
}

interface AuthAckPayload {
  ok: boolean
  session_id?: string
  gpu_index?: number
  gpu_name?: string
  render_node?: string
  codec?: string
  width?: number
  height?: number
  fps?: number
  error?: string | null
}

type ValidatedInputEvent =
  | { type: 'mouse_move', x: number, y: number, absolute: boolean }
  | { type: 'mouse_button', button: number, pressed: boolean }
  | { type: 'mouse_wheel', dx: number, dy: number }
  | { type: 'key', scancode: number, pressed: boolean }
  | { type: 'resize', width: number, height: number }

interface StreamQueryOptions {
  token: string | null
  width?: number
  height?: number
  fps?: number
}

function clampInt (value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

function parseOptionalIntParam (raw: string | null, min: number, max: number): number | undefined {
  if (!raw) return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return undefined
  return Math.min(max, Math.max(min, parsed))
}

function parseRequestTarget (rawUrl: string | undefined): { machineId: string, query: StreamQueryOptions } | null {
  if (!rawUrl) return null
  const qIndex = rawUrl.indexOf('?')
  const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl
  const match = STREAM_PATH_RE.exec(pathname)
  if (!match) return null

  let machineId: string
  try {
    machineId = decodeURIComponent(match[1]).trim()
  } catch {
    return null
  }
  if (!machineId) return null

  const rawQuery = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : ''
  const params = new URLSearchParams(rawQuery)
  const rawToken = params.get('token')?.trim() ?? ''
  const token = rawToken ? rawToken.replace(/^Bearer\s+/i, '').trim() : null

  return {
    machineId,
    query: {
      token: token || null,
      width: parseOptionalIntParam(params.get('width'), 640, 3840),
      height: parseOptionalIntParam(params.get('height'), 480, 2160),
      fps: parseOptionalIntParam(params.get('fps'), 10, 120)
    }
  }
}

function parseHostAddr (raw: string | undefined): { host: string, port: number } {
  const value = (raw ?? '').trim() || '127.0.0.1:9443'
  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']')
    if (closeIdx > 1) {
      const host = value.slice(1, closeIdx)
      const portStr = value.slice(closeIdx + 1).replace(/^:/, '')
      const port = Number.parseInt(portStr, 10)
      return { host, port: Number.isFinite(port) && port > 0 ? port : 9443 }
    }
  }
  const lastColon = value.lastIndexOf(':')
  if (lastColon > 0) {
    const host = value.slice(0, lastColon).trim() || '127.0.0.1'
    const port = Number.parseInt(value.slice(lastColon + 1), 10)
    return { host, port: Number.isFinite(port) && port > 0 ? port : 9443 }
  }
  return { host: value, port: 9443 }
}

function shouldUseHostTls (): boolean {
  return Boolean(process.env.INFINIGPU_TLS_CERT?.trim()) || process.env.INFINIGPU_TLS_ENABLED === 'true'
}

function encodeFrame (msgType: number, seq: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(HEADER_LEN)
  FRAME_MAGIC.copy(header, 0)
  header.writeUInt8(PROTOCOL_VERSION, 4)
  header.writeUInt8(msgType, 5)
  header.writeUInt16LE(0, 6)
  header.writeUInt32LE(payload.length, 8)
  header.writeUInt32LE(seq >>> 0, 12)
  return Buffer.concat([header, payload])
}

function encodeJsonFrame (msgType: number, seq: number, body: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  return encodeFrame(msgType, seq, payload)
}

function validateInputEvent (raw: unknown): ValidatedInputEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  switch (obj.type) {
  case 'mouse_move': {
    const x = clampInt(obj.x, -32768, 32768)
    const y = clampInt(obj.y, -32768, 32768)
    if (x === null || y === null || typeof obj.absolute !== 'boolean') return null
    return { type: 'mouse_move', x, y, absolute: obj.absolute }
  }
  case 'mouse_button': {
    const button = clampInt(obj.button, 0, 255)
    if (button === null || typeof obj.pressed !== 'boolean') return null
    return { type: 'mouse_button', button, pressed: obj.pressed }
  }
  case 'mouse_wheel': {
    const dx = clampInt(obj.dx ?? 0, -32768, 32767)
    const dy = clampInt(obj.dy ?? 0, -32768, 32767)
    if (dx === null || dy === null) return null
    return { type: 'mouse_wheel', dx, dy }
  }
  case 'key': {
    const scancode = clampInt(obj.scancode, 1, 0xffffffff)
    if (scancode === null || typeof obj.pressed !== 'boolean') return null
    return { type: 'key', scancode, pressed: obj.pressed }
  }
  case 'resize': {
    const width = clampInt(obj.width, 640, 3840)
    const height = clampInt(obj.height, 480, 2160)
    if (width === null || height === null) return null
    return { type: 'resize', width: width & ~1, height: height & ~1 }
  }
  default:
    return null
  }
}

function rejectUpgrade (socket: Duplex, statusCode: number, message: string): void {
  if (socket.destroyed) return
  const reasonMap: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    409: 'Conflict',
    500: 'Internal Server Error'
  }
  const reason = reasonMap[statusCode] || 'Error'
  const body = JSON.stringify({ error: message })
  const response =
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Connection: close\r\n' +
    '\r\n' +
    body
  try {
    socket.write(response, () => {
      socket.destroy()
    })
  } catch {
    socket.destroy()
  }
}

function sendWsJson (ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return
  try {
    ws.send(JSON.stringify(payload))
  } catch {
    // Ignore send errors on closing sockets
  }
}

function rawDataToString (data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function bridgeWebSocketToHost (
  ws: WebSocket,
  machineId: string,
  ticket: string,
  query: StreamQueryOptions
): void {
  const { host, port } = parseHostAddr(process.env.INFINIGPU_HOST_ADDR)
  const useTls = shouldUseHostTls()
  const upstream: net.Socket | tls.TLSSocket = useTls
    ? tls.connect({
      host,
      port,
      rejectUnauthorized: process.env.INFINIGPU_TLS_INSECURE !== 'true' && process.env.NODE_ENV === 'production'
    })
    : net.createConnection({ host, port })

  upstream.setNoDelay(true)

  let authenticated = false
  let closed = false
  let seq = 1
  let pendingBuf: Buffer = Buffer.alloc(0)

  const cleanup = (wsCloseCode?: number, wsCloseReason?: string): void => {
    if (closed) return
    closed = true
    clearTimeout(authTimer)
    getInfiniGpuSessionManager().revokeSession(ticket)
    if (!upstream.destroyed) {
      upstream.destroy()
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        if (wsCloseCode !== undefined) {
          ws.close(wsCloseCode, (wsCloseReason ?? '').slice(0, 120))
        } else {
          ws.close()
        }
      } catch {
        ws.terminate()
      }
    }
  }

  const fail = (message: string, closeCode = 1011): void => {
    if (closed) return
    sendWsJson(ws, { type: 'error', message })
    cleanup(closeCode, message)
  }

  const authTimer = setTimeout(() => {
    if (!authenticated) {
      debug.warn(`Timed out waiting for AuthAck from InfiniGPU host for machine ${machineId}`)
      fail('Timed out connecting to InfiniGPU host', 1011)
    }
  }, AUTH_TIMEOUT_MS)

  const sendHello = (): void => {
    if (closed) return
    const hello: Record<string, unknown> = {
      ticket,
      client_kind: 'viewer',
      vm_id: machineId,
      preferred_codec: 'H264'
    }
    if (query.width !== undefined) hello.width = query.width & ~1
    if (query.height !== undefined) hello.height = query.height & ~1
    if (query.fps !== undefined) hello.fps = query.fps
    upstream.write(encodeJsonFrame(MSG_TYPE.AUTH_HELLO, seq++, hello))
  }

  if (useTls) {
    upstream.once('secureConnect', sendHello)
  } else {
    upstream.once('connect', sendHello)
  }

  const handleFrame = (frame: DecodedFrame): void => {
    if (!authenticated) {
      if (frame.msgType !== MSG_TYPE.AUTH_ACK) {
        fail(`Unexpected handshake message 0x${frame.msgType.toString(16)}`, 1002)
        return
      }
      let ack: AuthAckPayload
      try {
        ack = JSON.parse(frame.payload.toString('utf8')) as AuthAckPayload
      } catch {
        fail('Invalid authentication acknowledgement from InfiniGPU host', 1002)
        return
      }
      if (!ack.ok) {
        fail(ack.error || 'InfiniGPU host rejected the session', 1008)
        return
      }
      authenticated = true
      clearTimeout(authTimer)
      sendWsJson(ws, {
        type: 'ready',
        width: ack.width ?? 1280,
        height: ack.height ?? 720,
        codec: ack.codec ?? 'H264',
        fps: ack.fps ?? 60,
        gpuName: ack.gpu_name ?? ''
      })
      return
    }

    switch (frame.msgType) {
    case MSG_TYPE.VIDEO_FRAME: {
      if (ws.readyState !== WebSocket.OPEN || frame.payload.length < VIDEO_META_LEN) {
        return
      }
      const isKeyframe = (frame.payload[25] & 1) !== 0
      const buffered = ws.bufferedAmount
      if ((!isKeyframe && buffered > SOFT_WS_BACKPRESSURE_BYTES) || buffered > HARD_WS_BACKPRESSURE_BYTES) {
        return
      }
      ws.send(frame.payload, { binary: true })
      break
    }
    case MSG_TYPE.PING: {
      if (!upstream.destroyed) {
        upstream.write(encodeFrame(MSG_TYPE.PONG, frame.seq, frame.payload))
      }
      break
    }
    default:
      // Ignore auxiliary frames (audio, cursor, clipboard, etc.) in the lightweight video relay
      break
    }
  }

  upstream.on('data', (chunk: Buffer) => {
    if (closed) return
    pendingBuf = pendingBuf.length === 0 ? chunk : Buffer.concat([pendingBuf, chunk])

    let offset = 0
    while (pendingBuf.length - offset >= HEADER_LEN) {
      if (
        pendingBuf[offset] !== FRAME_MAGIC[0] ||
        pendingBuf[offset + 1] !== FRAME_MAGIC[1] ||
        pendingBuf[offset + 2] !== FRAME_MAGIC[2] ||
        pendingBuf[offset + 3] !== FRAME_MAGIC[3]
      ) {
        fail('Invalid protocol frame from InfiniGPU host', 1002)
        return
      }
      const version = pendingBuf.readUInt8(offset + 4)
      if (version !== PROTOCOL_VERSION) {
        fail(`Unsupported InfiniGPU protocol version ${version}`, 1002)
        return
      }
      const msgType = pendingBuf.readUInt8(offset + 5)
      const flags = pendingBuf.readUInt16LE(offset + 6)
      const payloadLen = pendingBuf.readUInt32LE(offset + 8)
      const frameSeq = pendingBuf.readUInt32LE(offset + 12)
      const maxAllowed = authenticated ? MAX_PAYLOAD_LEN : PRE_AUTH_MAX_PAYLOAD_LEN
      if (payloadLen > maxAllowed) {
        fail('InfiniGPU host frame exceeds maximum allowed size', 1009)
        return
      }
      if (pendingBuf.length - offset < HEADER_LEN + payloadLen) {
        break
      }
      const payload = pendingBuf.subarray(offset + HEADER_LEN, offset + HEADER_LEN + payloadLen)
      offset += HEADER_LEN + payloadLen
      handleFrame({ msgType, flags, seq: frameSeq, payload })
      if (closed) return
    }

    if (offset >= pendingBuf.length) {
      pendingBuf = Buffer.alloc(0)
    } else if (offset > 0) {
      // Copy the small trailing fragment so the larger incoming slab can be GC'd
      pendingBuf = Buffer.from(pendingBuf.subarray(offset))
    }
  })

  upstream.on('error', (err) => {
    if (closed) return
    debug.error(`InfiniGPU TCP relay error for machine ${machineId}:`, err)
    fail('Could not reach InfiniGPU streaming host', 1011)
  })

  upstream.on('close', () => {
    if (closed) return
    if (!authenticated) {
      fail('InfiniGPU host closed the connection before authenticating', 1011)
    } else {
      cleanup(1000, 'Stream ended')
    }
  })

  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (closed || !authenticated || isBinary || upstream.destroyed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(rawDataToString(data))
    } catch {
      return
    }
    if (parsed && typeof parsed === 'object' && (parsed as { type?: unknown }).type === 'ping') {
      sendWsJson(ws, { type: 'pong' })
      return
    }
    const event = validateInputEvent(parsed)
    if (!event) return
    upstream.write(encodeJsonFrame(MSG_TYPE.INPUT_EVENT, seq++, event))
  })

  ws.on('error', (err) => {
    if (closed) return
    debug.warn(`Console stream WebSocket error for machine ${machineId}:`, err)
    cleanup()
  })

  ws.on('close', () => {
    cleanup()
  })
}

async function handleConsoleStreamUpgrade (
  wss: WebSocketServer,
  machineId: string,
  query: StreamQueryOptions,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer
): Promise<void> {
  const onSocketError = (): void => {
    // Prevent unhandled error events while awaiting auth/DB checks
  }
  socket.on('error', onSocketError)

  try {
    const authReq = (query.token && !request.headers.authorization)
      ? Object.assign(Object.create(request), {
        headers: { ...request.headers, authorization: `Bearer ${query.token}` }
      }) as Request
      : request as unknown as Request

    const { user } = await verifyRequestAuth(authReq, { method: 'fallback' })
    if (socket.destroyed) return
    if (!user) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    const permissionService = new PermissionService(prisma)
    const grants = await permissionService.effectiveGrants(user.id)

    const machine = await prisma.machine.findFirst({
      where: { id: machineId },
      include: { configuration: true, node: true }
    })
    if (socket.destroyed) return

    if (!machine) {
      const hasAny = await permissionService.can(user.id, 'vm:console', null, grants, 'ANY')
      rejectUpgrade(socket, hasAny ? 404 : 403, hasAny ? 'Machine not found' : 'Not authorized: requires vm:console')
      return
    }

    const allowed = await permissionService.can(user.id, 'vm:console', toScopeInstance(machine), grants)
    if (!allowed) {
      rejectUpgrade(socket, 403, 'Not authorized: requires vm:console')
      return
    }

    if (machine.goldenImageBuildId != null) {
      rejectUpgrade(socket, 409, GOLDEN_IMAGE_BUILD_BUSY_MESSAGE)
      return
    }

    if (!machine.configuration) {
      rejectUpgrade(socket, 400, 'Machine has no graphics configuration')
      return
    }

    const storedProtocol = machine.configuration.graphicProtocol || 'vnc'
    const infiniGpuEnabled = (process.env.INFINIGPU_ENABLED ?? 'false').toLowerCase() === 'true'
    if (!infiniGpuEnabled || storedProtocol !== 'infinigpu') {
      rejectUpgrade(socket, 400, 'InfiniGPU is not enabled for this machine')
      return
    }

    const port = await new GraphicPortService(prisma).getGraphicPort(machine.internalName, storedProtocol)
    if (socket.destroyed) return
    if (port === -1) {
      debug.error(`Invalid graphics port (-1) for VM ${machine.id} (${machine.name})`)
      rejectUpgrade(socket, 400, 'Graphics connection not available')
      return
    }

    const hostHealth = await checkInfiniGpuHostHealth()
    if (socket.destroyed) return
    if (!hostHealth.healthy) {
      const unavailableErr = new InfiniGpuHostUnavailableError(
        hostHealth.url,
        hostHealth.reason ?? 'unreachable'
      )
      debug.warn(
        `Refusing InfiniGPU stream ticket for VM ${machine.id}: infinigpu-host unreachable at ${hostHealth.url} (${hostHealth.reason ?? 'unreachable'})`
      )
      rejectUpgrade(socket, 503, unavailableErr.message)
      return
    }

    const session = getInfiniGpuSessionManager().createSession({
      machineId: machine.id,
      userId: user.id,
      renderNode: machine.configuration.gpuRenderNode ?? null
    })

    await notifyHostDaemonAttach(
      machine.id,
      port,
      machine.configuration.gpuRenderNode ?? null,
      machine.configuration.qmpSocketPath ?? null
    )
    if (socket.destroyed) {
      getInfiniGpuSessionManager().revokeSession(session.ticket)
      return
    }

    socket.off('error', onSocketError)
    wss.handleUpgrade(request, socket, head, (ws) => {
      bridgeWebSocketToHost(ws, machine.id, session.ticket, query)
    })
  } catch (error) {
    socket.off('error', onSocketError)
    debug.error(`Failed to establish console stream for machine ${machineId}:`, error)
    rejectUpgrade(socket, 500, 'Failed to establish console stream')
  }
}

/**
 * Attaches the WebSocket relay for `GET /api/machines/:id/stream` onto the HTTP
 * server. Non-matching paths are ignored so `/graphql` and `/socket.io` upgrades
 * proceed unaffected.
 */
export function attachConsoleStreamServer (httpServer: Server): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE_BYTES
  })

  httpServer.on('upgrade', (request, socket, head) => {
    const target = parseRequestTarget(request.url)
    if (!target) return
    void handleConsoleStreamUpgrade(wss, target.machineId, target.query, request, socket, head).catch((err) => {
      debug.error(`Unhandled upgrade error for machine ${target.machineId}:`, err)
      rejectUpgrade(socket, 500, 'Internal Server Error')
    })
  })

  logger.info('🖥️ InfiniGPU browser stream relay (WebSocket) configured on /api/machines/:id/stream')
  return wss
}
