import 'reflect-metadata'
import express from 'express'
import request from 'supertest'

jest.mock('@utils/database', () => ({
  __esModule: true,
  default: {
    machine: {
      findFirst: jest.fn()
    }
  }
}))

jest.mock('@utils/jwtAuth', () => ({
  verifyRequestAuth: jest.fn()
}))

jest.mock('@utils/VirtManager/graphicPortService', () => ({
  GraphicPortService: jest.fn().mockImplementation(() => ({
    getGraphicPort: jest.fn().mockResolvedValue(5901)
  }))
}))

jest.mock('@main/permissions', () => ({
  PermissionService: jest.fn().mockImplementation(() => ({
    effectiveGrants: jest.fn().mockResolvedValue(new Map()),
    can: jest.fn()
  })),
  toScopeInstance: jest.fn((m: any) => ({ ownerId: m.userId ?? null, departmentId: m.departmentId ?? null }))
}))

jest.mock('@services/console/InfiniGpuSessionManager', () => {
  const actual = jest.requireActual('@services/console/InfiniGpuSessionManager')
  return {
    ...actual,
    checkInfiniGpuHostHealth: jest.fn().mockResolvedValue({
      healthy: true,
      url: 'http://127.0.0.1:9444/health',
      statusCode: 200
    }),
    getInfiniGpuSessionManager: jest.fn(),
    notifyHostDaemonAttach: jest.fn().mockResolvedValue(true)
  }
})

jest.mock('@services/console/VmPreviewService', () => {
  const actual = jest.requireActual('@services/console/VmPreviewService')
  return {
    ...actual,
    getVmPreviewService: jest.fn()
  }
})

import prisma from '@utils/database'
import { verifyRequestAuth } from '@utils/jwtAuth'
import { PermissionService } from '@main/permissions'
import {
  checkInfiniGpuHostHealth,
  getInfiniGpuSessionManager,
  notifyHostDaemonAttach
} from '@services/console/InfiniGpuSessionManager'
import { getVmPreviewService } from '@services/console/VmPreviewService'
import machinesRouter, { sanitizeConnectionFilename } from '@main/routes/machines'

function buildApp () {
  const app = express()
  app.use('/api/machines', machinesRouter)
  return app
}

describe('sanitizeConnectionFilename', () => {
  it('strips path separators, quotes, control chars, and leading dots', () => {
    expect(sanitizeConnectionFilename('Workstation-01', 'vm-1')).toBe('Workstation-01')
    expect(sanitizeConnectionFilename('../evil/"name"\r\n\x00test\\foo', 'vm-1')).toBe('-evil-name-test-foo')
    expect(sanitizeConnectionFilename('...', 'vm-1')).toBe('vm-1')
    expect(sanitizeConnectionFilename(null, 'vm-1')).toBe('vm-1')
    expect(sanitizeConnectionFilename('Estación 🚀 01', 'vm-1')).toBe('Estaci-n - 01')
  })
})

