import crypto from 'node:crypto'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { URL } from 'node:url'
import logger from '@main/logger'

export type RedfishResetType = 'ForceOff' | 'ForceRestart' | 'GracefulShutdown'

export interface RedfishBmcConfig {
  /** Base BMC URL, e.g. `https://10.0.20.11` or `https://idrac-node2.mgmt.local`. */
  endpoint: string
  /** BMC username (Basic auth over TLS). */
  username: string
  /** Plaintext password (in-memory only) OR encrypted blob (`v1:...`) via `encryptedSecret`. */
  password?: string
  /** Encrypted BMC secret stored in `Node.bmcSecretEnc`. */
  encryptedSecret?: string
  /** Redfish ComputerSystem ID (default: `"System.Embedded.1"` or `"1"`). */
  systemId?: string
  /** Allow self-signed BMC certificates on an isolated management LAN (default: false). */
  insecureSkipVerify?: boolean
}

export interface RedfishResult {
  ok: boolean
  confirmed: boolean
  action: RedfishResetType | 'GetPowerState'
  systemId: string
  statusCode?: number
  powerState?: string
  error?: string
  durationMs: number
}

export interface RedfishHttpResponse {
  statusCode: number
  body: string
}

export type RedfishHttpTransport = (params: {
  url: URL
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  timeoutMs: number
  rejectUnauthorized: boolean
}) => Promise<RedfishHttpResponse>

export interface RedfishClientOptions {
  /** Per-request timeout in ms (default: 10000). */
  timeoutMs?: number
  /** Allow `http://` endpoints in non-production test/lab environments (default: false). */
  allowInsecureHttp?: boolean
  /** Injectable HTTP transport for unit tests. */
  transport?: RedfishHttpTransport
}

const DEFAULT_SYSTEM_ID = '1'
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 64 * 1024
const SAFE_SYSTEM_ID_RE = /^[A-Za-z0-9._-]+$/

// ---------------------------------------------------------------------------
// Encrypted BMC credential helpers (AES-256-GCM + HKDF-SHA256 domain separation)
// ---------------------------------------------------------------------------
const BMC_HKDF_SALT = Buffer.from('infinibay-bmc-secret-salt-v2', 'utf8')
const BMC_HKDF_INFO = Buffer.from('infinibay:ha:redfish-bmc-secret:v2', 'utf8')

function resolveBmcKeyMaterial (): string {
  const secret =
    process.env.INFINIBAY_BMC_SECRET_KEY ||
    process.env.BMC_SECRET_KEY ||
    process.env.IDENTITY_SECRET_KEY ||
    process.env.TOKENKEY
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'INFINIBAY_BMC_SECRET_KEY (or IDENTITY_SECRET_KEY / TOKENKEY) must be set in production to encrypt BMC credentials'
      )
    }
    return 'infinibay-bmc-development-key'
  }
  return secret
}

function bmcEncryptionKeyV2 (): Buffer {
  const ikm = Buffer.from(resolveBmcKeyMaterial(), 'utf8')
  return Buffer.from(crypto.hkdfSync('sha256', ikm, BMC_HKDF_SALT, BMC_HKDF_INFO, 32))
}

function bmcEncryptionKeyV1Legacy (): Buffer {
  return crypto.createHash('sha256').update(resolveBmcKeyMaterial()).digest()
}

export function encryptBmcSecret (plaintext: string): string {
  if (!plaintext || plaintext.length === 0) {
    throw new Error('BMC secret cannot be empty')
  }
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', bmcEncryptionKeyV2(), iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v2:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

export function decryptBmcSecret (encoded: string): string {
  const [version, ivBase64, tagBase64, encryptedBase64] = encoded.split(':')
  if ((version !== 'v2' && version !== 'v1') || !ivBase64 || !tagBase64 || !encryptedBase64) {
    throw new Error('Unsupported BMC secret format')
  }
  const key = version === 'v2' ? bmcEncryptionKeyV2() : bmcEncryptionKeyV1Legacy()
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivBase64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagBase64, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedBase64, 'base64')),
    decipher.final()
  ]).toString('utf8')
}

// ---------------------------------------------------------------------------
// SSRF-safe BMC URL validation
// ---------------------------------------------------------------------------
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data'
])

