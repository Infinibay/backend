import * as os from 'os'
import type { SanitizationCounts } from './types'

export interface SanitizerSeed {
  vmId?: string | null
  vmName?: string | null
  internalName?: string | null
  nodeId?: string | null
  nodeName?: string | null
  userId?: string | null
  userEmail?: string | null
  userName?: string | null
  departmentId?: string | null
  departmentName?: string | null
  extraSecrets?: string[]
  extraHostnames?: string[]
}

interface EntityRule {
  raw: string
  folded: string
  replacement: string
  shortWordBoundary: boolean
}

const GENERIC_ENTITY_STOP_WORDS = new Set([
  'admin', 'administrator', 'user', 'users', 'guest', 'root', 'system', 'default',
  'operator', 'owner', 'staff', 'team', 'info', 'support', 'service', 'local',
  'host', 'node', 'desktop', 'server', 'client', 'test', 'demo', 'master', 'main'
])

function isGenericEntityWord (raw: string): boolean {
  return GENERIC_ENTITY_STOP_WORDS.has(raw.trim().toLowerCase())
}

const SENSITIVE_KEY_EXACT = new Set([
  'password',
  'graphicpassword',
  'secret',
  'ticket',
  'token',
  'sessiontoken',
  'session_token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'api_key',
  'privatekey',
  'private_key'
])

const WINDOW_TITLE_KEYS = new Set([
  'windowtitle',
  'window_title',
  'windowtitles',
  'window_titles',
  'appname',
  'app_name',
  'icons',
  'icon_base64',
  'clipboard'
])

