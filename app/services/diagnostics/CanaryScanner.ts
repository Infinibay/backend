import * as os from 'os'
import type { CanaryGateReport } from './types'
import { isLoopbackIpv4, isPrivateIpv4 } from './DiagnosticSanitizer'

export interface CanarySeed {
  vmId?: string | null
  vmName?: string | null
  internalName?: string | null
  ownerEmail?: string | null
  ownerName?: string | null
  nodeName?: string | null
  departmentName?: string | null
  mintedTickets?: string[]
  extraCanaries?: string[]
  includeEnvSecrets?: boolean
}

export interface CanaryFileInput {
  path: string
  content: string | Buffer
}

interface StaticCategoryRule {
  category: string
  test: (text: string, isJsonLeaf?: boolean, keyHint?: string) => boolean
}

const GENERIC_IDENTITY_STOP_WORDS = new Set([
  'admin', 'administrator', 'user', 'users', 'guest', 'root', 'system', 'default',
  'operator', 'owner', 'staff', 'team', 'info', 'support', 'service', 'local',
  'host', 'node', 'desktop', 'server', 'client', 'test', 'demo', 'master', 'main'
])

function isGenericStopWord (raw: string): boolean {
  return GENERIC_IDENTITY_STOP_WORDS.has(raw.trim().toLowerCase())
}

const VERSION_KEYS = new Set([
  'version',
  'driver_version',
  'driver_ver',
  'nv_kernel_ver',
  'nv_staged_ver',
  'kernel_release',
  'backend_version',
  'client_version',
  'host_version',
  'dxvk_ver',
  'vkd3d_ver',
  'viosock_driver_ver',
  'mesa_ver',
  'infinigpu_version',
  'helios_version',
  'os_version',
  'offline_os_version',
  'vulkan_api_version'
])