describe('GET /api/machines/:id/connection-file', () => {
  const originalEnv = { ...process.env }
  let canMock: jest.Mock
  let effectiveGrantsMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.INFINIGPU_ENABLED = 'true'
    process.env.INFINIGPU_TCP_PORT = '9443'
    delete process.env.GRAPHIC_HOST
    delete process.env.INFINIGPU_TLS_CERT
    delete process.env.INFINIGPU_TLS_ENABLED

    canMock = jest.fn().mockResolvedValue(true)
    effectiveGrantsMock = jest.fn().mockResolvedValue(new Map([['vm:console', 'ANY']]))
    ;(PermissionService as jest.Mock).mockImplementation(() => ({
      effectiveGrants: effectiveGrantsMock,
      can: canMock
    }))

    ;(checkInfiniGpuHostHealth as jest.Mock).mockResolvedValue({
      healthy: true,
      url: 'http://127.0.0.1:9444/health',
      statusCode: 200
    })
    ;(getInfiniGpuSessionManager as jest.Mock).mockReturnValue({
      createSession: jest.fn().mockReturnValue({
        sessionId: 'sid-123',
        jti: 'jti-123',
        ticket: 'payload.sig',
        machineId: 'vm-1',
        userId: 'user-1',
        renderNode: '/dev/dri/renderD128',
        protocol: 'infinigpu',
        fallbackSpiceLink: null,
        fallbackSpiceAvailable: false,
        createdAt: new Date('2026-12-18T18:00:00.000Z'),
        expiresAt: new Date('2026-12-18T18:01:00.000Z')
      })
    })
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('returns 401 when unauthenticated', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: null })

    const res = await request(buildApp()).get('/api/machines/vm-1/connection-file')
    expect(res.status).toBe(401)
  })

  it('returns 403 when user lacks vm:console for the machine', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'WS-1',
      internalName: 'ws-1',
      userId: 'other-user',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: { graphicProtocol: 'infinigpu' },
      node: null
    })
    canMock.mockResolvedValue(false)

    const res = await request(buildApp()).get('/api/machines/vm-1/connection-file')
    expect(res.status).toBe(403)
  })

  it('returns 400 when InfiniGPU is disabled or protocol is not infinigpu', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'WS-1',
      internalName: 'ws-1',
      userId: 'user-1',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: { graphicProtocol: 'spice' },
      node: null
    })

    const res1 = await request(buildApp()).get('/api/machines/vm-1/connection-file')
    expect(res1.status).toBe(400)

    process.env.INFINIGPU_ENABLED = 'false'
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'WS-1',
      internalName: 'ws-1',
      userId: 'user-1',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: { graphicProtocol: 'infinigpu' },
      node: null
    })

    const res2 = await request(buildApp()).get('/api/machines/vm-1/connection-file')
    expect(res2.status).toBe(400)
  })

  it('returns 503 with actionable message without minting a ticket when infinigpu-host is unreachable', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'WS-1',
      internalName: 'ws-1',
      userId: 'user-1',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: { graphicProtocol: 'infinigpu' },
      node: null
    })
    ;(checkInfiniGpuHostHealth as jest.Mock).mockResolvedValueOnce({
      healthy: false,
      url: 'http://127.0.0.1:9444/health',
      reason: 'fetch failed (ECONNREFUSED)'
    })

    const createSessionMock = jest.fn()
    ;(getInfiniGpuSessionManager as jest.Mock).mockReturnValue({ createSession: createSessionMock })

    const res = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', 'gpu.example.com:4000')

    expect(res.status).toBe(503)
    expect(res.body.code).toBe('INFINIGPU_HOST_UNAVAILABLE')
    expect(res.body.error).toContain('InfiniGPU streaming service is currently unavailable')
    expect(res.body.error).toContain('ECONNREFUSED')
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(notifyHostDaemonAttach).not.toHaveBeenCalled()
  })

  it('returns .infinibay JSON descriptor with expected headers and notifies daemon', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'Workstation "CAD"/01',
      internalName: 'ws-cad-01',
      userId: 'user-1',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: {
        graphicProtocol: 'infinigpu',
        gpuRenderNode: '/dev/dri/renderD128'
      },
      node: { role: 'master', address: '10.0.0.5' }
    })

    const res = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', 'gpu.example.com:4000')

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/^application\/x-infinibay-connection/)
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="Workstation -CAD-01.infinibay"; filename*=UTF-8''${encodeURIComponent('Workstation -CAD-01')}.infinibay`
    )
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(notifyHostDaemonAttach).toHaveBeenCalledWith('vm-1', 5901, '/dev/dri/renderD128', null)

    expect(JSON.parse(res.text)).toEqual({
      version: 1,
      type: 'infinigpu-connect',
      host: 'gpu.example.com',
      port: 9443,
      vm_id: 'vm-1',
      vm_name: 'Workstation "CAD"/01',
      tls: true,
      ticket: 'payload.sig',
      expires_at: '2026-12-18T18:01:00.000Z',
      delete_after_open: true
    })
  })

  it('emits ASCII fallback filename, RFC 5987 filename*, and nosniff for Unicode VM names', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'Estación 🚀 01',
      internalName: 'estacion-01',
      userId: 'user-1',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: { graphicProtocol: 'infinigpu' },
      node: null
    })

    const res = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', 'gpu.example.com')

    expect(res.status).toBe(200)
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="Estaci-n - 01.infinibay"; filename*=UTF-8''${encodeURIComponent('Estación 🚀 01')}.infinibay`
    )
    expect(res.headers['x-content-type-options']).toBe('nosniff')
  })

  it('derives tls from config on loopback hosts and always enables tls on remote hosts', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      name: 'WS-1',
      internalName: 'ws-1',
      userId: 'user-1',
      departmentId: null,
      goldenImageBuildId: null,
      configuration: { graphicProtocol: 'infinigpu' },
      node: null
    })

    const loopbackNoCert = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', 'localhost:4000')
    expect(loopbackNoCert.status).toBe(200)
    expect(JSON.parse(loopbackNoCert.text).tls).toBe(false)

    const loopbackIpv4 = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', '127.0.0.1:4000')
    expect(loopbackIpv4.status).toBe(200)
    expect(JSON.parse(loopbackIpv4.text).tls).toBe(false)

    process.env.INFINIGPU_TLS_CERT = '/certs/server.pem'
    const loopbackWithCert = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', 'localhost:4000')
    expect(loopbackWithCert.status).toBe(200)
    expect(JSON.parse(loopbackWithCert.text).tls).toBe(true)

    delete process.env.INFINIGPU_TLS_CERT
    process.env.INFINIGPU_TLS_ENABLED = 'true'
    const loopbackWithFlag = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', '[::1]:4000')
    expect(loopbackWithFlag.status).toBe(200)
    expect(JSON.parse(loopbackWithFlag.text).tls).toBe(true)

    delete process.env.INFINIGPU_TLS_ENABLED
    const remote = await request(buildApp())
      .get('/api/machines/vm-1/connection-file')
      .set('Host', 'gpu.example.com')
    expect(remote.status).toBe(200)
    expect(JSON.parse(remote.text).tls).toBe(true)
  })
})