const VERSION_LIKE_KEYS = new Set([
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

const ALLOWLISTED_HEX_KEYS = new Set([
  'bundleid',
  'bundle_id',
  'sha256',
  'archivesha256',
  'crc32',
  'git_sha',
  'git_sha7',
  'vsock_status_hex',
  'last_off_hex',
  'features_hex',
  'active_features_hex',
  'cap_eff_hex'
])

// Strict RFC-compliant 0..255 IPv4 pattern with version-prefix negative lookbehind
const IPV4_REGEX = /(?<![vV0-9.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![0-9.])/g

// RFC 4291 IPv6 (including compressed ::, link-local %zone, and IPv4-mapped ::ffff:a.b.c.d)
const IPV6_REGEX = /(?<![A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|:(?::[0-9a-fA-F]{1,4}){1,7}|::ffff:(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))(?:%[A-Za-z0-9_.-]+)?(?![A-Za-z0-9:])/gi

const MAC_REGEX = /\b(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}\b/g

// Unicode-safe email pattern
const EMAIL_REGEX = /[^\s@"'<>\\/,;:()[\]{}]+@[^\s@"'<>\\/,;:()[\]{}]+\.[^\s@"'<>\\/,;:()[\]{}]{2,}/gu

// PEM private key blocks
const PEM_KEY_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

// JWT (3 base64url segments starting with eyJ)
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

// InfiniGPU HMAC tickets (`<base64url>.<43-char-base64url>`)
const HMAC_TICKET_REGEX = /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{32,64}\b/g

// Authorization / Cookie headers
const AUTH_HEADER_REGEX = /\b(Authorization|X-InfiniGPU-Secret|X-Helios-Secret|X-Cluster-Token|X-Api-Key|X-Diag-Download-Token)\s*[:=]\s*(?:Bearer\s+|Basic\s+)?[^\s"',;\r\n]+/gi
const BEARER_BASIC_REGEX = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}/gi
const COOKIE_HEADER_REGEX = /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]+/gi

// Query / KV credentials
const KV_SECRET_REGEX = /([?&,\s;("']|^)(ticket|token|session_token|access_token|refresh_token|password|passwd|pwd|secret|api_key|apikey|sig|signature|auth)\s*([=:])\s*["']?([^\s&"',;)}\r\n]{4,})["']?/gi

// DB connection URIs with credentials
const DB_URI_REGEX = /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@"']+:[^@\s/"']+@[^\s"'<>]+/gi

// Connection URIs (infinibay:// / infinigpu://)
const CONNECT_URI_REGEX = /\b(?:infinibay|infinigpu):\/\/[^\s"'<>]+/gi

// SSH public keys & WireGuard keys
const SSH_KEY_REGEX = /\bssh-(?:ed25519|rsa|ecdsa)\s+[A-Za-z0-9+/=]{24,}(?:\s+\S+)?/g
const BASE64_IMAGE_REGEX = /\b(?:iVBORw0KGgo|\/9j\/4AAQ|UklGR[A-Za-z0-9+/]|R0lGODlh)[A-Za-z0-9+/=]{12,}/g

// Home / user directory paths (Linux, macOS, Windows backslash, forward slash, extended Win32, WSL)
const LINUX_HOME_PATH_REGEX = /(\/(?:home|Users)\/)(?!\[USER\])([^/\s"'<>\\]+)/g
const WIN_USER_PATH_REGEX = /((?:\\\\\?\\)?[A-Za-z]:[\\/]Users[\\/])(?!\[USER\])([^\\/\s"'<>]+(?:\s+[A-Za-zÀ-ÿ0-9._-]+)?(?=[\\/]|$|["'\s]))/gi
const WSL_USER_PATH_REGEX = /(\/mnt\/[a-z]\/Users\/)(?!\[USER\])([^/\s"'<>]+)/gi

// UNC paths: \\SERVER\Share\...
const UNC_PATH_REGEX = /\\\\(?![.?]\\)[A-Za-z0-9._-]+\\[^\s"'<>]+/g

// Windows SIDs & AD domain\user
const WIN_SID_REGEX = /\bS-1-5-21-\d+-\d+-\d+-\d+\b/g

// Local / corporate mDNS & NetBIOS hostnames
const NETBIOS_HOST_REGEX = /\b(?:DESKTOP|LAPTOP|WIN)-[A-Z0-9]{5,}\b/g
const LOCAL_FQDN_REGEX = /\b[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.(?:local|lan|home|corp|internal|localdomain|arpa)\b/gi

function foldUnicode (input: string): string {
  return input
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function escapeRegExp (s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isLoopbackIpv4 (ip: string): boolean {
  return ip === '127.0.0.1' || ip === '0.0.0.0' || ip.startsWith('127.')
}

export function isPrivateIpv4 (ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false
  }
  if (parts[0] === 10) return true
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  if (parts[0] === 169 && parts[1] === 254) return true
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true
  return false
}

export function isLoopbackIpv6 (ip: string): boolean {
  const clean = ip.toLowerCase().split('%')[0]
  return clean === '::1' || clean === '::' || clean === '0:0:0:0:0:0:0:1'
}

/**
 * 4-stage strictly in-RAM Zero-PII Diagnostic Sanitizer.
 *
 * - Stage 1: Deterministic pseudonymization map (`vm-01`, `node-01`, `user-01`, `dept-01`)
 * - Stage 2: Secret & credential redaction (JWT, Bearer, ticket=, token=, password=, PEM, cookies, URIs)
 * - Stage 3: Network & identity redaction (emails, public/LAN IPv4, IPv6, MAC, user home paths, UNC, window titles)
 * - Stage 4: Recursive deep-scrub for JSON objects, evidence maps, strings, and log lines.
 */
export class DiagnosticSanitizer {
  private readonly entityRules: EntityRule[] = []
  private readonly secretLiterals: string[] = []
  private readonly stats: SanitizationCounts = {
    pseudonymizedEntities: 0,
    secretsRedacted: 0,
    emailsRedacted: 0,
    ipsRedacted: 0,
    macsRedacted: 0,
    pathsRedacted: 0,
    windowTitlesRedacted: 0
  }

  constructor (seed: SanitizerSeed = {}) {
    this.seedEntities(seed)
  }

  private addEntity (raw: string | null | undefined, replacement: string): void {
    if (!raw || typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (trimmed.length < 2) return
    const folded = foldUnicode(trimmed)
    if (folded.length < 2) return
    if (this.entityRules.some(r => r.folded === folded)) return
    this.entityRules.push({
      raw: trimmed,
      folded,
      replacement,
      shortWordBoundary: trimmed.length <= 4
    })
  }

  public addSecretLiteral (secret: string | null | undefined): void {
    if (!secret || typeof secret !== 'string') return
    const trimmed = secret.trim()
    if (trimmed.length < 6) return
    if (!this.secretLiterals.includes(trimmed)) {
      this.secretLiterals.push(trimmed)
      this.secretLiterals.sort((a, b) => b.length - a.length)
    }
  }

  private seedEntities (seed: SanitizerSeed): void {
    // Stage 1 deterministic pseudonymization map
    this.addEntity(seed.vmId, 'vm-01')
    this.addEntity(seed.vmName, 'vm-01')
    this.addEntity(seed.internalName, 'vm-01')

    this.addEntity(seed.nodeId, 'node-01')
    this.addEntity(seed.nodeName, 'node-01')

    this.addEntity(seed.userId, 'user-01')
    if (seed.userEmail) {
      const email = seed.userEmail.trim()
      this.addEntity(email, '[REDACTED_EMAIL]')
      const atIdx = email.indexOf('@')
      if (atIdx > 0) {
        const localPart = email.slice(0, atIdx)
        const domainPart = email.slice(atIdx + 1)
        if (!isGenericEntityWord(localPart)) {
          this.addEntity(localPart, 'user-01')
        }
        if (domainPart.length >= 4) {
          this.addEntity(domainPart, '[REDACTED_DOMAIN]')
        }
        for (const tok of localPart.split(/[._+-]+/)) {
          if (tok.length >= 4 && !isGenericEntityWord(tok)) {
            this.addEntity(tok, 'user-01')
          }
        }
      }
    }
    if (seed.userName) {
      if (!isGenericEntityWord(seed.userName)) {
        this.addEntity(seed.userName, 'user-01')
      }
      for (const tok of seed.userName.trim().split(/\s+/)) {
        if (tok.length >= 3 && !isGenericEntityWord(tok)) {
          this.addEntity(tok, 'user-01')
        }
      }
    }

    this.addEntity(seed.departmentId, 'dept-01')
    if (seed.departmentName && !isGenericEntityWord(seed.departmentName)) {
      this.addEntity(seed.departmentName, 'dept-01')
    }

    const hostName = os.hostname()
    if (hostName && hostName !== 'localhost' && hostName.length >= 4) {
      this.addEntity(hostName, 'node-01')
    }
    if (seed.extraHostnames) {
      for (const h of seed.extraHostnames) {
        this.addEntity(h, 'node-01')
      }
    }

    if (seed.extraSecrets) {
      for (const s of seed.extraSecrets) {
        this.addSecretLiteral(s)
      }
    }

    // Seed active process env secrets if set (never serialized, only used to redact!)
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
      this.addSecretLiteral(s)
    }
    if (process.env.DATABASE_URL) {
      const m = /^[^:]+:\/\/[^:]+:([^@]+)@/.exec(process.env.DATABASE_URL)
      if (m && m[1] && m[1].length >= 6) {
        this.addSecretLiteral(m[1])
      }
    }

    // Longest entities first so full names/emails are replaced before substrings
    this.entityRules.sort((a, b) => b.raw.length - a.raw.length)
  }

  public getStats (): SanitizationCounts {
    return { ...this.stats }
  }

  /**
   * Stage 1..3 string scrubber.
   */
  public scrubString (input: string, keyHint?: string): string {
    if (!input) return input

    const normalizedKey = (keyHint ?? '').toLowerCase()
    if (SENSITIVE_KEY_EXACT.has(normalizedKey)) {
      this.stats.secretsRedacted++
      return '[REDACTED_SECRET]'
    }
    if (WINDOW_TITLE_KEYS.has(normalizedKey)) {
      this.stats.windowTitlesRedacted++
      return '[REDACTED_WINDOW_TITLE]'
    }

    let out = input
    // Strip NUL bytes (UTF-16LE smuggling defense)
    if (out.includes('\x00')) {
      out = out.replace(/\x00/g, '')
    }

    // Stage 2 (secrets first, before entity substitution could partially mutate a secret)
    for (const literal of this.secretLiterals) {
      if (out.includes(literal)) {
        out = out.split(literal).join('[REDACTED_SECRET]')
        this.stats.secretsRedacted++
      }
    }

    out = out.replace(PEM_KEY_REGEX, () => {
      this.stats.secretsRedacted++
      return '[REDACTED_SECRET]'
    })

    out = out.replace(DB_URI_REGEX, (_match, proto: string) => {
      this.stats.secretsRedacted++
      return `${proto}://[REDACTED_SECRET]`
    })

    out = out.replace(CONNECT_URI_REGEX, () => {
      this.stats.secretsRedacted++
      return '[REDACTED_SECRET]'
    })

    out = out.replace(AUTH_HEADER_REGEX, (_m, header: string) => {
      this.stats.secretsRedacted++
      return `${header}: [REDACTED_SECRET]`
    })

    out = out.replace(COOKIE_HEADER_REGEX, (_m, header: string) => {
      this.stats.secretsRedacted++
      return `${header}: [REDACTED_SECRET]`
    })

    out = out.replace(JWT_REGEX, () => {
      this.stats.secretsRedacted++
      return '[REDACTED_SECRET]'
    })

    out = out.replace(HMAC_TICKET_REGEX, () => {
      this.stats.secretsRedacted++
      return '[REDACTED_SECRET]'
    })

    out = out.replace(BEARER_BASIC_REGEX, (_m, scheme: string) => {
      this.stats.secretsRedacted++
      return `${scheme} [REDACTED_SECRET]`
    })

    out = out.replace(KV_SECRET_REGEX, (_m, prefix: string, key: string, sep: string) => {
      this.stats.secretsRedacted++
      return `${prefix}${key}${sep}[REDACTED_SECRET]`
    })

    out = out.replace(SSH_KEY_REGEX, () => {
      this.stats.secretsRedacted++
      return '[REDACTED_SECRET]'
    })

    out = out.replace(BASE64_IMAGE_REGEX, () => {
      this.stats.secretsRedacted++
      return '[REDACTED_IMAGE_B64]'
    })

    // Stage 3: Network & identity redaction
    out = out.replace(EMAIL_REGEX, () => {
      this.stats.emailsRedacted++
      return '[REDACTED_EMAIL]'
    })

    // User home paths (Linux, macOS, Windows, WSL) + UNC
    out = out.replace(UNC_PATH_REGEX, () => {
      this.stats.pathsRedacted++
      return '[REDACTED_UNC_PATH]'
    })

    out = out.replace(WIN_USER_PATH_REGEX, (_m, prefix: string) => {
      this.stats.pathsRedacted++
      const normalizedPrefix = prefix.replace(/^\\\\\?\\/, '').replace(/\//g, '\\')
      return `${normalizedPrefix}[USER]`
    })

    out = out.replace(LINUX_HOME_PATH_REGEX, (_m, prefix: string) => {
      this.stats.pathsRedacted++
      return `${prefix}[USER]`
    })

    out = out.replace(WSL_USER_PATH_REGEX, (_m, prefix: string) => {
      this.stats.pathsRedacted++
      return `${prefix}[USER]`
    })

    out = out.replace(WIN_SID_REGEX, () => {
      this.stats.pseudonymizedEntities++
      return '[REDACTED_SID]'
    })

    out = out.replace(MAC_REGEX, () => {
      this.stats.macsRedacted++
      return '[REDACTED_MAC]'
    })

    // IPv6 (before IPv4 so ::ffff:a.b.c.d is matched cleanly as IPv6)
    out = out.replace(IPV6_REGEX, (match) => {
      if (isLoopbackIpv6(match)) return match
      this.stats.ipsRedacted++
      return '[REDACTED_IPV6]'
    })

    // IPv4 (preserve loopback 127.0.0.1 / 0.0.0.0 and version fields like 1.3.290.0)
    if (!VERSION_LIKE_KEYS.has(normalizedKey)) {
      out = out.replace(IPV4_REGEX, (match) => {
        if (isLoopbackIpv4(match)) return match
        this.stats.ipsRedacted++
        return isPrivateIpv4(match) ? '[REDACTED_LAN_IP]' : '[REDACTED_PUB_IP]'
      })
    }

    out = out.replace(NETBIOS_HOST_REGEX, () => {
      this.stats.pseudonymizedEntities++
      return '[REDACTED_HOST]'
    })

    out = out.replace(LOCAL_FQDN_REGEX, () => {
      this.stats.pseudonymizedEntities++
      return '[REDACTED_HOST]'
    })

    // Stage 1: Deterministic pseudonymization of known entity tokens
    if (!ALLOWLISTED_HEX_KEYS.has(normalizedKey)) {
      out = this.applyEntityPseudonymization(out)
    }

    return out
  }

  private applyEntityPseudonymization (input: string): string {
    let out = input
    for (const rule of this.entityRules) {
      if (rule.shortWordBoundary) {
        const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(rule.raw)}(?![A-Za-z0-9_])`, 'gi')
        out = out.replace(rx, () => {
          this.stats.pseudonymizedEntities++
          return rule.replacement
        })
      } else {
        // First fast case-insensitive match on raw string
        const rx = new RegExp(escapeRegExp(rule.raw), 'gi')
        if (rx.test(out)) {
          out = out.replace(rx, () => {
            this.stats.pseudonymizedEntities++
            return rule.replacement
          })
        } else if (foldUnicode(out).includes(rule.folded)) {
          // Diacritic-insensitive fallback (e.g. "Andrés" vs "Andres")
          const foldedChars = Array.from(rule.raw)
            .map(ch => {
              const base = foldUnicode(ch)
              if (/[a-z]/.test(base)) {
                return `${escapeRegExp(base)}[\\u0300-\\u036f]*`
              }
              return escapeRegExp(ch)
            })
            .join('')
          const nfd = out.normalize('NFD')
          const diacriticRx = new RegExp(foldedChars, 'gi')
          const replaced = nfd.replace(diacriticRx, () => {
            this.stats.pseudonymizedEntities++
            return rule.replacement
          })
          out = replaced.normalize('NFC')
        }
      }
    }
    return out
  }

  /**
   * Stage 4: Recursive deep-scrub for arbitrary JSON values, evidence maps, and log arrays.
   */
  public scrubValue<T> (value: T, keyHint?: string): T {
    if (value === null || value === undefined) {
      return value
    }
    if (typeof value === 'string') {
      return this.scrubString(value, keyHint) as unknown as T
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return value
    }
    if (Array.isArray(value)) {
      return value.map(item => this.scrubValue(item, keyHint)) as unknown as T
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj)) {
        const lk = k.toLowerCase()
        if (SENSITIVE_KEY_EXACT.has(lk)) {
          this.stats.secretsRedacted++
          out[k] = '[REDACTED_SECRET]'
        } else if (WINDOW_TITLE_KEYS.has(lk)) {
          this.stats.windowTitlesRedacted++
          out[k] = '[REDACTED_WINDOW_TITLE]'
        } else {
          out[k] = this.scrubValue(v, k)
        }
      }
      return out as T
    }
    return value
  }
}
