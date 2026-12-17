/**
 * Pure dnsmasq configuration builder and DHCP lease file parser.
 */

import path from 'path'
import { SubnetConfig, calculateNetworkAddresses, isValidIPv4 } from './networkShellHelpers'

/** Default configuration and runtime directories for department dnsmasq instances */
export const DNSMASQ_CONFIG_DIR = '/etc/infinibay/dnsmasq.d'
export const DNSMASQ_RUN_DIR = '/opt/infinibay/run/dnsmasq'
export const DNSMASQ_LOG_DIR = '/var/log/infinibay'

export const DEFAULT_DNS_SERVERS: readonly string[] = ['8.8.8.8', '8.8.4.4', '1.1.1.1']

export interface DnsmasqPaths {
  configPath: string
  pidPath: string
  leasePath: string
  logPath: string
}

export interface DnsmasqBuildResult {
  configContent: string
  subnetMask: string
  broadcastAddress: string
  dnsServers: string[]
  droppedDnsServers: string[]
  ntpServers: string[]
  droppedNtpServers: string[]
  mtu: number
}

export interface DnsmasqLeaseEntry {
  expiresAt: number
  macAddress: string
  ipAddress: string
  hostname: string
  clientId: string
}

/**
 * Computes the standard config, PID, lease, and log file paths for a bridge's dnsmasq instance.
 */
export function getDnsmasqPaths (bridgeName: string): DnsmasqPaths {
  return {
    configPath: path.join(DNSMASQ_CONFIG_DIR, `${bridgeName}.conf`),
    pidPath: path.join(DNSMASQ_RUN_DIR, `${bridgeName}.pid`),
    leasePath: path.join(DNSMASQ_RUN_DIR, `${bridgeName}.leases`),
    logPath: path.join(DNSMASQ_LOG_DIR, `dnsmasq-${bridgeName}.log`)
  }
}

export interface DhcpReservationConfig {
  macAddress: string
  ipAddress: string
  hostname?: string | null
}

export interface DnsHostConfig {
  hostname: string
  ipAddress: string
}

export interface DnsmasqExtraOptions {
  privateDnsEnabled?: boolean
  privateDnsDomain?: string | null
  dhcpReservations?: DhcpReservationConfig[]
  dnsHosts?: DnsHostConfig[]
}

/**
 * Builds the dnsmasq configuration file content for a department bridge,
 * filtering invalid DNS/NTP entries to IPv4 addresses only (defense-in-depth).
 */