describe('GET /api/machines/:id/preview.jpg', () => {
  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  let canMock: jest.Mock
  let effectiveGrantsMock: jest.Mock
  let getPreviewMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    canMock = jest.fn().mockResolvedValue(true)
    effectiveGrantsMock = jest.fn().mockResolvedValue(new Map([['vm:view', 'ANY']]))
    ;(PermissionService as jest.Mock).mockImplementation(() => ({
      effectiveGrants: effectiveGrantsMock,
      can: canMock
    }))

    getPreviewMock = jest.fn().mockResolvedValue({
      bytes: sampleJpeg,
      contentType: 'image/jpeg',
      format: 'jpeg',
      etag: '"thumb-5-12345678"',
      frameSeq: 5,
      privacyApplied: 'windows',
      capturedAtIso: '2026-12-26T18:00:00.000Z',
      width: 640,
      height: 360,
      cacheHit: false
    })
    ;(getVmPreviewService as jest.Mock).mockReturnValue({
      getPreview: getPreviewMock
    })
  })

  it('returns 401 when unauthenticated', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: null })
    const res = await request(buildApp()).get('/api/machines/vm-1/preview.jpg')
    expect(res.status).toBe(401)
  })

  it('returns 403 when user lacks vm:view permission', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      status: 'running',
      userId: 'other-user',
      departmentId: null
    })
    canMock.mockResolvedValue(false)

    const res = await request(buildApp()).get('/api/machines/vm-1/preview.jpg')
    expect(res.status).toBe(403)
  })

  it('returns 404 without calling upstream when machine is off', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      status: 'off',
      userId: 'user-1',
      departmentId: null
    })

    const res = await request(buildApp()).get('/api/machines/vm-1/preview.jpg')
    expect(res.status).toBe(404)
    expect(getPreviewMock).not.toHaveBeenCalled()
  })

  it('serves virtual JPEG from RAM with privacy headers, blocks non-owner downgrade, and honors If-None-Match', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'admin-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: 'vm-1',
      status: 'running',
      userId: 'teammate-2',
      departmentId: null
    })

    // Non-owner attempting ?privacy=none must still get server-enforced 'windows' blur
    const res = await request(buildApp()).get('/api/machines/vm-1/preview.jpg?privacy=none')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/image\/jpeg/)
    expect(res.headers.etag).toBe('"thumb-5-12345678"')
    expect(res.headers['x-infinibay-privacy-applied']).toBe('windows')
    expect(Buffer.isBuffer(res.body) && res.body.equals(sampleJpeg)).toBe(true)
    expect(getPreviewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        machineId: 'vm-1',
        format: 'jpeg',
        privacyMode: 'windows'
      })
    )

    // Matching ETag returns 304 Not Modified with empty body
    const notModified = await request(buildApp())
      .get('/api/machines/vm-1/preview.jpg')
      .set('If-None-Match', '"thumb-5-12345678"')
    expect(notModified.status).toBe(304)
  })
})
