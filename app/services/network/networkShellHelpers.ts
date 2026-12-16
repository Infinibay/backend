/**
 * Pure shell sanitization, IP/CIDR/interface validation, and subnet math helpers
 * shared by DepartmentNetworkService and dnsmasqConfigBuilder.
 */

import { exec, execFile } from 'child_process'
import { createHash } from 'crypto'
import { promisify } from 'util'

export const execAsync = promisify(exec)
export const execFileAsync = promisify(execFile)

/** Bridge name prefix (max 15 chars total for Linux IFNAMSIZ) */
export const BRIDGE_PREFIX = 'infinibr-'

/** Reserved subnets that cannot be used for department networks */
export const RESERVED_SUBNETS: readonly string[] = [
  '127.0.0.0/8',      // Loopback
  '169.254.0.0/16',   // Link-local
  '224.0.0.0/4',      // Multicast
  '240.0.0.0/4',      // Reserved
  '0.0.0.0/8'         // Invalid
]

export interface SubnetConfig {
  subnet: string          // "10.10.100.0/24"
  networkAddress: string  // "10.10.100.0"
  gatewayIP: string       // "10.10.100.1"
  dhcpStart: string       // "10.10.100.10"
  dhcpEnd: string         // "10.10.100.254"
  netmask: string         // "24"
  bridgeName: string      // "infinibr-abc123"
  dnsServers?: string[]   // DNS servers for DHCP clients (defaults to Google/Cloudflare)
  ntpServers?: string[]   // NTP servers (IP addresses only) for DHCP option 42 (hostnames will be filtered out)
  mtu?: number            // MTU for network interfaces (default: 1500)
}

/**
 * Sanitize a string for safe interpolation into shell commands.
 * Throws if the string contains characters outside [a-zA-Z0-9._-].
 */
export function sanitizeShellArg (value: string, label = 'argument'): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new Error(`Unsafe shell ${label}: "${value}" contains disallowed characters`)
  }
  return value
}

/**
 * Validates if a string is a valid IPv4 address (four 0–255 decimal octets).
 */
export function isValidIPv4 (ip: string): boolean {
  const ipv4Regex = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
  const match = ip.match(ipv4Regex)
  if (!match) return false

  for (let i = 1; i <= 4; i++) {
    const octet = parseInt(match[i], 10)
    if (octet < 0 || octet > 255) return false
  }
  return true
}

/**
 * Validates a Linux network interface / bridge name (1–15 chars, [a-zA-Z0-9._-]).
 */
export function isValidInterfaceName (name: string): boolean {
  return name.length >= 1 && name.length <= 15 && /^[a-zA-Z0-9._-]+$/.test(name)
}

/**
 * Generates a candidate bridge name for a department.
 * "infinibr-" (9 chars) + 6 chars = 15 chars (Linux IFNAMSIZ limit).
 */
export function generateBridgeName (departmentId: string): string {
  return `${BRIDGE_PREFIX}${departmentId.substring(0, 6)}`
}

/**
 * Generates an alternate bridge name for a department by salting the hash — used to
 * resolve a collision when the primary candidate is already taken by another dept.
 */
export function saltedBridgeName (departmentId: string, salt: number): string {
  const hash = createHash('sha256').update(`${departmentId}:${salt}`).digest('hex').substring(0, 6)
  return `${BRIDGE_PREFIX}${hash}`
}

/**
 * Parses a CIDR subnet string into configuration.
 */
export function parseSubnet (subnet: string, departmentId: string): SubnetConfig {
  const match = subnet.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/)
  if (!match) {
    throw new Error(`Invalid subnet format: ${subnet}. Expected CIDR notation (e.g., 10.10.100.0/24)`)
  }

  const [, networkAddress, netmask] = match
  const netmaskNum = parseInt(netmask, 10)

  if (netmaskNum < 8 || netmaskNum > 30) {
    throw new Error(`Invalid netmask /${netmask}. Must be between /8 and /30`)
  }

  const octets = networkAddress.split('.').map(Number)
  if (octets.some(o => o < 0 || o > 255)) {
    throw new Error(`Invalid IP address in subnet: ${subnet}`)
  }

  // Gateway is .1 of the subnet
  const gatewayIP = `${octets[0]}.${octets[1]}.${octets[2]}.1`

  // DHCP range: .10 to .254
  const dhcpStart = `${octets[0]}.${octets[1]}.${octets[2]}.10`
  const dhcpEnd = `${octets[0]}.${octets[1]}.${octets[2]}.254`

  // Generate bridge name (max 15 chars for Linux)
  const bridgeName = generateBridgeName(departmentId)

  return {
    subnet,
    networkAddress,
    gatewayIP,
    dhcpStart,
    dhcpEnd,
    netmask,
    bridgeName
  }
}

/**
 * Calculates subnet mask and broadcast address from subnet configuration.
 * Used for generating DHCP options.
 */
export function calculateNetworkAddresses (config: Pick<SubnetConfig, 'networkAddress' | 'netmask'>): {
  subnetMask: string
  broadcastAddress: string
} {
  const netmaskNum = parseInt(config.netmask, 10)

  // Calculate subnet mask from CIDR notation
  // e.g., /24 -> 255.255.255.0, /16 -> 255.255.0.0
  const maskBits = netmaskNum === 0 ? 0 : ~((1 << (32 - netmaskNum)) - 1) >>> 0
  const subnetMask = [
    (maskBits >>> 24) & 255,
    (maskBits >>> 16) & 255,
    (maskBits >>> 8) & 255,
    maskBits & 255
  ].join('.')

  // Calculate broadcast address from network address and netmask
  const octets = config.networkAddress.split('.').map(Number)
  const networkNum = (octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]
  const hostBits = ~maskBits >>> 0
  const broadcastNum = (networkNum | hostBits) >>> 0
  const broadcastAddress = [
    (broadcastNum >>> 24) & 255,
    (broadcastNum >>> 16) & 255,
    (broadcastNum >>> 8) & 255,
    broadcastNum & 255
  ].join('.')

  return { subnetMask, broadcastAddress }
}

/**
 * Checks if two CIDR subnets overlap.
 */
export function subnetsOverlap (subnet1: string, subnet2: string): boolean {
  const parse = (cidr: string) => {
    const [ip, mask] = cidr.split('/')
    const octets = ip.split('.').map(Number)
    const ipNum = (octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]
    const maskBits = parseInt(mask, 10)
    const maskNum = maskBits === 0 ? 0 : ~((1 << (32 - maskBits)) - 1)
    return { start: ipNum & maskNum, end: (ipNum & maskNum) + ~maskNum }
  }

  const r1 = parse(subnet1)
  const r2 = parse(subnet2)

  return r1.start <= r2.end && r2.start <= r1.end
}
