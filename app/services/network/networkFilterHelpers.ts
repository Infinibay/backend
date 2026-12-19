import { isValidIPv4 } from './networkShellHelpers'

export type NetworkFilterTargetType = 'DOMAIN' | 'IP'
export type NetworkFilterAction = 'BLOCK' | 'REDIRECT'

export interface NormalizedFilterTarget {
  target: string
  targetType: NetworkFilterTargetType
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HOSTS_PREFIX_RE = /^(?:0\.0\.0\.0|127\.0\.0\.1|::1?)\s+/
const IPV4_CIDR_RE = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/

/**
 * Returns true if `value` is a valid IPv4 address or IPv4 CIDR block (e.g. `185.220.101.0/24`).
 */
export function isValidIPv4OrCidr (value: string): boolean {
  if (isValidIPv4(value)) return true
  const m = value.match(IPV4_CIDR_RE)
  if (!m) return false
  const prefix = parseInt(m[2], 10)
  return isValidIPv4(m[1]) && prefix >= 0 && prefix <= 32
}

/**
 * Validate a domain name (must contain at least one dot, RFC 1123 labels, <= 253 chars).
 */
export function isValidFilterDomain (value: string): boolean {
  if (!value || value.length > 253 || !value.includes('.')) return false
  const labels = value.split('.')
  if (labels.length < 2) return false
  return labels.every(label => DOMAIN_LABEL_RE.test(label))
}

/**
 * Normalize a single user-supplied target or blocklist line into a canonical
 * `DOMAIN` or `IP` target. Supports:
 *   - bare domains (`facebook.com`, `*.ads.example.com`)
 *   - URLs (`https://www.facebook.com/watch?v=1`)
 *   - hosts-file lines (`0.0.0.0 doubleclick.net`, `127.0.0.1 ads.example.com`)
 *   - AdBlock / uBlock rules (`||doubleclick.net^`)
 *   - IPv4 addresses and CIDRs (`1.2.3.4`, `185.220.101.0/24`)
 * Returns `null` for comments, blank lines, or invalid entries.
 */
export function normalizeFilterTarget (raw: string): NormalizedFilterTarget | null {
  if (!raw) return null
  // Strip inline comments (# or !) and whitespace
  const noComment = raw.split('#')[0].split('!')[0].trim()
  if (!noComment) return null

  let candidate = noComment.replace(HOSTS_PREFIX_RE, '').trim()
  if (!candidate) return null

  // If hosts-file line had trailing tokens, take the first token
  candidate = candidate.split(/\s+/)[0]

  // Strip AdBlock syntax: `||example.com^$third-party` -> `example.com`
  if (candidate.startsWith('||')) {
    candidate = candidate.slice(2).split('^')[0].split('$')[0]
  } else {
    candidate = candidate.replace(/\^.*$/, '')
  }

  // Strip URL scheme (`http://`, `https://`, etc.)
  const hadScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)
  if (hadScheme) {
    candidate = candidate.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
  }

  // Strip credentials if present
  if (candidate.includes('@')) {
    candidate = candidate.split('@').pop() || ''
  }

  // Check IPv4 / CIDR BEFORE stripping `/` so CIDR mask is preserved
  const trimmedIpCandidate = candidate.split('?')[0].split('#')[0].trim()
  if (isValidIPv4OrCidr(trimmedIpCandidate)) {
    return { target: trimmedIpCandidate, targetType: 'IP' }
  }
  if (!hadScheme && IPV4_CIDR_RE.test(trimmedIpCandidate)) {
    return null
  }

  // Strip path, query, fragment, port, trailing dot, and leading wildcard `*.`
  candidate = candidate
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .split(':')[0]
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/^\.+|\.+$/g, '')

  if (!candidate) return null

  if (isValidIPv4(candidate)) {
    return { target: candidate, targetType: 'IP' }
  }

  // Skip hosts-file loopback boilerplate when importing community lists
  if (
    candidate === 'localhost' ||
    candidate === 'localhost.localdomain' ||
    candidate === 'broadcasthost' ||
    candidate === 'ip6-localhost' ||
    candidate === 'ip6-loopback'
  ) {
    return null
  }

  if (isValidFilterDomain(candidate)) {
    return { target: candidate, targetType: 'DOMAIN' }
  }

  return null
}

/**
 * Parse and deduplicate a multi-line / comma-separated list of filter targets.
 */
export function parseBulkFilterTargets (
  rawText: string,
  maxEntries = 2000
): { entries: NormalizedFilterTarget[], skipped: number } {
  const seen = new Set<string>()
  const entries: NormalizedFilterTarget[] = []
  let skipped = 0

  for (const line of rawText.split(/[\r\n,]+/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
    const parsed = normalizeFilterTarget(trimmed)
    if (!parsed) {
      skipped++
      continue
    }
    if (seen.has(parsed.target)) continue
    if (entries.length >= maxEntries) {
      skipped++
      continue
    }
    seen.add(parsed.target)
    entries.push(parsed)
  }

  return { entries, skipped }
}