function isBlockedIpv4 (ip: string): boolean {
  const parts = ip.split('.').map(n => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  // 0.0.0.0/8 (unspecified / "this host")
  if (a === 0) return true
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true
  // 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  if (a >= 224) return true
  // RFC1918 private LAN ranges (10/8, 172.16/12, 192.168/16) are ALLOWED because
  // BMCs (iDRAC, iLO, Supermicro) live on private management networks.
  return false
}

function isBlockedIpv6 (ip: string): boolean {
  const lower = ip.toLowerCase().split('%')[0] // strip zone id if present
  if (lower === '::' || lower === '::1') return true
  // IPv4-mapped IPv6 in dotted-quad form (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length)
    if (net.isIPv4(mapped)) return isBlockedIpv4(mapped)
    // IPv4-mapped IPv6 in hex form (e.g. ::ffff:7f00:1 or ::ffff:a9fe:a9fe)
    const hexParts = mapped.split(':')
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
      const hi = Number.parseInt(hexParts[0], 16)
      const lo = Number.parseInt(hexParts[1], 16)
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
      return isBlockedIpv4(ipv4)
    }
  }
  // Full 8-group IPv4-mapped form (0:0:0:0:0:ffff:xxxx:xxxx)
  const fullMapped = /^0+:0+:0+:0+:0+:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (fullMapped) {
    const hi = Number.parseInt(fullMapped[1], 16)
    const lo = Number.parseInt(fullMapped[2], 16)
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    return isBlockedIpv4(ipv4)
  }
  // Link-local fe80::/10
  if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true
  // Multicast ff00::/8
  if (lower.startsWith('ff')) return true
  return false
}

export function isBlockedIp (ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, '')
  if (net.isIPv4(clean)) return isBlockedIpv4(clean)
  if (net.isIPv6(clean)) return isBlockedIpv6(clean)
  return true
}

/**
 * Connect-time DNS lookup wrapper that defeats DNS-rebinding and wildcard-DNS
 * SSRF (e.g. `169.254.169.254.nip.io`) by inspecting every resolved IP before
 * the TCP socket connects.
 */
export function createSafeRedfishLookup (
  resolver: typeof dns.lookup = dns.lookup
): net.LookupFunction {
  return (hostname, options, callback) => {
    const opts = typeof options === 'object' && options !== null ? { ...options, all: true } : { all: true }
    ;(resolver as any)(hostname, opts, (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[] | string) => {
      if (err) {
        ;(callback as any)(err)
        return
      }
      const list: dns.LookupAddress[] = Array.isArray(addresses)
        ? addresses
        : [{ address: String(addresses), family: net.isIP(String(addresses)) || 4 }]
      if (list.length === 0) {
        ;(callback as any)(new Error(`Redfish BMC DNS resolution returned no addresses for "${hostname}"`))
        return
      }
      for (const entry of list) {
        if (isBlockedIp(entry.address)) {
          ;(callback as any)(
            new Error(`Blocked resolved Redfish BMC address "${entry.address}" for host "${hostname}" (SSRF protection)`)
          )
          return
        }
      }
      if (typeof options === 'object' && options !== null && (options as dns.LookupAllOptions).all) {
        ;(callback as any)(null, list)
      } else {
        ;(callback as any)(null, list[0].address, list[0].family)
      }
    })
  }
}

export function validateRedfishEndpoint (rawUrl: string, opts: { allowInsecureHttp?: boolean } = {}): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error('Invalid Redfish BMC URL')
  }

  const allowedProtocols = opts.allowInsecureHttp ? ['https:', 'http:'] : ['https:']
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`Unsupported Redfish URL protocol "${parsed.protocol}" (only HTTPS is permitted)`)
  }

  if (parsed.username || parsed.password) {
    throw new Error('Redfish BMC URL must not contain embedded credentials')
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost')) {
    throw new Error(`Blocked Redfish BMC host "${host}" (SSRF protection)`)
  }

  if (net.isIPv4(host) && isBlockedIpv4(host)) {
    throw new Error(`Blocked Redfish BMC IPv4 address "${host}" (SSRF protection)`)
  }
  if (net.isIPv6(host) && isBlockedIpv6(host)) {
    throw new Error(`Blocked Redfish BMC IPv6 address "${host}" (SSRF protection)`)
  }

  return parsed
}

export function validateSystemId (systemId?: string): string {
  const id = (systemId ?? DEFAULT_SYSTEM_ID).trim()
  if (!id || id.length > 128 || !SAFE_SYSTEM_ID_RE.test(id)) {
    throw new Error(`Invalid Redfish systemId "${systemId}"`)
  }
  return id
}

// ---------------------------------------------------------------------------
// Default HTTP/HTTPS transport with strict timeout & response size cap
// ---------------------------------------------------------------------------
function defaultTransport (params: {
  url: URL
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  timeoutMs: number
  rejectUnauthorized: boolean
}): Promise<RedfishHttpResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = params.url.protocol === 'https:'
    const mod = isHttps ? https : http
    const req = mod.request(
      {
        protocol: params.url.protocol,
        hostname: params.url.hostname,
        port: params.url.port || (isHttps ? 443 : 80),
        path: `${params.url.pathname}${params.url.search}`,
        method: params.method,
        headers: params.headers,
        timeout: params.timeoutMs,
        lookup: createSafeRedfishLookup(),
        ...(isHttps ? { rejectUnauthorized: params.rejectUnauthorized } : {})
      },
      (res) => {
        const chunks: Buffer[] = []
        let totalBytes = 0
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (totalBytes <= MAX_RESPONSE_BYTES) {
            chunks.push(chunk)
          }
        })
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error(`Redfish request timed out after ${params.timeoutMs}ms`))
    })
    req.on('error', (err) => reject(err))

    if (params.body) {
      req.write(params.body)
    }
    req.end()
  })
}