export function buildDnsmasqConfig (
  config: SubnetConfig,
  paths: Pick<DnsmasqPaths, 'leasePath' | 'logPath'>,
  extra?: DnsmasqExtraOptions
): DnsmasqBuildResult {
  const networkAddresses = calculateNetworkAddresses(config)

  // Defense-in-depth: dnsmasq's `dhcp-option=6` / `server=` directives require IP
  // addresses. Filter to valid IPv4 only and fall back to public defaults if none remain.
  const configuredDns = config.dnsServers ?? []
  const validDnsServers = configuredDns.filter(dns => isValidIPv4(dns))
  const droppedDnsServers = configuredDns.filter(dns => !isValidIPv4(dns))
  const dnsServers = validDnsServers.length > 0 ? validDnsServers : [...DEFAULT_DNS_SERVERS]

  // Filter NTP servers to only include valid IP addresses (DHCP option 42 requires IPs, not hostnames)
  const configuredNtp = config.ntpServers ?? []
  const ntpServers = configuredNtp.filter(ntp => isValidIPv4(ntp))
  const droppedNtpServers = configuredNtp.filter(ntp => !isValidIPv4(ntp))

  const mtu = config.mtu ?? 1500
  const privateDnsEnabled = extra?.privateDnsEnabled ?? true
  const rawDomain = (extra?.privateDnsDomain || 'infinibay.local').replace(/[^a-zA-Z0-9.-]/g, '').toLowerCase() || 'infinibay.local'

  const reservationLines = (extra?.dhcpReservations ?? [])
    .filter(r => /^[0-9a-fA-F:]{17}$/.test(r.macAddress) && isValidIPv4(r.ipAddress))
    .map(r => {
      const safeHost = r.hostname ? r.hostname.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase() : ''
      return safeHost
        ? `dhcp-host=${r.macAddress},${safeHost},${r.ipAddress}`
        : `dhcp-host=${r.macAddress},${r.ipAddress}`
    })

  const dnsHostLines = privateDnsEnabled
    ? (extra?.dnsHosts ?? [])
        .filter(h => h.hostname && isValidIPv4(h.ipAddress))
        .map(h => {
          const safeHost = h.hostname.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase()
          return safeHost ? `address=/${safeHost}.${rawDomain}/${h.ipAddress}` : ''
        })
        .filter(Boolean)
    : []

  // See: https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html
  const configContent = `# ============================================================================
# Infinibay dnsmasq Configuration - ${config.bridgeName}
# ============================================================================
# Auto-generated configuration file - DO NOT EDIT MANUALLY
# Optimized for VM environments with fast DHCP acquisition
# Documentation: https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html
# ============================================================================

# ----------------------------------------------------------------------------
# Interface Binding
# ----------------------------------------------------------------------------
# Bind only to the department bridge interface
interface=${config.bridgeName}
except-interface=lo
bind-interfaces

# ----------------------------------------------------------------------------
# DHCP Server Configuration
# ----------------------------------------------------------------------------
# Authoritative mode: respond immediately without waiting for other DHCP servers
# This significantly reduces IP acquisition time (from ~10s to ~2s)
dhcp-authoritative

# DHCP address pool and lease configuration
# Lease time: 4h (suitable for development/lab environments)
dhcp-range=${config.dhcpStart},${config.dhcpEnd},${networkAddresses.subnetMask},4h
dhcp-lease-max=253

# ----------------------------------------------------------------------------
# DHCP Options (RFC 2132)
# ----------------------------------------------------------------------------
# Using numeric option codes for maximum client compatibility

# Option 1: Subnet Mask
dhcp-option=1,${networkAddresses.subnetMask}

# Option 3: Default Gateway/Router
dhcp-option=3,${config.gatewayIP}

# Option 6: DNS Servers (configurable per department)
dhcp-option=6,${privateDnsEnabled ? `${config.gatewayIP},${dnsServers.join(',')}` : dnsServers.join(',')}

# Option 15: Domain Name
dhcp-option=15,${rawDomain}

# Option 26: Interface MTU (Maximum Transmission Unit)
dhcp-option=26,${mtu}

# Option 28: Broadcast Address
dhcp-option=28,${networkAddresses.broadcastAddress}

# Option 42: NTP Servers (configurable per department, requires IP addresses)
${ntpServers.length > 0 ? `dhcp-option=42,${ntpServers.join(',')}` : '# NTP servers not configured (requires IP addresses, not hostnames)'}

# ----------------------------------------------------------------------------
# Static DHCP Reservations (Pinned IPs)
# ----------------------------------------------------------------------------
${reservationLines.length > 0 ? reservationLines.join('\n') : '# No static DHCP reservations'}

# ----------------------------------------------------------------------------
# DHCP Optimization for Virtual Machines
# ----------------------------------------------------------------------------
# Always broadcast DHCP responses (required for VMs without IP yet)
dhcp-broadcast

# Enable rapid commit (2-message exchange instead of 4-message)
# Speeds up DHCP for RFC 4039 compliant clients
dhcp-rapid-commit

# Force DHCP responses even without ARP entry
# Helps with VMs that have slow network stack initialization
dhcp-no-override

# No artificial delay in DHCP responses
dhcp-reply-delay=0

# Ignore client-provided hostnames to avoid naming conflicts
dhcp-ignore-names

# ----------------------------------------------------------------------------
# DNS Configuration
# ----------------------------------------------------------------------------
# Don't read /etc/resolv.conf for upstream DNS servers
no-resolv

# Query upstream servers in strict order (with timeout fallback)
strict-order

# Private Department DNS
${privateDnsEnabled ? `domain=${rawDomain}\nlocal=/${rawDomain}/\nexpand-hosts` : '# Private DNS disabled'}
${dnsHostLines.length > 0 ? dnsHostLines.join('\n') : ''}

# Upstream DNS servers (configurable per department)
${dnsServers.map(dns => `server=${dns}`).join('\n')}

# DNS cache size (number of entries)
cache-size=1000

# ----------------------------------------------------------------------------
# File Paths
# ----------------------------------------------------------------------------
# DHCP lease database
dhcp-leasefile=${paths.leasePath}

# Logging configuration
log-facility=${paths.logPath}
log-dhcp
log-queries
`

  return {
    configContent,
    subnetMask: networkAddresses.subnetMask,
    broadcastAddress: networkAddresses.broadcastAddress,
    dnsServers,
    droppedDnsServers,
    ntpServers,
    droppedNtpServers,
    mtu
  }
}

/**
 * Parses the contents of a dnsmasq lease file (`<expiry> <mac> <ip> <hostname> <clientId>`).
 * Empty or malformed lines are skipped.
 */
export function parseDnsmasqLeases (content: string): DnsmasqLeaseEntry[] {
  const entries: DnsmasqLeaseEntry[] = []

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    const parts = line.split(/\s+/)
    if (parts.length < 4) continue

    const expiresAt = parseInt(parts[0], 10)
    if (isNaN(expiresAt)) continue

    entries.push({
      expiresAt,
      macAddress: parts[1],
      ipAddress: parts[2],
      hostname: parts[3],
      clientId: parts[4] ?? '*'
    })
  }

  return entries
}
