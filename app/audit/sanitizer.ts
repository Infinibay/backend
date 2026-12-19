import { sanitizeErrorForUser } from '@utils/sanitizeError'

export const AUDIT_REDACTED = '[REDACTED]'
export const AUDIT_TRUNCATED = '[TRUNCATED]'
export const AUDIT_CIRCULAR = '[CIRCULAR]'

export const DEFAULT_MAX_DEPTH = 6
export const DEFAULT_MAX_STRING_LENGTH = 2000
export const DEFAULT_MAX_SERIALIZED_BYTES = 32768

export interface SanitizeOptions {
  maxDepth?: number
  maxStringLength?: number
  maxSerializedBytes?: number
}

// Normalized keys (lowercase, hyphens and underscores stripped).
const EXACT_SENSITIVE_KEYS = new Set<string>([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'passcode',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'tokenhash',
  'jwt',
  'secret',
  'clientsecret',
  'bindpasswordsecret',
  'webhooksecret',
  'apisecret',
  'apikey',
  'privatekey',
  'publickey',
  'sshkey',
  'signingkey',
  'encryptionkey',
  'licensekey',
  'sessionkey',
  'tlskey',
  'authorization',
  'cookie',
  'setcookie',
  'xapikey',
  'credential',
  'credentials',
  'otp',
  'totp',
  'mfacode',
  'recoverycode',
  'certificate',
  'pem'
])

// Substrings matched against normalized keys (lowercase, no `-`/`_`).
// Excludes bare `key` so harmless names like `keyboard`, `hotkey`, or `sortKey` are preserved.
const SENSITIVE_KEY_SUBSTRINGS: readonly string[] = [
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'secret',
  'token',
  'apikey',
  'privatekey',
  'publickey',
  'sshkey',
  'signingkey',
  'encryptionkey',
  'licensekey',
  'sessionkey',
  'tlskey',
  'credential',
  'authorization',
  'cookie',
  'totp',
  'mfacode',
  'recoverycode',
  'certificate',
  'connectionstring',
  'databaseurl',
  'accesskey',
  'masterkey',
  'authcode'
]

// Short abbreviations matched only on segment boundaries (e.g. `user_pwd`, `auth-jwt`, `cert_pem`).
const SENSITIVE_SHORT_SEGMENT_RE = /(?:^|[-_])(pwd|jwt|otp|pem)(?:$|[-_])/i
const SENSITIVE_SHORT_CAMEL_RE = /(Pwd|Jwt|Otp|Pem)$/

const AUTH_HEADER_VALUE_RE = /^(?:Bearer|Basic)\s+\S/i
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const JWT_VALUE_RE = /^eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

const INLINE_PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?=$))/g
const INLINE_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi
const INLINE_BASIC_RE = /\bBasic\s+[A-Za-z0-9._~+/-]+=*/gi
const INLINE_JWT_RE = /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g
const INLINE_CREDENTIALED_URL_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/g

export function isSensitiveKey (key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '')
  if (EXACT_SENSITIVE_KEYS.has(normalized)) return true
  for (const sub of SENSITIVE_KEY_SUBSTRINGS) {
    if (normalized.includes(sub)) return true
  }
  if (SENSITIVE_SHORT_SEGMENT_RE.test(key) || SENSITIVE_SHORT_CAMEL_RE.test(key)) {
    return true
  }
  return false
}

export function isSensitiveValue (value: string): boolean {
  const trimmed = value.trim()
  if (AUTH_HEADER_VALUE_RE.test(trimmed)) return true
  if (PRIVATE_KEY_BLOCK_RE.test(value)) return true
  if (JWT_VALUE_RE.test(trimmed)) return true
  return false
}

export function sanitizeString (
  str: string,
  maxLen: number = DEFAULT_MAX_STRING_LENGTH
): string {
  if (isSensitiveValue(str)) return AUDIT_REDACTED

  const redacted = str
    .replace(INLINE_PEM_BLOCK_RE, AUDIT_REDACTED)
    .replace(INLINE_BEARER_RE, `Bearer ${AUDIT_REDACTED}`)
    .replace(INLINE_BASIC_RE, `Basic ${AUDIT_REDACTED}`)
    .replace(INLINE_JWT_RE, AUDIT_REDACTED)
    .replace(INLINE_CREDENTIALED_URL_RE, `$1$2:${AUDIT_REDACTED}@`)

  if (redacted.length > maxLen) {
    return `${redacted.slice(0, maxLen)}…${AUDIT_TRUNCATED}`
  }
  return redacted
}

