import { parse, type OperationDefinitionNode } from 'graphql'
import {
  AUDIT_CIRCULAR,
  AUDIT_REDACTED,
  AUDIT_TRUNCATED,
  AuditSanitizer,
  AuditService,
  buildAuditDiff,
  createAuditContextHelper,
  createAuditPlugin,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_SERIALIZED_BYTES,
  DEFAULT_MAX_STRING_LENGTH,
  isValidRequestId,
  parseTrustProxy,
  type AuditHelperContextLike
} from '@main/audit'
import { escapeCsvCell } from '@main/routes/auditExport'

function parseOperation (source: string): OperationDefinitionNode {
  const doc = parse(source)
  const op = doc.definitions.find(
    (def): def is OperationDefinitionNode => def.kind === 'OperationDefinition'
  )
  if (!op) {
    throw new Error(`No operation definition found in: ${source}`)
  }
  return op
}

describe('Audit core unit tests', () => {
  describe('AuditSanitizer', () => {
    it('redacts sensitive keys regardless of casing or separators', () => {
      const input = {
        password: 'super-secret-password',
        userPassword: 'pw2',
        refreshToken: 'rt-12345',
        refresh_token: 'rt-67890',
        bindPasswordSecret: 'ldap-bind-pw',
        privateKey: 'raw-private-key',
        private_key: 'raw-private-key-2',
        Authorization: 'Bearer my-secret-token',
        'x-api-key': 'ak-999',
        clientSecret: 'cs-123',
        webhookSecret: 'wh-456',
        totp: '123456',
        user_pwd: 'short-pwd',
        authJwt: 'short-jwt',
        cert_pem: 'cert-data'
      }

      const result = AuditSanitizer.sanitizeObject(input)
      expect(result).toBeDefined()
      for (const key of Object.keys(input)) {
        expect(result![key]).toBe(AUDIT_REDACTED)
      }
    })

    it('redacts sensitive value patterns (Bearer, Basic, JWT, PEM private keys) under non-sensitive keys', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
      const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----'
      const ecPem = '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEItest\n-----END EC PRIVATE KEY-----'

      const result = AuditSanitizer.sanitizeObject({
        headerA: 'Bearer eyJhbGciOi.payload.sig',
        headerB: 'Basic dXNlcjpwYXNz',
        noteJwt: jwt,
        notePem: pem,
        noteEcPem: ecPem,
        normalNote: 'Bearer without token?',
        plain: 'hello world'
      })

      expect(result!.headerA).toBe(AUDIT_REDACTED)
      expect(result!.headerB).toBe(AUDIT_REDACTED)
      expect(result!.noteJwt).toBe(AUDIT_REDACTED)
      expect(result!.notePem).toBe(AUDIT_REDACTED)
      expect(result!.noteEcPem).toBe(AUDIT_REDACTED)
      expect(result!.plain).toBe('hello world')
      // "Bearer without token?" starts with "Bearer " followed by non-whitespace, so it is also redacted.
      expect(result!.normalNote).toBe(AUDIT_REDACTED)
    })

    it('preserves harmless keys that happen to contain "key" or other safe substrings', () => {
      const input = {
        keyboard: 'us',
        hotkey: 'Ctrl+Alt+Del',
        hostname: 'win11-04.corp.local',
        sortKey: 'createdAt',
        primaryKey: 'id',
        count: 42,
        enabled: true
      }

      expect(AuditSanitizer.sanitizeObject(input)).toEqual(input)
    })

    it('enforces the default depth limit of 6', () => {
      expect(DEFAULT_MAX_DEPTH).toBe(6)

      // depth 0 (root) -> 1 -> 2 -> 3 -> 4 -> 5 -> 6 (object truncated)
      const deep = {
        d1: {
          d2: {
            d3: {
              d4: {
                d5: {
                  d6: { leaf: 'too-deep' },
                  primitiveAt5: 'ok'
                }
              }
            }
          }
        }
      }

      const result = AuditSanitizer.sanitizeObject(deep) as any
      expect(result.d1.d2.d3.d4.d5.primitiveAt5).toBe('ok')
      expect(result.d1.d2.d3.d4.d5.d6).toBe(AUDIT_TRUNCATED)
    })

    it('truncates strings exceeding the default limit of 2000 characters', () => {
      expect(DEFAULT_MAX_STRING_LENGTH).toBe(2000)

      const exact = 'a'.repeat(DEFAULT_MAX_STRING_LENGTH)
      const over = 'b'.repeat(DEFAULT_MAX_STRING_LENGTH + 250)

      const result = AuditSanitizer.sanitizeObject({ exact, over })
      expect(result!.exact).toBe(exact)
      expect(result!.over).toBe(`${'b'.repeat(DEFAULT_MAX_STRING_LENGTH)}…${AUDIT_TRUNCATED}`)
    })

    it('handles circular references without throwing', () => {
      const obj: Record<string, unknown> = { name: 'node-1' }
      obj.self = obj
      const child: Record<string, unknown> = { parent: obj }
      obj.child = child

      const result = AuditSanitizer.sanitizeObject(obj) as any
      expect(result.name).toBe('node-1')
      expect(result.self).toBe(AUDIT_CIRCULAR)
      expect(result.child.parent).toBe(AUDIT_CIRCULAR)
    })

    it('converts BigInt values to decimal strings', () => {
      const result = AuditSanitizer.sanitizeObject({
        seq: BigInt('9007199254740993123456'),
        nested: { bytes: BigInt(1024) }
      }) as any

      expect(result.seq).toBe('9007199254740993123456')
      expect(result.nested.bytes).toBe('1024')
    })

    it('enforces the 32KB serialized byte cap by trimming largest top-level fields', () => {
      expect(DEFAULT_MAX_SERIALIZED_BYTES).toBe(32768)

      const large: Record<string, unknown> = { small: 'keep-me' }
      // 30 keys * ~1900 chars = ~57KB (each string stays under 2000-char string cap)
      for (let i = 0; i < 30; i++) {
        large[`field_${i}`] = 'x'.repeat(1900)
      }

      const result = AuditSanitizer.sanitizeObject(large)
      expect(result).toBeDefined()
      expect(result!._truncated).toBe(true)
      expect(result!.small).toBe('keep-me')
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
        DEFAULT_MAX_SERIALIZED_BYTES
      )
      expect(Object.values(result!)).toContain(AUDIT_TRUNCATED)
    })
  })

  describe('buildAuditDiff', () => {
    it('computes before, after, and sorted changedFields while ignoring unchanged keys', () => {
      const before = {
        name: 'vm-old',
        cores: 4,
        ram: 8,
        tags: ['a', 'b'],
        removed: 'gone'
      }
      const after = {
        name: 'vm-new',
        cores: 4,
        ram: 16,
        tags: ['a', 'b'],
        added: 'here'
      }

      const diff = buildAuditDiff(before, after)
      expect(diff).toEqual({
        before: {
          name: 'vm-old',
          ram: 8,
          removed: 'gone',
          added: null
        },
        after: {
          name: 'vm-new',
          ram: 16,
          removed: null,
          added: 'here'
        },
        changedFields: ['added', 'name', 'ram', 'removed']
      })
    })

    it('returns null when before and after are deeply identical', () => {
      const now = new Date('2026-12-18T12:00:00.000Z')
      const before = { a: 1, b: { c: [1, 2, 3] }, d: new Date(now.getTime()) }
      const after = { a: 1, b: { c: [1, 2, 3] }, d: new Date(now.getTime()) }

      expect(buildAuditDiff(before, after)).toBeNull()
      expect(buildAuditDiff(null, undefined)).toBeNull()
    })

    it('sanitizes sensitive values inside diff output', () => {
      const diff = buildAuditDiff(
        {
          password: 'old-password',
          bindPasswordSecret: 'old-bind',
          note: 'Bearer old-token',
          hostname: 'host-a'
        },
        {
          password: 'new-password',
          bindPasswordSecret: 'new-bind',
          note: 'Bearer new-token',
          hostname: 'host-b'
        }
      )

      expect(diff).toEqual({
        before: {
          password: AUDIT_REDACTED,
          bindPasswordSecret: AUDIT_REDACTED,
          note: AUDIT_REDACTED,
          hostname: 'host-a'
        },
        after: {
          password: AUDIT_REDACTED,
          bindPasswordSecret: AUDIT_REDACTED,
          note: AUDIT_REDACTED,
          hostname: 'host-b'
        },
        changedFields: ['bindPasswordSecret', 'hostname', 'note', 'password']
      })
    })
  })

  describe('parseTrustProxy & isValidRequestId', () => {
    it('parses TRUST_PROXY values accurately', () => {
      expect(parseTrustProxy(undefined)).toBe(false)
      expect(parseTrustProxy('')).toBe(false)
      expect(parseTrustProxy('   ')).toBe(false)
      expect(parseTrustProxy('false')).toBe(false)
      expect(parseTrustProxy('FALSE')).toBe(false)
      expect(parseTrustProxy('true')).toBe(true)
      expect(parseTrustProxy('TRUE')).toBe(true)
      expect(parseTrustProxy('1')).toBe(1)
      expect(parseTrustProxy('2')).toBe(2)
      expect(parseTrustProxy('10.0.0.0/8')).toBe('10.0.0.0/8')
      expect(parseTrustProxy('loopback, 172.16.0.0/12')).toBe('loopback, 172.16.0.0/12')
    })

    it('validates request IDs against length and character rules', () => {
      expect(isValidRequestId('req-12345678')).toBe(true)
      expect(isValidRequestId('a'.repeat(8))).toBe(true)
      expect(isValidRequestId('a'.repeat(64))).toBe(true)
      expect(isValidRequestId('019b2e10-abcd-7000-8000-123456789abc')).toBe(true)
      expect(isValidRequestId('trace_01.sub-2')).toBe(true)

      expect(isValidRequestId('short')).toBe(false) // < 8 chars
      expect(isValidRequestId('a'.repeat(65))).toBe(false) // > 64 chars
      expect(isValidRequestId('has space 12345')).toBe(false)
      expect(isValidRequestId('bad/slash/12345')).toBe(false)
      expect(isValidRequestId('inject\nheader12')).toBe(false)
      expect(isValidRequestId(null)).toBe(false)
      expect(isValidRequestId(undefined)).toBe(false)
      expect(isValidRequestId(12345678)).toBe(false)
    })
  })

  describe('escapeCsvCell', () => {
    it('prefixes formula-injection leading characters with a single quote', () => {
      expect(escapeCsvCell("=CMD|'/C calc'!A0")).toBe("'=CMD|'/C calc'!A0")
      expect(escapeCsvCell('+1+1')).toBe("'+1+1")
      expect(escapeCsvCell('-2+3')).toBe("'-2+3")
      expect(escapeCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)")
      expect(escapeCsvCell('\t123')).toBe("'\t123")
      expect(escapeCsvCell('\r123')).toBe('"\'\r123"')
    })

    it('quotes cells containing commas, newlines, or double quotes and doubles internal quotes', () => {
      expect(escapeCsvCell('hello, world')).toBe('"hello, world"')
      expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"')
      expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""')
      expect(escapeCsvCell('=1,"2"')).toBe('"\'=1,""2"""')
    })

    it('handles null, undefined, BigInt, Date, and plain objects', () => {
      expect(escapeCsvCell(null)).toBe('')
      expect(escapeCsvCell(undefined)).toBe('')
      expect(escapeCsvCell(BigInt('12345678901234567890'))).toBe('12345678901234567890')
      expect(escapeCsvCell(new Date('2026-12-18T00:00:00.000Z'))).toBe('2026-12-18T00:00:00.000Z')
      expect(escapeCsvCell({ a: 1, b: BigInt(2) })).toBe('"{""a"":1,""b"":""2""}"')
    })
  })

  describe('createAuditPlugin', () => {
    async function runPlugin (opts: {
      query: string
      operationName?: string
      variables?: Record<string, unknown>
      contextValue?: Record<string, unknown>
      errors?: Array<{ message: string, extensions?: Record<string, unknown> }>
      recordMock?: jest.Mock
    }) {
      const recordMock = opts.recordMock ?? jest.fn().mockResolvedValue({})
      const service = { record: recordMock } as unknown as AuditService
      const plugin = createAuditPlugin(service)
      const listener = await plugin.requestDidStart!({} as any)
      await listener!.willSendResponse!({
        operation: parseOperation(opts.query),
        request: {
          query: opts.query,
          operationName: opts.operationName,
          variables: opts.variables
        },
        response: {
          body: {
            kind: 'single',
            singleResult: {
              data: opts.errors ? null : { ok: true },
              ...(opts.errors ? { errors: opts.errors } : {})
            }
          }
        },
        contextValue: opts.contextValue ?? {}
      } as any)
      return recordMock
    }

    it('skips query operations', async () => {
      const recordMock = await runPlugin({
        query: 'query GetMachines { machines { id } }'
      })
      expect(recordMock).not.toHaveBeenCalled()
    })

    it('skips mutations when contextValue.auditRecorded is true (no duplicates)', async () => {
      const recordMock = jest.fn().mockResolvedValue({})
      const ctx: AuditHelperContextLike = {
        user: { id: 'u1', email: 'admin@corp.com', role: 'ADMIN' }
      }
      const helper = createAuditContextHelper(ctx, { record: recordMock } as unknown as AuditService)
      await helper.record({ action: 'desktop.deleted', summary: 'Deleted VM' })
      expect(ctx.auditRecorded).toBe(true)

      await runPlugin({
        query: 'mutation DeleteMachine { deleteMachine(id: "m1") }',
        contextValue: ctx as Record<string, unknown>,
        recordMock
      })

      expect(recordMock).toHaveBeenCalledTimes(1)
    })

    it('records generic graphql.<field> with sanitized variables on SUCCESS', async () => {
      const recordMock = await runPlugin({
        query: 'mutation UpdateCreds($input: CredInput!) { updateCreds(input: $input) }',
        operationName: 'UpdateCreds',
        variables: {
          input: {
            hostname: 'srv-01',
            password: 'secret-value',
            token: 'tok-value'
          }
        },
        contextValue: {
          user: { id: 'u1', email: 'op@corp.com', firstName: 'Op', lastName: 'User', role: 'ADMIN' },
          requestId: 'req-12345678',
          req: { ip: '10.0.0.5', headers: { 'user-agent': 'jest-agent' } }
        }
      })

      expect(recordMock).toHaveBeenCalledTimes(1)
      expect(recordMock).toHaveBeenCalledWith(expect.objectContaining({
        action: 'graphql.updateCreds',
        category: 'graphql',
        status: 'SUCCESS',
        mode: 'batch',
        actorType: 'USER',
        actorId: 'u1',
        actorEmail: 'op@corp.com',
        actorName: 'Op User',
        actorRole: 'ADMIN',
        ipAddress: '10.0.0.5',
        userAgent: 'jest-agent',
        requestId: 'req-12345678',
        metadata: {
          operationName: 'UpdateCreds',
          variables: {
            input: {
              hostname: 'srv-01',
              password: AUDIT_REDACTED,
              token: AUDIT_REDACTED
            }
          }
        }
      }))
    })

    it('classifies FORBIDDEN and UNAUTHENTICATED errors as DENIED (sync mode)', async () => {
      const forbiddenMock = await runPlugin({
        query: 'mutation { deleteUser(id: "1") }',
        errors: [{ message: 'Not authorized', extensions: { code: 'FORBIDDEN' } }]
      })
      expect(forbiddenMock).toHaveBeenCalledWith(expect.objectContaining({
        action: 'graphql.deleteUser',
        status: 'DENIED',
        mode: 'sync'
      }))

      const unauthMock = await runPlugin({
        query: 'mutation { deleteUser(id: "1") }',
        errors: [{ message: 'Authentication required', extensions: { code: 'UNAUTHENTICATED' } }]
      })
      expect(unauthMock).toHaveBeenCalledWith(expect.objectContaining({
        action: 'graphql.deleteUser',
        status: 'DENIED',
        mode: 'sync'
      }))
    })

    it('classifies other GraphQL errors as FAILURE', async () => {
      const recordMock = await runPlugin({
        query: 'mutation { rebootMachine(id: "1") }',
        errors: [{ message: 'Machine is powered off', extensions: { code: 'BAD_USER_INPUT' } }]
      })
      expect(recordMock).toHaveBeenCalledWith(expect.objectContaining({
        action: 'graphql.rebootMachine',
        status: 'FAILURE',
        mode: 'batch'
      }))
    })
  })
})
