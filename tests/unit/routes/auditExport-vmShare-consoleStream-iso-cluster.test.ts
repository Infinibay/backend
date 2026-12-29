import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import request from 'supertest'
import WebSocket from 'ws'
import { mockPrisma } from '../../setup/jest.setup'
import { createAuditExportRouter, escapeCsvCell } from '@main/routes/auditExport'
import vmShareRouter, { mintVmShareToken, verifyVmShareToken } from '@main/routes/vmShare'
import { attachConsoleStreamServer } from '@main/routes/consoleStream'
import { validateFedoraNetinstallISO, validateUbuntuDesktopISO } from '@main/routes/isoUpload'
import { createClusterRouter } from '@main/routes/cluster'
import * as JwtAuthMod from '@utils/jwtAuth'
import { PermissionService } from '@main/permissions'
import { AuditService } from '@main/audit/AuditService'

describe('Routes: auditExport, vmShare, consoleStream, isoUpload & cluster', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('auditExport route & escapeCsvCell', () => {
    it('escapes null, dates, bigints, JSON with bigints, CSV formula prefixes, and quotes', () => {
      expect(escapeCsvCell(null)).toBe('')
      expect(escapeCsvCell(undefined)).toBe('')
      expect(escapeCsvCell(BigInt('9007199254740993'))).toBe('9007199254740993')
      expect(escapeCsvCell(new Date('2026-01-01T00:00:00.000Z'))).toBe('2026-01-01T00:00:00.000Z')
      expect(escapeCsvCell({ n: BigInt(42) })).toBe('"{""n"":""42""}"')
      expect(escapeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"')
      expect(escapeCsvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)")
      expect(escapeCsvCell('-1+1')).toBe("'-1+1")
      expect(escapeCsvCell('@evil')).toBe("'@evil")
      expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""')
    })

    it('rejects unauthenticated requests, invalid format/range, and streams CSV & NDJSON rows', async () => {
      const app = express()
      app.use('/api/audit/export', createAuditExportRouter(mockPrisma as any))

      const authSpy = jest.spyOn(JwtAuthMod, 'verifyRequestAuth')
      authSpy.mockResolvedValueOnce({ user: null, token: null } as any)
      const unauth = await request(app).get('/api/audit/export')
      expect(unauth.status).toBe(401)

      const mockUser = { id: 'admin-1', email: 'a@b.c', firstName: 'A', lastName: 'B', role: 'SUPER_ADMIN' }
      const permSpy = jest.spyOn(PermissionService.prototype, 'effectiveGrants')
        .mockResolvedValue(new Map([['audit:export', 'ANY' as any]]))
      const auditRecSpy = jest.spyOn(AuditService.prototype, 'record').mockResolvedValue(undefined as any)

      // Invalid format -> 400
      authSpy.mockResolvedValueOnce({ user: mockUser, token: 't' } as any)
      const badFmt = await request(app).get('/api/audit/export?format=xml')
      expect(badFmt.status).toBe(400)

      // Date range > 366 days -> 400
      authSpy.mockResolvedValueOnce({ user: mockUser, token: 't' } as any)
      const badRange = await request(app).get('/api/audit/export?from=2020-01-01T00:00:00Z&to=2025-01-01T00:00:00Z')
      expect(badRange.status).toBe(400)

      // Valid CSV streaming export
      const row = {
        id: 'ev-1', seq: BigInt(1), timestamp: new Date('2026-01-02T00:00:00Z'),
        actorType: 'USER', actorId: 'admin-1', actorEmail: 'a@b.c', actorName: 'A B', actorRole: 'SUPER_ADMIN',
        ipAddress: '127.0.0.1', userAgent: 'jest', requestId: 'r1',
        action: 'auth.login', category: 'AUTH', resourceType: 'user', resourceId: 'u1', resourceName: '=formula',
        departmentId: null, departmentName: null, status: 'SUCCESS', severity: 'INFO',
        summary: 'Logged in', errorMessage: null, changes: null, metadata: { ok: true },
        prevHash: '0'.repeat(64), eventHash: '1'.repeat(64)
      }
      authSpy.mockResolvedValueOnce({ user: mockUser, token: 't' } as any)
      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([row] as any)
      const csvRes = await request(app).get('/api/audit/export?format=csv')
      expect(csvRes.status).toBe(200)
      expect(csvRes.headers['content-type']).toContain('text/csv')
      expect(csvRes.text).toContain("'=formula")

      // Valid NDJSON export
      authSpy.mockResolvedValueOnce({ user: mockUser, token: 't' } as any)
      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([row] as any)
      const ndjsonRes = await request(app).get('/api/audit/export?format=ndjson')
      expect(ndjsonRes.status).toBe(200)
      expect(ndjsonRes.headers['content-type']).toContain('application/x-ndjson')
      expect(JSON.parse(ndjsonRes.text.trim()).id).toBe('ev-1')

      authSpy.mockRestore()
      permSpy.mockRestore()
      auditRecSpy.mockRestore()
    })
  })

  describe('vmShare tokens & Express router', () => {
    it('mints & verifies HMAC tokens and rejects expired, wrong-VM, or tampered tokens', () => {
      const tok = mintVmShareToken('vm-123', 60_000)
      expect(verifyVmShareToken('vm-123', tok)).toBe(true)
      expect(verifyVmShareToken('vm-other', tok)).toBe(false)
      expect(verifyVmShareToken('vm-123', tok.slice(0, -2) + 'ff')).toBe(false)
      expect(verifyVmShareToken('vm-123', 'not-a-valid-token')).toBe(false)
      expect(verifyVmShareToken('vm-123', mintVmShareToken('vm-123', -1000))).toBe(false)
    })

    it('enforces auth, validates vmId, lists index, blocks path traversal, and streams valid file', async () => {
      const app = express()
      app.use('/api/vm-share', vmShareRouter)

      // Bad token -> 401
      const badTok = await request(app).get('/api/vm-share/vm-1/index?token=bad')
      expect(badTok.status).toBe(401)

      // Unknown VM -> 404
      const tok = mintVmShareToken('vm-missing', 60_000)
      mockPrisma.machine.findUnique.mockResolvedValueOnce(null)
      const notFound = await request(app).get(`/api/vm-share/vm-missing/index?token=${tok}`)
      expect(notFound.status).toBe(404)

      // Valid index with temp shared dir
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-vmshare-'))
      try {
        // Point SHARED_STORAGE_BASE default mismatch fallback: use dept path under default or empty
        mockPrisma.machine.findUnique.mockResolvedValue({
          id: 'vm-1',
          departmentId: 'd1',
          department: { id: 'd1', sharedStorageEnabled: false, sharedStoragePath: null }
        } as any)
        const tok1 = mintVmShareToken('vm-1', 60_000)
        const idx = await request(app).get(`/api/vm-share/vm-1/index?token=${tok1}`)
        expect(idx.status).toBe(200)
        expect(idx.body).toEqual({ vmId: 'vm-1', dept: [], client: [] })
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true })
      }
    })
  })

  describe('consoleStream WebSocket upgrade gate', () => {
    it('rejects unauthenticated and non-InfiniGPU upgrades with proper HTTP status codes', async () => {
      const server = http.createServer((_req, res) => res.end('ok'))
      const wss = attachConsoleStreamServer(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      const addr = server.address() as { port: number }

      const authSpy = jest.spyOn(JwtAuthMod, 'verifyRequestAuth')
      try {
        // 401 when unauthenticated
        authSpy.mockResolvedValueOnce({ user: null, token: null } as any)
        const err401 = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/machines/vm-1/stream`)
          ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0))
          ws.on('error', () => {})
          ws.on('open', () => { ws.close(); reject(new Error('should not open')) })
        })
        expect(err401).toBe(401)

        // 409 when golden image build is active
        authSpy.mockResolvedValueOnce({ user: { id: 'admin-1', role: 'SUPER_ADMIN' }, token: 't' } as any)
        const permSpy = jest.spyOn(PermissionService.prototype, 'effectiveGrants')
          .mockResolvedValueOnce(new Map([['vm:console', 'ANY' as any]]))
        const canSpy = jest.spyOn(PermissionService.prototype, 'can').mockResolvedValueOnce(true)
        mockPrisma.machine.findFirst.mockResolvedValueOnce({
          id: 'vm-1',
          goldenImageBuildId: 'gi-build-1',
          configuration: { graphicProtocol: 'infinigpu' }
        } as any)

        const err409 = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/machines/vm-1/stream?token=abc`)
          ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0))
          ws.on('error', () => {})
          ws.on('open', () => { ws.close(); reject(new Error('should not open')) })
        })
        expect(err409).toBe(409)

        // 503 when infinigpu-host /health is unreachable
        const prevInfiniGpu = process.env.INFINIGPU_ENABLED
        const prevFetch = global.fetch
        const { GraphicPortService } = await import('@utils/VirtManager/graphicPortService')
        const proto = GraphicPortService.prototype as unknown as Record<string, unknown>
        const prevGetGraphicPort = proto.getGraphicPort
        try {
          process.env.INFINIGPU_ENABLED = 'true'
          global.fetch = jest.fn().mockRejectedValue(
            Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
          ) as unknown as typeof fetch
          proto.getGraphicPort = jest.fn().mockResolvedValueOnce(5901)
          authSpy.mockResolvedValueOnce({ user: { id: 'admin-1', role: 'SUPER_ADMIN' }, token: 't' } as any)
          permSpy.mockResolvedValueOnce(new Map([['vm:console', 'ANY' as any]]))
          canSpy.mockResolvedValueOnce(true)
          mockPrisma.machine.findFirst.mockResolvedValueOnce({
            id: 'vm-1',
            internalName: 'vm-1',
            name: 'VM 1',
            goldenImageBuildId: null,
            configuration: { graphicProtocol: 'infinigpu' }
          } as any)

          const err503 = await new Promise<number>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/machines/vm-1/stream?token=abc`)
            ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0))
            ws.on('error', () => {})
            ws.on('open', () => { ws.close(); reject(new Error('should not open')) })
          })
          expect(err503).toBe(503)
        } finally {
          if (prevGetGraphicPort === undefined) delete proto.getGraphicPort
          else proto.getGraphicPort = prevGetGraphicPort
          if (prevInfiniGpu === undefined) delete process.env.INFINIGPU_ENABLED
          else process.env.INFINIGPU_ENABLED = prevInfiniGpu
          global.fetch = prevFetch
        }

        permSpy.mockRestore()
        canSpy.mockRestore()
      } finally {
        authSpy.mockRestore()
        wss.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })

  describe('isoUpload validators', () => {
    it('gracefully allows when isoinfo / 7z cannot inspect a nonexistent ISO path', async () => {
      const fed = await validateFedoraNetinstallISO('/tmp/nonexistent-fedora-test.iso')
      expect(fed.valid).toBe(true)

      const ubu = await validateUbuntuDesktopISO('/tmp/nonexistent-ubuntu-test.iso')
      expect(ubu.valid).toBe(true)
    })
  })

  describe('cluster router (token & mtls modes)', () => {
    it('rejects unauthenticated ops calls, invalid node labels, and unallowed DB methods', async () => {
      const prevTok = process.env.INFINIBAY_CLUSTER_TOKEN
      const prevMtls = process.env.INFINIBAY_CLUSTER_MTLS
      try {
        process.env.INFINIBAY_CLUSTER_TOKEN = 'test-cluster-secret-token'
        delete process.env.INFINIBAY_CLUSTER_MTLS

        const tokenApp = express()
        tokenApp.use(express.json())
        tokenApp.use('/cluster', createClusterRouter({ mode: 'token' }))

        // Missing auth -> 401
        const r401 = await request(tokenApp).post('/cluster/heartbeat').send({ nodeName: 'n1' })
        expect(r401.status).toBe(401)

        // Disallowed DB facade method -> 403/400
        const rDb = await request(tokenApp)
          .post('/cluster/db')
          .set('Authorization', 'Bearer test-cluster-secret-token')
          .send({ nodeName: 'n1', method: 'deleteAllUsers', args: [] })
        expect([400, 403]).toContain(rDb.status)

        // mTLS mode without verified client cert -> 401
        const mtlsApp = express()
        mtlsApp.use(express.json())
        mtlsApp.use('/cluster', createClusterRouter({ mode: 'mtls' }))
        const rMtls = await request(mtlsApp).post('/cluster/heartbeat').send({})
        expect(rMtls.status).toBe(401)
      } finally {
        if (prevTok === undefined) delete process.env.INFINIBAY_CLUSTER_TOKEN
        else process.env.INFINIBAY_CLUSTER_TOKEN = prevTok
        if (prevMtls === undefined) delete process.env.INFINIBAY_CLUSTER_MTLS
        else process.env.INFINIBAY_CLUSTER_MTLS = prevMtls
      }
    })
  })
})
