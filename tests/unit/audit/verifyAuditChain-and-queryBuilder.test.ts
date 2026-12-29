import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient } from '@prisma/client'
import { verifyAuditChain } from '@main/audit/verifyAuditChain'
import { buildAuditWhere, resolveAuditScope } from '@main/audit/queryBuilder'
import type { GrantMap } from '@main/permissions/PermissionService'

jest.mock('@utils/authChecker', () => ({
  getUserAccessibleDepartments: jest.fn()
}))

import { getUserAccessibleDepartments } from '@utils/authChecker'

function canonicalHash (row: {
  seqText: string
  tsIso: string
  actorType: string
  actorId: string | null
  actorEmail: string | null
  action: string
  resourceType: string | null
  resourceId: string | null
  departmentId: string | null
  status: string
  summary: string
  changesText: string | null
  metadataText: string | null
  prevHash: string | null
}): string {
  const canonical = [
    row.seqText,
    row.tsIso,
    row.actorType,
    row.actorId ?? '',
    row.actorEmail ?? '',
    row.action,
    row.resourceType ?? '',
    row.resourceId ?? '',
    row.departmentId ?? '',
    row.status,
    row.summary ?? '',
    row.changesText ?? '',
    row.metadataText ?? '',
    row.prevHash ?? 'GENESIS'
  ].join('|')
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function makeRow (seq: number, prevHash: string | null, overrides: Record<string, any> = {}) {
  const base = {
    seqText: String(seq),
    tsIso: '2026-01-01T00:00:00.000Z',
    actorType: 'USER',
    actorId: 'u-1',
    actorEmail: 'admin@example.com',
    action: 'vm.start',
    resourceType: 'vm',
    resourceId: 'vm-1',
    departmentId: 'dept-1',
    status: 'SUCCESS',
    summary: `event ${seq}`,
    changesText: null,
    metadataText: null,
    prevHash,
    ...overrides
  }
  const eventHash = overrides.eventHash !== undefined ? overrides.eventHash : canonicalHash(base)
  return { ...base, eventHash }
}

describe('verifyAuditChain', () => {
  let prisma: DeepMockProxy<PrismaClient>
  let tmpArchiveDir: string

  beforeEach(() => {
    prisma = mockDeep<PrismaClient>()
    tmpArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-audit-chain-'))
  })

  afterEach(() => {
    fs.rmSync(tmpArchiveDir, { recursive: true, force: true })
  })

  it('returns ok=true with 0 checkedRows on an empty audit table', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([])
    const res = await verifyAuditChain(prisma, { archiveDir: tmpArchiveDir })
    expect(res).toEqual({
      ok: true,
      checkedRows: 0,
      firstSeq: null,
      lastSeq: null,
      firstBrokenSeq: null
    })
  })

  it('verifies a valid multi-batch hash chain from GENESIS', async () => {
    const r1 = makeRow(1, null)
    const r2 = makeRow(2, r1.eventHash)
    const r3 = makeRow(3, r2.eventHash)

    prisma.$queryRaw
      .mockResolvedValueOnce([r1, r2])
      .mockResolvedValueOnce([r3])

    const res = await verifyAuditChain(prisma, { batchSize: 2, archiveDir: tmpArchiveDir })
    expect(res).toEqual({
      ok: true,
      checkedRows: 3,
      firstSeq: '1',
      lastSeq: '3',
      firstBrokenSeq: null
    })
  })

  it('accepts a pruned chain whose first row prevHash matches an archive manifest', async () => {
    const anchorHash = 'a'.repeat(64)
    fs.writeFileSync(
      path.join(tmpArchiveDir, 'audit-archive-2026-01.manifest.json'),
      JSON.stringify({ lastHash: anchorHash })
    )
    const r10 = makeRow(10, anchorHash)
    const r11 = makeRow(11, r10.eventHash)
    prisma.$queryRaw.mockResolvedValueOnce([r10, r11])

    const res = await verifyAuditChain(prisma, { archiveDir: tmpArchiveDir })
    expect(res.ok).toBe(true)
    expect(res.checkedRows).toBe(2)
    expect(res.firstSeq).toBe('10')
  })

  it('fails when first row has non-null prevHash and no matching archive manifest exists', async () => {
    fs.writeFileSync(
      path.join(tmpArchiveDir, 'audit-archive-2026-01.manifest.json'),
      JSON.stringify({ lastHash: 'b'.repeat(64) })
    )
    const r10 = makeRow(10, 'c'.repeat(64))
    prisma.$queryRaw.mockResolvedValueOnce([r10])

    const res = await verifyAuditChain(prisma, { archiveDir: tmpArchiveDir })
    expect(res.ok).toBe(false)
    expect(res.firstBrokenSeq).toBe('10')
    expect(res.reason).toMatch(/does not match any archive manifest/i)
  })

  it('detects missing eventHash, broken prevHash link, and tampered row content', async () => {
    // Missing eventHash
    const missingHash = makeRow(1, null, { eventHash: null })
    prisma.$queryRaw.mockResolvedValueOnce([missingHash])
    const res1 = await verifyAuditChain(prisma, { archiveDir: tmpArchiveDir })
    expect(res1.ok).toBe(false)
    expect(res1.reason).toMatch(/Missing eventHash/)

    // Broken prevHash
    const r1 = makeRow(1, null)
    const r2BadPrev = makeRow(2, 'deadbeef')
    prisma.$queryRaw.mockResolvedValueOnce([r1, r2BadPrev])
    const res2 = await verifyAuditChain(prisma, { archiveDir: tmpArchiveDir })
    expect(res2.ok).toBe(false)
    expect(res2.firstBrokenSeq).toBe('2')
    expect(res2.reason).toMatch(/prevHash mismatch/)

    // Tampered summary (eventHash mismatch)
    const r1b = makeRow(1, null)
    const r2Tampered = makeRow(2, r1b.eventHash)
    r2Tampered.summary = 'TAMPERED'
    prisma.$queryRaw.mockResolvedValueOnce([r1b, r2Tampered])
    const res3 = await verifyAuditChain(prisma, { archiveDir: tmpArchiveDir })
    expect(res3.ok).toBe(false)
    expect(res3.firstBrokenSeq).toBe('2')
    expect(res3.reason).toMatch(/eventHash mismatch/)
  })

  it('honors explicit anchorHash option', async () => {
    const r5 = makeRow(5, 'anchor-xyz')
    prisma.$queryRaw.mockResolvedValueOnce([r5])
    const res = await verifyAuditChain(prisma, { anchorHash: 'anchor-xyz' })
    expect(res.ok).toBe(true)
    expect(res.checkedRows).toBe(1)
  })
})