const STATIC_EMAIL_RX = /[^\s@"'<>\\/,;:()[\]{}]+@[^\s@"'<>\\/,;:()[\]{}]+\.[^\s@"'<>\\/,;:()[\]{}]{2,}/u
const STATIC_JWT_OR_BEARER_RX = /(?:\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b(?:Bearer|Basic)\s+(?!\[REDACTED_SECRET\])[A-Za-z0-9+/=._-]{8,})/i
const STATIC_PEM_RX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const STATIC_IPV4_RX = /(?<![vV0-9.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![0-9.])/g
const STATIC_HOME_USER_PATH_RX = /(?:\/(?:home|Users)\/(?!\[USER\])[^/\s"'<>\\]+|[A-Za-z]:[\\/]Users[\\/](?!\[USER\])[^\\/\s"'<>]+|\/mnt\/[a-z]\/Users\/(?!\[USER\])[^/\s"'<>]+)/i
const STATIC_CONNECTION_SECRET_RX = /(?:(?:^|[?&,\s;("'])(?:ticket|token|session_token|access_token|refresh_token|password|passwd|secret|api_key|apikey)\s*[=:]\s*["']?(?!\[REDACTED_SECRET\]|true\b|false\b|null\b|none\b|missing\b|present\b|valid\b|invalid\b)[A-Za-z0-9._+/=-]{6,}|\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@"']+:[^@\s/"']+@|\b(?:infinibay|infinigpu):\/\/[^\s"'<>]+|\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{32,64}\b)/i
const STATIC_COOKIE_OR_AUTH_RX = /\b(?:Set-Cookie|Cookie|Authorization|X-InfiniGPU-Secret|X-Helios-Secret|X-Cluster-Token|X-Diag-Download-Token)\s*:\s*(?!\[REDACTED_SECRET\])[^\s"',;\r\n]{4,}/i

const BASE64_CANDIDATE_RX = /\b[A-Za-z0-9+/_-]{16,}={0,2}\b/g
const BASE64_IMAGE_PREFIX_RX = /\b(?:iVBORw0KGgo|\/9j\/4AAQ|UklGR[A-Za-z0-9+/]|R0lGODlh)[A-Za-z0-9+/=]{8,}/

function foldUnicode (s: string): string {
  return s
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function escapeRegExp (s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasPublicIpv4 (text: string, keyHint?: string): boolean {
  if (keyHint && VERSION_KEYS.has(keyHint.toLowerCase())) {
    return false
  }
  STATIC_IPV4_RX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = STATIC_IPV4_RX.exec(text)) !== null) {
    const ip = match[0]
    if (!isLoopbackIpv4(ip) && !isPrivateIpv4(ip)) {
      return true
    }
  }
  return false
}

function hasRawBinaryImageMagic (buf: Buffer): boolean {
  if (buf.length < 4) return false
  // PNG: 89 50 4E 47
  if (buf.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47])) !== -1) return true
  // JPEG: FF D8 FF
  if (buf.indexOf(Buffer.from([0xff, 0xd8, 0xff])) !== -1) return true
  // GIF: GIF87a / GIF89a
  if (buf.indexOf(Buffer.from('GIF89a', 'ascii')) !== -1 || buf.indexOf(Buffer.from('GIF87a', 'ascii')) !== -1) {
    return true
  }
  // WebP: RIFF....WEBP
  const riffIdx = buf.indexOf(Buffer.from('RIFF', 'ascii'))
  if (riffIdx !== -1 && riffIdx + 12 <= buf.length && buf.subarray(riffIdx + 8, riffIdx + 12).toString('ascii') === 'WEBP') {
    return true
  }
  return false
}

function safeUrlDecode (text: string): string {
  let current = text
  for (let pass = 0; pass < 2; pass++) {
    try {
      const decoded = decodeURIComponent(current.replace(/%(?![0-9A-Fa-f]{2})/g, '%25'))
      if (decoded === current) break
      current = decoded
    } catch {
      break
    }
  }
  return current
}

const STATIC_RULES: readonly StaticCategoryRule[] = [
  {
    category: 'email',
    test: (text) => STATIC_EMAIL_RX.test(text)
  },
  {
    category: 'jwt_or_bearer',
    test: (text) => STATIC_JWT_OR_BEARER_RX.test(text)
  },
  {
    category: 'pem_private_key',
    test: (text) => STATIC_PEM_RX.test(text)
  },
  {
    category: 'public_ipv4',
    test: (text, _isJsonLeaf, keyHint) => hasPublicIpv4(text, keyHint)
  },
  {
    category: 'home_user_path',
    test: (text) => STATIC_HOME_USER_PATH_RX.test(text)
  },
  {
    category: 'connection_secret',
    test: (text) => STATIC_CONNECTION_SECRET_RX.test(text) || BASE64_IMAGE_PREFIX_RX.test(text)
  },
  {
    category: 'cookie_or_auth_header',
    test: (text) => STATIC_COOKIE_OR_AUTH_RX.test(text)
  }
]

interface DynamicCanaryToken {
  raw: string
  folded: string
  shortWordBoundary: boolean
  category: string
}

/**
 * Fail-closed Zero-PII Canary Gate.
 *
 * Scans EVERY byte of EVERY bundle file across raw bytes, JSON-decoded leaf values,
 * URL-decoded & NFKC/diacritic-folded text, and opportunistic Base64 decoded payloads.
 *
 * NEVER returns matched secret values in its report!
 */
export class CanaryScanner {
  private readonly dynamicTokens: DynamicCanaryToken[] = []

  constructor (seed: CanarySeed = {}) {
    this.loadSeed(seed)
  }

  private addToken (raw: string | null | undefined, category: string, minLen = 3): void {
    if (!raw || typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (trimmed.length < minLen) return
    const folded = foldUnicode(trimmed)
    if (folded.length < minLen) return
    // Never add placeholders or trivial generic words that would self-DoS
    if (/^\[REDACTED_[A-Z0-9_]+\]$/.test(trimmed)) return
    if (this.dynamicTokens.some(t => t.folded === folded && t.category === category)) return
    this.dynamicTokens.push({
      raw: trimmed,
      folded,
      shortWordBoundary: trimmed.length <= 4,
      category
    })
  }

  private loadSeed (seed: CanarySeed): void {
    this.addToken(seed.vmId, 'dynamic_vm_identity', 6)
    this.addToken(seed.vmName, 'dynamic_vm_identity', 3)
    this.addToken(seed.internalName, 'dynamic_vm_identity', 4)
    this.addToken(seed.nodeName, 'dynamic_node_identity', 4)
    if (seed.departmentName && !isGenericStopWord(seed.departmentName)) {
      this.addToken(seed.departmentName, 'dynamic_department_identity', 3)
    }

    if (seed.ownerEmail) {
      const email = seed.ownerEmail.trim()
      this.addToken(email, 'dynamic_owner_identity', 5)
      const atIdx = email.indexOf('@')
      if (atIdx > 0) {
        const local = email.slice(0, atIdx)
        if (local.length >= 4 && !isGenericStopWord(local)) {
          this.addToken(local, 'dynamic_owner_identity', 4)
        }
      }
    }
    if (seed.ownerName) {
      if (!isGenericStopWord(seed.ownerName)) {
        this.addToken(seed.ownerName, 'dynamic_owner_identity', 3)
      }
      for (const part of seed.ownerName.trim().split(/\s+/)) {
        if (part.length >= 3 && !isGenericStopWord(part)) {
          this.addToken(part, 'dynamic_owner_identity', 3)
        }
      }
    }

    const hostname = os.hostname()
    if (hostname && hostname !== 'localhost' && hostname.length >= 5) {
      this.addToken(hostname, 'dynamic_node_identity', 5)
    }

    if (seed.mintedTickets) {
      for (const t of seed.mintedTickets) {
        this.addToken(t, 'dynamic_minted_ticket', 8)
      }
    }

    if (seed.extraCanaries) {
      for (const c of seed.extraCanaries) {
        this.addToken(c, 'dynamic_sensitive_token', 6)
      }
    }

    if (seed.includeEnvSecrets !== false) {
      const envSecrets = [
        process.env.TOKENKEY,
        process.env.INFINIGPU_SESSION_SECRET,
        process.env.INFINIGPU_CONTROL_SECRET,
        process.env.INFINIGPU_SECRET,
        process.env.HELIOS_CONTROL_SECRET,
        process.env.HELIOS_AUTH_SECRET,
        process.env.HELIOS_SECRET,
        process.env.IDENTITY_SECRET_KEY
      ]
      for (const s of envSecrets) {
        this.addToken(s, 'dynamic_env_secret', 8)
      }
      if (process.env.DATABASE_URL) {
        const m = /^[^:]+:\/\/[^:]+:([^@]+)@/.exec(process.env.DATABASE_URL)
        if (m && m[1] && m[1].length >= 6) {
          this.addToken(m[1], 'dynamic_env_secret', 6)
        }
      }
    }
  }

  public addDynamicCanary (token: string, category = 'dynamic_sensitive_token'): void {
    this.addToken(token, category, 6)
  }

  private checkDynamicTokens (text: string, categoriesHit: Set<string>): number {
    let hits = 0
    const folded = foldUnicode(text)
    for (const token of this.dynamicTokens) {
      if (token.shortWordBoundary) {
        const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token.folded)}(?![A-Za-z0-9_])`, 'i')
        if (rx.test(folded)) {
          categoriesHit.add(token.category)
          hits++
        }
      } else if (folded.includes(token.folded)) {
        categoriesHit.add(token.category)
        hits++
      }
    }
    return hits
  }

  private checkStaticRules (text: string, categoriesHit: Set<string>, isJsonLeaf: boolean, keyHint?: string): number {
    let hits = 0
    for (const rule of STATIC_RULES) {
      if (rule.test(text, isJsonLeaf, keyHint)) {
        categoriesHit.add(rule.category)
        hits++
      }
    }
    return hits
  }

  private scanLeafText (text: string, categoriesHit: Set<string>, isJsonLeaf: boolean, keyHint?: string): number {
    let hits = 0
    hits += this.checkStaticRules(text, categoriesHit, isJsonLeaf, keyHint)
    hits += this.checkDynamicTokens(text, categoriesHit)

    // URL-decoded view (catches %40, %5C, %3D bypasses)
    if (text.includes('%')) {
      const decoded = safeUrlDecode(text)
      if (decoded !== text) {
        hits += this.checkStaticRules(decoded, categoriesHit, isJsonLeaf, keyHint)
        hits += this.checkDynamicTokens(decoded, categoriesHit)
      }
    }

    // Opportunistic Base64 view (skips allowlisted sha256/bundle_id hex fields)
    const lk = (keyHint ?? '').toLowerCase()
    const isHashKey = lk === 'sha256' || lk === 'archivesha256' || lk === 'bundleid' || lk === 'bundle_id'
    if (!isHashKey) {
      BASE64_CANDIDATE_RX.lastIndex = 0
      let m: RegExpExecArray | null
      let inspected = 0
      while ((m = BASE64_CANDIDATE_RX.exec(text)) !== null && inspected < 32) {
        const candidate = m[0]
        // Pure hex strings (e.g. sha256) or short tokens are skipped here
        if (/^[0-9a-fA-F]+$/.test(candidate) || candidate.length < 16 || candidate.length > 512) {
          continue
        }
        inspected++
        try {
          const b64 = candidate.replace(/-/g, '+').replace(/_/g, '/')
          const decodedBuf = Buffer.from(b64, 'base64')
          if (decodedBuf.length < 8) continue
          if (hasRawBinaryImageMagic(decodedBuf)) {
            categoriesHit.add('connection_secret')
            hits++
            continue
          }
          const asUtf8 = decodedBuf.toString('utf8')
          // Only test if decoded bytes look mostly printable UTF-8 or UTF-16LE
          const printableCount = (asUtf8.match(/[\x20-\x7e\t\r\n]/g) ?? []).length
          if (printableCount / Math.max(1, asUtf8.length) > 0.75) {
            hits += this.checkStaticRules(asUtf8, categoriesHit, true)
            hits += this.checkDynamicTokens(asUtf8, categoriesHit)
          } else if (decodedBuf.length >= 16 && decodedBuf.length % 2 === 0) {
            const asUtf16 = decodedBuf.toString('utf16le')
            const p16 = (asUtf16.match(/[\x20-\x7e]/g) ?? []).length
            if (p16 / Math.max(1, asUtf16.length) > 0.75) {
              hits += this.checkStaticRules(asUtf16, categoriesHit, true)
              hits += this.checkDynamicTokens(asUtf16, categoriesHit)
            }
          }
        } catch {
          // Ignore non-base64 tokens
        }
      }
    }

    return hits
  }

  private walkJsonLeaves (val: unknown, categoriesHit: Set<string>, keyHint?: string): number {
    if (val === null || val === undefined) return 0
    if (typeof val === 'string') {
      return this.scanLeafText(val, categoriesHit, true, keyHint)
    }
    if (Array.isArray(val)) {
      let total = 0
      for (const item of val) {
        total += this.walkJsonLeaves(item, categoriesHit, keyHint)
      }
      return total
    }
    if (typeof val === 'object') {
      let total = 0
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        total += this.walkJsonLeaves(v, categoriesHit, k)
      }
      return total
    }
    return 0
  }

  public scan (files: CanaryFileInput[]): CanaryGateReport {
    const categoriesHit = new Set<string>()
    let checkedBytes = 0
    let hitsCount = 0

    for (const file of files) {
      const buf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8')
      checkedBytes += buf.length

      // Raw byte checks: NUL bytes (UTF-16LE smuggling) and raw image magic
      if (buf.indexOf(0x00) !== -1) {
        categoriesHit.add('binary_nul_smuggling')
        hitsCount++
      }
      if (hasRawBinaryImageMagic(buf)) {
        categoriesHit.add('connection_secret')
        hitsCount++
      }

      const rawText = buf.toString('utf8')

      // Prefer JSON leaf view for .json files so schema keys like "max_mb" never false-trigger short names
      if (file.path.endsWith('.json')) {
        try {
          const parsed = JSON.parse(rawText)
          hitsCount += this.walkJsonLeaves(parsed, categoriesHit)
          // Also scan raw text with static secret rules (catches malformed or escape tricks)
          hitsCount += this.checkStaticRules(rawText, categoriesHit, false)
          continue
        } catch {
          // Fall through to plain text scan if JSON fails to parse
        }
      }

      hitsCount += this.scanLeafText(rawText, categoriesHit, false)
    }

    const dynamicCategoryCount = new Set(this.dynamicTokens.map(t => t.category)).size
    const categoriesScanned = STATIC_RULES.length + Math.max(1, dynamicCategoryCount)

    return {
      passed: hitsCount === 0 && categoriesHit.size === 0,
      hitsCount,
      checkedBytes,
      categoriesScanned,
      categoriesHit: Array.from(categoriesHit).sort()
    }
  }
}