function sanitizeInternal (
  value: unknown,
  depth: number,
  maxDepth: number,
  maxStringLength: number,
  ancestors: WeakSet<object>
): unknown {
  if (value === null || value === undefined) return value

  const valueType = typeof value
  if (valueType === 'string') {
    return sanitizeString(value as string, maxStringLength)
  }
  if (valueType === 'boolean' || valueType === 'number') {
    return value
  }
  if (valueType === 'bigint') {
    return (value as bigint).toString()
  }
  if (valueType === 'function' || valueType === 'symbol') {
    return undefined
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeAuditError(value) ?? ''
    }
  }

  if (value instanceof RegExp) {
    return value.toString()
  }

  if (Buffer.isBuffer(value)) {
    return AUDIT_TRUNCATED
  }

  const obj = value as object
  if (ancestors.has(obj)) {
    return AUDIT_CIRCULAR
  }

  if (depth >= maxDepth) {
    return AUDIT_TRUNCATED
  }

  ancestors.add(obj)
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) =>
        sanitizeInternal(item, depth + 1, maxDepth, maxStringLength, ancestors)
      )
    }

    if (obj instanceof Set) {
      const items: unknown[] = []
      obj.forEach((item) => {
        items.push(sanitizeInternal(item, depth + 1, maxDepth, maxStringLength, ancestors))
      })
      return items
    }

    if (obj instanceof Map) {
      const mapped: Record<string, unknown> = {}
      obj.forEach((entryVal, entryKey) => {
        const keyStr = String(entryKey)
        if (isSensitiveKey(keyStr)) {
          mapped[keyStr] = AUDIT_REDACTED
        } else {
          const sanitized = sanitizeInternal(
            entryVal,
            depth + 1,
            maxDepth,
            maxStringLength,
            ancestors
          )
          if (sanitized !== undefined) {
            mapped[keyStr] = sanitized
          }
        }
      })
      return mapped
    }

    const record = obj as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record)) {
      if (isSensitiveKey(key)) {
        result[key] = AUDIT_REDACTED
        continue
      }
      const sanitized = sanitizeInternal(
        record[key],
        depth + 1,
        maxDepth,
        maxStringLength,
        ancestors
      )
      if (sanitized !== undefined) {
        result[key] = sanitized
      }
    }
    return result
  } finally {
    ancestors.delete(obj)
  }
}

export function safeJsonStringify (value: unknown): string {
  try {
    return JSON.stringify(value, (_key, val) =>
      typeof val === 'bigint' ? val.toString() : val
    )
  } catch {
    return JSON.stringify({ _error: 'unserializable' })
  }
}

function enforceMaxBytes (
  obj: Record<string, unknown>,
  maxSerializedBytes: number
): Record<string, unknown> {
  const initialJson = safeJsonStringify(obj)
  const initialBytes = Buffer.byteLength(initialJson, 'utf8')
  if (initialBytes <= maxSerializedBytes) {
    return obj
  }

  // Trim largest top-level entries first to preserve as much context as possible.
  const entries = Object.keys(obj).map((key) => ({
    key,
    bytes: Buffer.byteLength(safeJsonStringify(obj[key]), 'utf8')
  }))
  entries.sort((a, b) => b.bytes - a.bytes)

  const trimmed: Record<string, unknown> = { ...obj, _truncated: true }
  for (const entry of entries) {
    trimmed[entry.key] = AUDIT_TRUNCATED
    if (Buffer.byteLength(safeJsonStringify(trimmed), 'utf8') <= maxSerializedBytes) {
      return trimmed
    }
  }

  return {
    _truncated: true,
    _originalBytes: initialBytes,
    _keys: Object.keys(obj).slice(0, 50)
  }
}

export function sanitizeAuditValue (
  value: unknown,
  opts: SanitizeOptions = {}
): unknown {
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxStringLength = opts.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH
  const ancestors = new WeakSet<object>()
  return sanitizeInternal(value, 0, maxDepth, maxStringLength, ancestors)
}

export function sanitizeAuditObject (
  obj: Record<string, unknown> | null | undefined,
  opts: SanitizeOptions = {}
): Record<string, unknown> | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const maxSerializedBytes = opts.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES
  const sanitized = sanitizeAuditValue(obj, opts)
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
    return undefined
  }
  return enforceMaxBytes(sanitized as Record<string, unknown>, maxSerializedBytes)
}

export function sanitizeAuditError (err: unknown): string | undefined {
  if (err === null || err === undefined) return undefined

  let raw: string
  if (err instanceof Error) {
    raw = err.message
  } else if (typeof err === 'string') {
    raw = err
  } else {
    raw = String(err)
  }

  if (!raw) return undefined
  if (isSensitiveValue(raw)) return AUDIT_REDACTED

  // Redact inline PEM blocks, Bearer/Basic tokens, JWTs, and credentialed URLs inside error messages.
  const redacted = raw
    .replace(INLINE_PEM_BLOCK_RE, AUDIT_REDACTED)
    .replace(INLINE_BEARER_RE, `Bearer ${AUDIT_REDACTED}`)
    .replace(INLINE_BASIC_RE, `Basic ${AUDIT_REDACTED}`)
    .replace(INLINE_JWT_RE, AUDIT_REDACTED)
    .replace(INLINE_CREDENTIALED_URL_RE, `$1$2:${AUDIT_REDACTED}@`)

  const sanitized = sanitizeErrorForUser(redacted)
  return sanitized ?? undefined
}

export const AuditSanitizer = {
  sanitizeString,
  sanitizeValue: sanitizeAuditValue,
  sanitizeObject: sanitizeAuditObject,
  sanitizeError: sanitizeAuditError,
  isSensitiveKey,
  isSensitiveValue
}