describe('audit/queryBuilder', () => {
  let prisma: DeepMockProxy<PrismaClient>

  beforeEach(() => {
    jest.clearAllMocks()
    prisma = mockDeep<PrismaClient>()
  })

  it('returns empty=true when user lacks the audit permission', async () => {
    const grants: GrantMap = new Map()
    const res = await buildAuditWhere(prisma, 'u-1', {}, 'audit:view', grants)
    expect(res).toEqual({ where: {}, empty: true, scope: null })
  })

  it('isolates DEPARTMENT scope to accessible departments and rejects unauthorized departmentId filter', async () => {
    const grants: GrantMap = new Map([['audit:view', 'DEPARTMENT']])
    ;(getUserAccessibleDepartments as jest.Mock).mockResolvedValue(['dept-a', 'dept-b'])

    // No explicit departmentId -> restricted to accessible depts
    const resAll = await buildAuditWhere(prisma, 'u-1', null, 'audit:view', grants)
    expect(resAll.empty).toBe(false)
    expect(resAll.where).toEqual({ departmentId: { in: ['dept-a', 'dept-b'] } })

    // Explicit allowed departmentId
    const resAllowed = await buildAuditWhere(prisma, 'u-1', { departmentId: 'dept-a' }, 'audit:view', grants)
    expect(resAllowed.empty).toBe(false)
    expect(resAllowed.where).toEqual({ departmentId: 'dept-a' })

    // Explicit forbidden departmentId -> empty
    const resDenied = await buildAuditWhere(prisma, 'u-1', { departmentId: 'dept-secret' }, 'audit:view', grants)
    expect(resDenied.empty).toBe(true)

    // No accessible departments at all -> empty
    ;(getUserAccessibleDepartments as jest.Mock).mockResolvedValue([])
    const resNone = await buildAuditWhere(prisma, 'u-1', {}, 'audit:view', grants)
    expect(resNone.empty).toBe(true)
  })

  it('isolates OWN scope to actorId=userId', async () => {
    const grants: GrantMap = new Map([['audit:export', 'OWN']])
    const scope = await resolveAuditScope(prisma, 'u-42', 'audit:export', grants)
    expect(scope).toEqual({ scope: 'OWN', departmentIds: [] })

    const res = await buildAuditWhere(prisma, 'u-42', { departmentId: 'dept-1' }, 'audit:export', grants)
    expect(res.empty).toBe(false)
    expect(res.where).toEqual({ AND: [{ actorId: 'u-42' }, { departmentId: 'dept-1' }] })
  })

  it('builds full filter criteria under ANY scope', async () => {
    const grants: GrantMap = new Map([['audit:view', 'ANY']])
    const from = new Date('2026-01-01T00:00:00Z')
    const to = new Date('2026-01-31T00:00:00Z')
    const res = await buildAuditWhere(prisma, 'admin', {
      from,
      to,
      actorId: 'u-1',
      actorEmail: '  alice@corp.local  ',
      action: 'vm.create',
      actions: ['vm.create', 'vm.delete'],
      category: 'vm',
      categories: ['vm', 'auth'],
      resourceType: 'Machine',
      resourceId: 'm-1',
      departmentId: 'd-1',
      status: 'SUCCESS',
      statuses: ['SUCCESS', 'DENIED'],
      severity: 'WARNING',
      requestId: 'req-9',
      search: '  workstation '
    }, 'audit:view', grants)

    expect(res.empty).toBe(false)
    expect(res.scope).toBe('ANY')
    const andClauses = (res.where as any).AND as any[]
    expect(andClauses).toEqual(expect.arrayContaining([
      { departmentId: 'd-1' },
      { timestamp: { gte: from, lte: to } },
      { actorId: 'u-1' },
      { actorEmail: { contains: 'alice@corp.local', mode: 'insensitive' } },
      { action: 'vm.create' },
      { action: { in: ['vm.create', 'vm.delete'] } },
      { category: 'vm' },
      { category: { in: ['vm', 'auth'] } },
      { resourceType: 'Machine' },
      { resourceId: 'm-1' },
      { status: 'SUCCESS' },
      { status: { in: ['SUCCESS', 'DENIED'] } },
      { severity: 'WARNING' },
      { requestId: 'req-9' },
      {
        OR: [
          { summary: { contains: 'workstation', mode: 'insensitive' } },
          { resourceName: { contains: 'workstation', mode: 'insensitive' } },
          { actorEmail: { contains: 'workstation', mode: 'insensitive' } },
          { action: { contains: 'workstation', mode: 'insensitive' } }
        ]
      }
    ]))
  })
})
