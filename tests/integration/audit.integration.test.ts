import 'reflect-metadata'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { graphql, type GraphQLSchema } from 'graphql'
import { buildSchema } from 'type-graphql'
import { PermissionScope } from '@prisma/client'

// Point @utils/database at the real testPrisma singleton BEFORE importing modules
// that read the default prisma client (jwtAuth, auditExport, AuditService).
jest.mock('@utils/database', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createTestPrismaClient } = require('../setup/prisma-test-client')
  return {
    __esModule: true,
    default: createTestPrismaClient().prisma
  }
})

import { createTestPrismaClient } from '../setup/prisma-test-client'
import { createDepartment, createMachine, createUser } from '../setup/db-factories'
import {
  createRoleWithGrants,
  createSuperAdminUser,
  createUserWithRoleId,
  seedSystemRoles
} from '../setup/permission-factories'
import {
  AUDIT_ACTIONS,
  AUDIT_REDACTED,
  AuditService,
  getAuditService,
  parseTrustProxy
} from '@main/audit'
import { buildAuditWhere } from '@main/audit/queryBuilder'
import { AuditRetentionJob } from '@main/crons/AuditRetention'
import { AuditResolver } from '@main/graphql/resolvers/AuditResolver'
import { PermissionService } from '@main/permissions'
import { createAuditExportRouter } from '@main/routes/auditExport'
import type { InfinibayContext } from '@utils/context'
import { pubsub } from '@utils/pubsub'
import { verifyAuditChain } from '../../scripts/verify-audit-chain'

const prisma = createTestPrismaClient().prisma
const TEST_TOKEN_KEY = 'test-secret-key-at-least-32-chars-long-for-audit-tests'

function signAccessToken (user: { id: string, role: string }): string {
  return jwt.sign(
    { userId: user.id, userRole: user.role },
    process.env.TOKENKEY || TEST_TOKEN_KEY,
    { expiresIn: '1h' }
  )
}

function getSqlState (error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const err = error as { code?: unknown, meta?: { code?: unknown } }
  if (typeof err.meta?.code === 'string') return err.meta.code
  if (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) && !err.code.startsWith('P')) {
    return err.code
  }
  const msg = error instanceof Error ? error.message : String(error)
  const match = msg.match(/\b(42501)\b/)
  return match ? match[1] : undefined
}

async function expectSqlState (fn: () => Promise<unknown>, expected: string): Promise<void> {
  let caught: unknown
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeDefined()
  expect(getSqlState(caught)).toBe(expected)
}