/**
 * Redfish STONITH Client (Spec 01 §4.1C — optional hardware fencing layer).
 *
 * Issues out-of-band power control commands (`ForceOff` / `ForceRestart`) to
 * Dell iDRAC, HPE iLO, Supermicro, or any DMTF Redfish v1 BMC before the
 * Control Plane leader cold-restarts VMs on shared storage.
 */
export class RedfishFencingClient {
  private readonly timeoutMs: number
  private readonly allowInsecureHttp: boolean
  private readonly transport: RedfishHttpTransport

  constructor (options: RedfishClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.allowInsecureHttp = options.allowInsecureHttp ?? false
    this.transport = options.transport ?? defaultTransport
  }

  async powerOff (config: RedfishBmcConfig): Promise<RedfishResult> {
    return this.reset(config, 'ForceOff')
  }

  async forceRestart (config: RedfishBmcConfig): Promise<RedfishResult> {
    return this.reset(config, 'ForceRestart')
  }

  async reset (config: RedfishBmcConfig, resetType: RedfishResetType): Promise<RedfishResult> {
    const startedAt = Date.now()
    let systemId = DEFAULT_SYSTEM_ID
    try {
      const baseUrl = validateRedfishEndpoint(config.endpoint, { allowInsecureHttp: this.allowInsecureHttp })
      systemId = validateSystemId(config.systemId)
      const password = this.resolvePassword(config)
      const authHeader = `Basic ${Buffer.from(`${config.username}:${password}`).toString('base64')}`

      const targetUrl = new URL(
        `/redfish/v1/Systems/${encodeURIComponent(systemId)}/Actions/ComputerSystem.Reset`,
        baseUrl
      )
      const payload = JSON.stringify({ ResetType: resetType })

      const res = await this.transport({
        url: targetUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: authHeader,
          'content-length': String(Buffer.byteLength(payload))
        },
        body: payload,
        timeoutMs: this.timeoutMs,
        rejectUnauthorized: config.insecureSkipVerify !== true
      })

      const durationMs = Date.now() - startedAt
      const ok = res.statusCode >= 200 && res.statusCode < 300
      if (!ok) {
        logger.warn(`Redfish ${resetType} failed for ${baseUrl.host} (system=${systemId}): HTTP ${res.statusCode}`)
        return {
          ok: false,
          confirmed: false,
          action: resetType,
          systemId,
          statusCode: res.statusCode,
          error: `Redfish BMC returned HTTP ${res.statusCode}`,
          durationMs
        }
      }

      logger.info(`Redfish ${resetType} confirmed by ${baseUrl.host} (system=${systemId}, HTTP ${res.statusCode}, ${durationMs}ms)`)
      return {
        ok: true,
        confirmed: true,
        action: resetType,
        systemId,
        statusCode: res.statusCode,
        durationMs
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`Redfish ${resetType} error (system=${systemId}): ${message}`)
      return {
        ok: false,
        confirmed: false,
        action: resetType,
        systemId,
        error: message,
        durationMs
      }
    }
  }

  async getPowerState (config: RedfishBmcConfig): Promise<RedfishResult> {
    const startedAt = Date.now()
    let systemId = DEFAULT_SYSTEM_ID
    try {
      const baseUrl = validateRedfishEndpoint(config.endpoint, { allowInsecureHttp: this.allowInsecureHttp })
      systemId = validateSystemId(config.systemId)
      const password = this.resolvePassword(config)
      const authHeader = `Basic ${Buffer.from(`${config.username}:${password}`).toString('base64')}`

      const targetUrl = new URL(`/redfish/v1/Systems/${encodeURIComponent(systemId)}`, baseUrl)
      const res = await this.transport({
        url: targetUrl,
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: authHeader
        },
        timeoutMs: this.timeoutMs,
        rejectUnauthorized: config.insecureSkipVerify !== true
      })

      const durationMs = Date.now() - startedAt
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return {
          ok: false,
          confirmed: false,
          action: 'GetPowerState',
          systemId,
          statusCode: res.statusCode,
          error: `Redfish BMC returned HTTP ${res.statusCode}`,
          durationMs
        }
      }

      let powerState: string | undefined
      try {
        const parsed = JSON.parse(res.body) as { PowerState?: unknown }
        if (typeof parsed.PowerState === 'string') {
          powerState = parsed.PowerState
        }
      } catch {
        // Non-JSON response
      }

      return {
        ok: true,
        confirmed: powerState === 'Off',
        action: 'GetPowerState',
        systemId,
        statusCode: res.statusCode,
        powerState,
        durationMs
      }
    } catch (err) {
      return {
        ok: false,
        confirmed: false,
        action: 'GetPowerState',
        systemId,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt
      }
    }
  }

  private resolvePassword (config: RedfishBmcConfig): string {
    if (config.encryptedSecret) {
      return decryptBmcSecret(config.encryptedSecret)
    }
    if (config.password) {
      return config.password
    }
    throw new Error('Redfish BMC credentials missing password or encryptedSecret')
  }
}