async function waitFor<T> (
  predicate: () => Promise<T | null | undefined>,
  timeoutMs = 3000,
  intervalMs = 25
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null && value !== undefined) {
      return value
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function buildExportApp () {
  const app = express()
  app.use('/api/audit/export', createAuditExportRouter(prisma))
  return app
}

describe('Audit Log — Real PostgreSQL integration tests', () => {
  let audit: AuditService
  let auditSchema: GraphQLSchema

  beforeAll(async () => {
    process.env.TOKENKEY = TEST_TOKEN_KEY
    delete process.env.AUDIT_HASH_CHAIN_ENABLED
    getAuditService().setPrisma(prisma)
    auditSchema = await buildSchema({
      resolvers: [AuditResolver],
      pubSub: pubsub as any,
      validate: false,
      authChecker: ({ context }) => Boolean((context as InfinibayContext).user)
    })
  })

  beforeEach(() => {
    process.env.TOKENKEY = TEST_TOKEN_KEY
    delete process.env.AUDIT_HASH_CHAIN_ENABLED
    audit = new AuditService({ prisma })
    getAuditService().setPrisma(prisma)
  })

  describe('Database immutability & integrity', () => {
    it('1. blocks UPDATE on audit_events with SQLSTATE 42501', async () => {
      const event = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
        actorType: 'SYSTEM',
        summary: 'Original summary',
        mode: 'sync'
      })

      await expectSqlState(
        () => prisma.$executeRaw`UPDATE "audit_events" SET "summary" = 'tampered' WHERE "id" = ${event.id}`,
        '42501'
      )

      const unchanged = await prisma.auditEvent.findUnique({ where: { id: event.id } })
      expect(unchanged?.summary).toBe('Original summary')
    })

    it('2. blocks DELETE on audit_events without infinibay.audit_purge_allowed with SQLSTATE 42501', async () => {
      const event = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_OFF,
        actorType: 'SYSTEM',
        summary: 'Cannot delete me',
        mode: 'sync'
      })

      await expectSqlState(
        () => prisma.$executeRaw`DELETE FROM "audit_events" WHERE "id" = ${event.id}`,
        '42501'
      )

      const count = await prisma.auditEvent.count({ where: { id: event.id } })
      expect(count).toBe(1)
    })

    it('3. allows controlled DELETE inside transaction with set_config and blocks DELETE again afterwards', async () => {
      const toDelete = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
        actorType: 'SYSTEM',
        summary: 'Purge target',
        mode: 'sync'
      })
      const toKeep = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
        actorType: 'SYSTEM',
        summary: 'Keep intact',
        mode: 'sync'
      })

      const deletedCount = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('infinibay.audit_purge_allowed', 'true', true)`
        return tx.$executeRaw`DELETE FROM "audit_events" WHERE "id" = ${toDelete.id}`
      })

      expect(Number(deletedCount)).toBe(1)
      expect(await prisma.auditEvent.findUnique({ where: { id: toDelete.id } })).toBeNull()
      expect(await prisma.auditEvent.findUnique({ where: { id: toKeep.id } })).not.toBeNull()

      // After transaction ends, local setting expires and DELETE is blocked again.
      await expectSqlState(
        () => prisma.$executeRaw`DELETE FROM "audit_events" WHERE "id" = ${toKeep.id}`,
        '42501'
      )
    })

    it('4. preserves AuditEvent evidence snapshots after deleting Machine and User', async () => {
      const dept = await createDepartment(prisma, { name: 'Engineering' })
      const user = await createUser(prisma, {
        email: 'actor-deleted@corp.test',
        firstName: 'Ada',
        lastName: 'Lovelace'
      })
      const machine = await createMachine(prisma, {
        userId: user.id,
        departmentId: dept.id,
        overrides: { name: 'win11-evidence-01' }
      })

      const event = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_DELETED,
        actorType: 'USER',
        actorId: user.id,
        actorEmail: user.email,
        actorName: 'Ada Lovelace',
        resourceType: 'machine',
        resourceId: machine.id,
        resourceName: machine.name,
        departmentId: dept.id,
        departmentName: dept.name,
        summary: 'Deleted VM win11-evidence-01',
        mode: 'sync'
      })

      await prisma.machine.delete({ where: { id: machine.id } })
      await prisma.user.delete({ where: { id: user.id } })

      const surviving = await prisma.auditEvent.findUnique({ where: { id: event.id } })
      expect(surviving).not.toBeNull()
      expect(surviving?.actorEmail).toBe('actor-deleted@corp.test')
      expect(surviving?.actorName).toBe('Ada Lovelace')
      expect(surviving?.resourceName).toBe('win11-evidence-01')
      expect(surviving?.actorId).toBe(user.id)
      expect(surviving?.resourceId).toBe(machine.id)
    })

    it('5. maintains a valid SHA-256 hash-chain across 50 concurrent inserts', async () => {
      const total = 50
      await Promise.all(
        Array.from({ length: total }, (_, i) =>
          audit.record({
            action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
            actorType: 'SYSTEM',
            summary: `Concurrent event #${i}`,
            metadata: { index: i },
            mode: 'sync'
          })
        )
      )

      const result = await verifyAuditChain(prisma)
      expect(result).toEqual({
        ok: true,
        checkedRows: total,
        firstSeq: '1',
        lastSeq: String(total),
        firstBrokenSeq: null
      })
    })

    it('6. detects single-character tampering on a middle row and reports its exact seq', async () => {
      const inserted = []
      for (let i = 1; i <= 5; i++) {
        inserted.push(
          await audit.record({
            action: AUDIT_ACTIONS.SETTINGS_UPDATED,
            actorType: 'SYSTEM',
            summary: `Valid summary ${i}`,
            mode: 'sync'
          })
        )
      }

      const middleRow = await prisma.auditEvent.findUniqueOrThrow({
        where: { id: inserted[2].id }
      })

      await prisma.$executeRawUnsafe('ALTER TABLE "audit_events" DISABLE TRIGGER trg_audit_events_immutable')
      try {
        await prisma.$executeRaw`
          UPDATE "audit_events"
          SET "summary" = 'Valid summary X'
          WHERE "id" = ${middleRow.id}
        `
      } finally {
        await prisma.$executeRawUnsafe('ALTER TABLE "audit_events" ENABLE TRIGGER trg_audit_events_immutable')
      }

      const result = await verifyAuditChain(prisma)
      expect(result.ok).toBe(false)
      expect(result.firstBrokenSeq).toBe(middleRow.seq.toString())
    })
  })

  describe('AuditService security & resilience', () => {
    it('7. persists redacted secrets in PostgreSQL', async () => {
      const secrets = [
        'plain-password-999',
        'refresh-tok-secret-888',
        'ldap-bind-secret-777',
        '-----BEGIN PRIVATE KEY-----\nMIIE_SECRET\n-----END PRIVATE KEY-----',
        'bearer-secret-666'
      ]

      const event = await audit.record({
        action: AUDIT_ACTIONS.IDP_CREATED,
        actorType: 'SYSTEM',
        summary: 'Created LDAP provider',
        changes: {
          before: { bindPasswordSecret: 'old-secret', host: 'ldap1.local' },
          after: { bindPasswordSecret: secrets[2], host: 'ldap2.local' }
        },
        metadata: {
          password: secrets[0],
          refreshToken: secrets[1],
          privateKey: secrets[3],
          Authorization: `Bearer ${secrets[4]}`,
          hostname: 'ldap2.local'
        },
        mode: 'sync'
      })

      const stored = await prisma.auditEvent.findUniqueOrThrow({ where: { id: event.id } })
      const serialized = JSON.stringify(stored, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
      for (const secret of secrets) {
        expect(serialized).not.toContain(secret)
      }

      const meta = stored.metadata as Record<string, unknown>
      expect(meta.password).toBe(AUDIT_REDACTED)
      expect(meta.refreshToken).toBe(AUDIT_REDACTED)
      expect(meta.privateKey).toBe(AUDIT_REDACTED)
      expect(meta.Authorization).toBe(AUDIT_REDACTED)
      expect(meta.hostname).toBe('ldap2.local')

      const changes = stored.changes as { before: Record<string, unknown>, after: Record<string, unknown> }
      expect(changes.before.bindPasswordSecret).toBe(AUDIT_REDACTED)
      expect(changes.after.bindPasswordSecret).toBe(AUDIT_REDACTED)
      expect(changes.after.host).toBe('ldap2.local')
    })

    it('8. rolls back sync audit event when its caller transaction throws', async () => {
      await expect(
        prisma.$transaction(async (tx) => {
          await audit.record({
            action: AUDIT_ACTIONS.USER_DELETED,
            actorType: 'SYSTEM',
            summary: 'Should roll back',
            tx
          })
          throw new Error('Simulated business failure')
        })
      ).rejects.toThrow('Simulated business failure')

      expect(await prisma.auditEvent.count()).toBe(0)
    })

    it('9. flushes all queued batch events on flushAndClose()', async () => {
      const batchService = new AuditService({
        prisma,
        batchSize: 50,
        flushIntervalMs: 60000
      })

      for (let i = 0; i < 10; i++) {
        await batchService.record({
          action: AUDIT_ACTIONS.SCRIPT_EXECUTED,
          actorType: 'AGENT',
          summary: `Batch event ${i}`,
          mode: 'batch'
        })
      }

      // Still buffered before flush
      expect(await prisma.auditEvent.count()).toBe(0)

      await batchService.flushAndClose()

      expect(await prisma.auditEvent.count()).toBe(10)
    })
  })

  describe('RBAC isolation, export, and proxy spoofing', () => {
    it('10. enforces RBAC department isolation and records DENIED for unauthorized USER', async () => {
      await seedSystemRoles(prisma)
      const deptA = await createDepartment(prisma, { name: 'Dept A' })
      const deptB = await createDepartment(prisma, { name: 'Dept B' })

      const deptAuditRole = await createRoleWithGrants(
        prisma,
        [
          { permission: 'audit:view', scope: PermissionScope.DEPARTMENT },
          { permission: 'audit:export', scope: PermissionScope.DEPARTMENT }
        ],
        'dept-auditor'
      )

      const managerA = await createUserWithRoleId(prisma, deptAuditRole.id, {
        email: 'manager-a@corp.test',
        role: 'USER'
      })
      await prisma.departmentMembership.create({
        data: {
          departmentId: deptA.id,
          userId: managerA.id,
          role: 'MANAGER'
        }
      })

      const userRole = await prisma.role.findUniqueOrThrow({ where: { key: 'USER' } })
      const plainUser = await createUserWithRoleId(prisma, userRole.id, {
        email: 'plain-user@corp.test',
        role: 'USER'
      })

      const eventA = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
        actorType: 'SYSTEM',
        departmentId: deptA.id,
        departmentName: deptA.name,
        summary: 'Dept A event',
        mode: 'sync'
      })
      const eventB = await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
        actorType: 'SYSTEM',
        departmentId: deptB.id,
        departmentName: deptB.name,
        summary: 'Dept B event',
        mode: 'sync'
      })
      const globalEvent = await audit.record({
        action: AUDIT_ACTIONS.SETTINGS_UPDATED,
        actorType: 'SYSTEM',
        departmentId: null,
        summary: 'Global settings event',
        mode: 'sync'
      })

      // buildAuditWhere checks
      const builtAll = await buildAuditWhere(prisma, managerA.id, undefined, 'audit:view')
      expect(builtAll.empty).toBe(false)
      expect(builtAll.scope).toBe('DEPARTMENT')
      const whereRows = await prisma.auditEvent.findMany({ where: builtAll.where })
      expect(whereRows.map((r) => r.id)).toEqual([eventA.id])

      const builtDeptB = await buildAuditWhere(prisma, managerA.id, { departmentId: deptB.id }, 'audit:view')
      expect(builtDeptB.empty).toBe(true)

      // AuditResolver via TypeGraphQL schema (exercises @Can decorator too)
      const managerCtx = {
        prisma,
        user: managerA,
        req: { ip: '127.0.0.1', headers: {} },
        res: {},
        setupMode: false,
        permissionGrants: () => new PermissionService(prisma).effectiveGrants(managerA.id)
      } as unknown as InfinibayContext

      const listRes = await graphql({
        schema: auditSchema,
        source: 'query { auditEvents { totalCount items { id summary } } }',
        contextValue: managerCtx
      })
      expect(listRes.errors).toBeUndefined()
      expect((listRes.data as any).auditEvents.totalCount).toBe(1)
      expect((listRes.data as any).auditEvents.items.map((i: any) => i.id)).toEqual([eventA.id])

      const filteredBRes = await graphql({
        schema: auditSchema,
        source: 'query ($deptId: String) { auditEvents(filter: { departmentId: $deptId }) { totalCount items { id } } }',
        variableValues: { deptId: deptB.id },
        contextValue: managerCtx
      })
      expect(filteredBRes.errors).toBeUndefined()
      expect((filteredBRes.data as any).auditEvents).toEqual({ totalCount: 0, items: [] })

      const singleBRes = await graphql({
        schema: auditSchema,
        source: 'query ($id: ID!) { auditEvent(id: $id) { id } }',
        variableValues: { id: eventB.id },
        contextValue: managerCtx
      })
      expect(singleBRes.errors).toBeUndefined()
      expect((singleBRes.data as any).auditEvent).toBeNull()

      const singleGlobalRes = await graphql({
        schema: auditSchema,
        source: 'query ($id: ID!) { auditEvent(id: $id) { id } }',
        variableValues: { id: globalEvent.id },
        contextValue: managerCtx
      })
      expect(singleGlobalRes.errors).toBeUndefined()
      expect((singleGlobalRes.data as any).auditEvent).toBeNull()

      // Export route with Dept A manager returns only Dept A
      const app = buildExportApp()
      const managerToken = signAccessToken(managerA)

      const exportRes = await request(app)
        .get('/api/audit/export?format=ndjson')
        .set('Authorization', `Bearer ${managerToken}`)
      expect(exportRes.status).toBe(200)
      const exportedLines = exportRes.text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      expect(exportedLines.map((r: any) => r.id)).toEqual([eventA.id])

      // Explicit departmentId=deptB.id returns empty export
      const exportBRes = await request(app)
        .get(`/api/audit/export?format=ndjson&departmentId=${deptB.id}`)
        .set('Authorization', `Bearer ${managerToken}`)
      expect(exportBRes.status).toBe(200)
      expect(exportBRes.text.trim()).toBe('')

      // Plain USER without audit:view gets FORBIDDEN in GraphQL and DENIED audit event
      const plainCtx = {
        prisma,
        user: plainUser,
        req: { ip: '127.0.0.1', headers: {} },
        res: {},
        setupMode: false
      } as unknown as InfinibayContext

      const gqlDeniedRes = await graphql({
        schema: auditSchema,
        source: 'query { auditEvents { totalCount } }',
        contextValue: plainCtx
      })
      expect(gqlDeniedRes.errors?.[0]?.extensions?.code).toBe('FORBIDDEN')

      const gqlDeniedRow = await waitFor(() =>
        prisma.auditEvent.findFirst({
          where: { actorId: plainUser.id, action: 'auth.access_denied', status: 'DENIED' }
        })
      )
      expect(gqlDeniedRow).not.toBeNull()

      // Plain USER without audit:export gets 403 and DENIED audit event
      const plainToken = signAccessToken(plainUser)
      const exportDeniedRes = await request(app)
        .get('/api/audit/export?format=csv')
        .set('Authorization', `Bearer ${plainToken}`)
      expect(exportDeniedRes.status).toBe(403)

      const exportDeniedRow = await waitFor(() =>
        prisma.auditEvent.findFirst({
          where: { actorId: plainUser.id, action: AUDIT_ACTIONS.AUDIT_EXPORTED, status: 'DENIED' }
        })
      )
      expect(exportDeniedRow).not.toBeNull()
    })

    it('11. protects against CSV formula injection, sets headers, streams NDJSON, and logs audit.exported', async () => {
      const superAdmin = await createSuperAdminUser(prisma)
      const token = signAccessToken(superAdmin)

      await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_CREATED,
        actorType: 'USER',
        actorId: superAdmin.id,
        actorEmail: superAdmin.email,
        resourceName: '+1+1',
        summary: "=CMD|'/C calc'!A0",
        mode: 'sync'
      })
      await audit.record({
        action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
        actorType: 'USER',
        actorId: superAdmin.id,
        actorEmail: superAdmin.email,
        resourceName: 'vm-normal',
        summary: 'Normal startup',
        mode: 'sync'
      })

      const app = buildExportApp()

      const csvRes = await request(app)
        .get('/api/audit/export?format=csv')
        .set('Authorization', `Bearer ${token}`)

      expect(csvRes.status).toBe(200)
      expect(csvRes.headers['content-type']).toMatch(/^text\/csv/i)
      expect(csvRes.headers['content-disposition']).toMatch(
        /^attachment; filename="infinibay-audit-\d{8}-\d{6}\.csv"$/
      )
      expect(csvRes.headers['x-content-type-options']).toBe('nosniff')
      expect(csvRes.text).toContain("'=CMD|'/C calc'!A0")
      expect(csvRes.text).not.toMatch(/,=CMD\|/)
      expect(csvRes.text).toContain("'+1+1")

      // Wait for post-response audit.exported meta-audit event
      const metaCsv = await waitFor(() =>
        prisma.auditEvent.findFirst({
          where: {
            action: AUDIT_ACTIONS.AUDIT_EXPORTED,
            status: 'SUCCESS',
            actorId: superAdmin.id
          }
        })
      )
      expect((metaCsv.metadata as any).format).toBe('csv')
      expect((metaCsv.metadata as any).rowCount).toBe(2)

      // Now 3 rows exist in DB (2 original + 1 audit.exported from CSV)
      const countBeforeNdjson = await prisma.auditEvent.count()
      expect(countBeforeNdjson).toBe(3)

      const ndjsonRes = await request(app)
        .get('/api/audit/export?format=ndjson')
        .set('Authorization', `Bearer ${token}`)

      expect(ndjsonRes.status).toBe(200)
      expect(ndjsonRes.headers['content-disposition']).toMatch(
        /^attachment; filename="infinibay-audit-\d{8}-\d{6}\.ndjson"$/
      )
      expect(ndjsonRes.headers['x-content-type-options']).toBe('nosniff')

      const lines = ndjsonRes.text.split('\n').filter(Boolean)
      expect(lines).toHaveLength(countBeforeNdjson)
      for (const line of lines) {
        const parsed = JSON.parse(line)
        expect(parsed).toHaveProperty('id')
        expect(parsed).toHaveProperty('seq')
        expect(parsed).toHaveProperty('action')
      }
    })

    it('12. ignores X-Forwarded-For when TRUST_PROXY=false', async () => {
      const appUntrusted = express()
      appUntrusted.set('trust proxy', parseTrustProxy('false'))
      appUntrusted.get('/ip', (req, res) => {
        res.json({ ip: req.ip })
      })

      const untrustedRes = await request(appUntrusted)
        .get('/ip')
        .set('X-Forwarded-For', '1.2.3.4')
      expect(untrustedRes.status).toBe(200)
      expect(untrustedRes.body.ip).not.toBe('1.2.3.4')

      // Sanity check: trusting 1 proxy honors X-Forwarded-For
      const appTrusted = express()
      appTrusted.set('trust proxy', parseTrustProxy('1'))
      appTrusted.get('/ip', (req, res) => {
        res.json({ ip: req.ip })
      })

      const trustedRes = await request(appTrusted)
        .get('/ip')
        .set('X-Forwarded-For', '1.2.3.4')
      expect(trustedRes.status).toBe(200)
      expect(trustedRes.body.ip).toBe('1.2.3.4')
    })
  })

  describe('Retention & archive job', () => {
    it('13. archives old rows, purges only old rows, logs audit.archive_completed, and verifies chain with manifest anchor', async () => {
      const archiveDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'infinibay-audit-retention-'))
      try {
        const now = Date.now()
        const oldBase = now - 400 * 24 * 60 * 60 * 1000

        // Insert old rows first so seq order matches archive/retention cutoff
        const oldEvents = []
        for (let i = 0; i < 3; i++) {
          oldEvents.push(
            await audit.record({
              action: AUDIT_ACTIONS.DESKTOP_POWER_ON,
              actorType: 'SYSTEM',
              summary: `Old event ${i + 1}`,
              timestamp: new Date(oldBase + i * 1000),
              mode: 'sync'
            })
          )
        }

        const lastOldRow = await prisma.auditEvent.findUniqueOrThrow({
          where: { id: oldEvents[2].id }
        })

        // Insert newer rows that must remain in DB
        const newEvents = []
        for (let i = 0; i < 2; i++) {
          newEvents.push(
            await audit.record({
              action: AUDIT_ACTIONS.DESKTOP_POWER_OFF,
              actorType: 'SYSTEM',
              summary: `New event ${i + 1}`,
              timestamp: new Date(now - (2 - i) * 1000),
              mode: 'sync'
            })
          )
        }

        const job = new AuditRetentionJob(prisma)
        const result = await job.run({
          retentionDays: 90,
          archiveDir,
          archiveEnabled: true
        })

        expect(result.archivedCount).toBe(3)
        expect(result.deletedCount).toBe(3)
        expect(result.archiveFile).toMatch(/^audit-archive-.*\.ndjson\.gz$/)
        expect(result.manifestFile).toMatch(/^audit-archive-.*\.manifest\.json$/)
        expect(result.sha256).toMatch(/^[a-f0-9]{64}$/)

        // Validate gzipped archive content and SHA-256 digest
        const archivePath = path.join(archiveDir, result.archiveFile!)
        const gzBytes = await fs.promises.readFile(archivePath)
        const actualSha256 = crypto.createHash('sha256').update(gzBytes).digest('hex')
        expect(actualSha256).toBe(result.sha256)

        const ndjson = zlib.gunzipSync(gzBytes).toString('utf8')
        const archivedRows = ndjson.split('\n').filter(Boolean).map((line) => JSON.parse(line))
        expect(archivedRows).toHaveLength(3)
        expect(archivedRows.map((r: any) => r.id)).toEqual(oldEvents.map((e) => e.id))

        // Validate manifest
        const manifestPath = path.join(archiveDir, result.manifestFile!)
        const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'))
        expect(manifest.rowCount).toBe(3)
        expect(manifest.firstSeq).toBe('1')
        expect(manifest.lastSeq).toBe('3')
        expect(manifest.lastHash).toBe(lastOldRow.eventHash)
        expect(manifest.sha256).toBe(result.sha256)

        // Old rows purged; 2 new rows + 1 audit.archive_completed remain
        const remaining = await prisma.auditEvent.findMany({ orderBy: { seq: 'asc' } })
        expect(remaining).toHaveLength(3)
        expect(remaining[0].id).toBe(newEvents[0].id)
        expect(remaining[1].id).toBe(newEvents[1].id)
        expect(remaining[2].action).toBe(AUDIT_ACTIONS.AUDIT_ARCHIVE_COMPLETED)
        expect(remaining[2].status).toBe('SUCCESS')

        // Chain verification succeeds using the manifest lastHash anchor
        const verifyResult = await verifyAuditChain(prisma, { archiveDir })
        expect(verifyResult).toEqual({
          ok: true,
          checkedRows: 3,
          firstSeq: '4',
          lastSeq: '6',
          firstBrokenSeq: null
        })
      } finally {
        await fs.promises.rm(archiveDir, { recursive: true, force: true })
      }
    })
  })
})
