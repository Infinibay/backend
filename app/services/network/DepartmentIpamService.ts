import type { PrismaClient } from '@prisma/client'
import type {
  HyperionNetworkIpConfig,
  HyperionNetworkFirewallSpec,
  HyperionNetworkRateLimitsSpec
} from '@infinibay/core'

export interface ParsedSubnet {
  networkInt: number
  broadcastInt: number
  prefixLen: number
  gatewayIp: string
  firstHostInt: number
  lastHostInt: number
}

export interface DepartmentIpAllocation {
  assignedIp: string
  prefixLen: number
  gatewayIp: string
  dnsIp: string
}

export interface HyperionNetworkSecurityBundle {
  networkIpConfig: HyperionNetworkIpConfig
  networkFirewall: HyperionNetworkFirewallSpec
  networkRateLimits: HyperionNetworkRateLimitsSpec
}

export function ipv4ToInt (ip: string): number | null {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const n = Number.parseInt(p, 10)
    if (n < 0 || n > 255) return null
    acc = ((acc << 8) | n) >>> 0
  }
  return acc >>> 0
}

export function intToIpv4 (n: number): string {
  const u = n >>> 0
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`
}

export function parseDepartmentSubnet (cidr: string, explicitGateway?: string | null): ParsedSubnet | null {
  const [netStr, prefixStr] = cidr.trim().split('/')
  if (!netStr || !prefixStr) return null
  const prefixLen = Number.parseInt(prefixStr, 10)
  if (Number.isNaN(prefixLen) || prefixLen < 8 || prefixLen > 30) return null
  const baseInt = ipv4ToInt(netStr)
  if (baseInt === null) return null

  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0
  const networkInt = (baseInt & mask) >>> 0
  const hostMask = (~mask) >>> 0
  const broadcastInt = (networkInt | hostMask) >>> 0
  const defaultGwInt = (networkInt + 1) >>> 0
  const explicitGwInt = explicitGateway ? ipv4ToInt(explicitGateway) : null
  const gatewayInt = (explicitGwInt !== null && explicitGwInt > networkInt && explicitGwInt < broadcastInt)
    ? explicitGwInt
    : defaultGwInt

  return {
    networkInt,
    broadcastInt,
    prefixLen,
    gatewayIp: intToIpv4(gatewayInt),
    firstHostInt: (networkInt + 2) >>> 0,
    lastHostInt: (broadcastInt - 1) >>> 0
  }
}

/**
 * Department IPAM allocator: deterministically assigns and persists a unique
 * `machine.localIP` inside the department's `ipSubnet` (idempotent if the
 * machine already has a valid IP in that subnet).
 */
export async function allocateIpForMachine (
  prisma: PrismaClient,
  departmentId: string,
  machineId: string
): Promise<DepartmentIpAllocation | null> {
  const dept = await prisma.department.findUnique({
    where: { id: departmentId },
    select: { id: true, ipSubnet: true, gatewayIP: true }
  })
  if (!dept?.ipSubnet) return null

  const parsed = parseDepartmentSubnet(dept.ipSubnet, dept.gatewayIP)
  if (!parsed) return null

  const machine = await prisma.machine.findUnique({
    where: { id: machineId },
    select: { id: true, localIP: true }
  })
  if (!machine) return null

  const gwInt = ipv4ToInt(parsed.gatewayIp)

  // Reuse existing localIP if already valid inside this department's subnet
  if (machine.localIP) {
    const existingInt = ipv4ToInt(machine.localIP)
    if (
      existingInt !== null &&
      existingInt >= parsed.firstHostInt &&
      existingInt <= parsed.lastHostInt &&
      existingInt !== gwInt
    ) {
      return {
        assignedIp: machine.localIP,
        prefixLen: parsed.prefixLen,
        gatewayIp: parsed.gatewayIp,
        dnsIp: parsed.gatewayIp
      }
    }
  }

  // Collect all currently allocated IPs in this department
  const siblings = await prisma.machine.findMany({
    where: { departmentId, localIP: { not: null }, id: { not: machineId } },
    select: { localIP: true }
  })
  const used = new Set<number>()
  if (gwInt !== null) used.add(gwInt)
  for (const s of siblings) {
    if (!s.localIP) continue
    const ipInt = ipv4ToInt(s.localIP)
    if (ipInt !== null) used.add(ipInt)
  }

  // Pick first free host IP (start at .10 when subnet is /24 or larger to leave .2-.9 for infra)
  const startInt = parsed.lastHostInt - parsed.firstHostInt >= 20
    ? ((parsed.networkInt + 10) >>> 0)
    : parsed.firstHostInt

  let chosenInt: number | null = null
  for (let cand = startInt; cand <= parsed.lastHostInt; cand = (cand + 1) >>> 0) {
    if (!used.has(cand)) {
      chosenInt = cand
      break
    }
  }
  if (chosenInt === null) {
    for (let cand = parsed.firstHostInt; cand < startInt; cand = (cand + 1) >>> 0) {
      if (!used.has(cand)) {
        chosenInt = cand
        break
      }
    }
  }
  if (chosenInt === null) {
    throw new Error(`Department ${departmentId} subnet ${dept.ipSubnet} has no free IP addresses`)
  }

  const assignedIp = intToIpv4(chosenInt)
  await prisma.machine.update({
    where: { id: machineId },
    data: { localIP: assignedIp }
  })

  return {
    assignedIp,
    prefixLen: parsed.prefixLen,
    gatewayIp: parsed.gatewayIp,
    dnsIp: parsed.gatewayIp
  }
}

/**
 * Builds the default Hyperion inline security + embedded DHCP + anti-DoS config
 * for a VM. Embedded DHCP and strict L2/L3 anti-spoofing are ON by default whenever
 * a deterministic IPAM allocation is available (`HYPERION_EMBEDDED_DHCP=0` opts out).
 */
export function buildHyperionNetworkSecurityConfig (
  allocation: DepartmentIpAllocation | null
): HyperionNetworkSecurityBundle | null {
  if (process.env.HYPERION_INLINE_FIREWALL === '0') return null

  const embeddedDhcp = process.env.HYPERION_EMBEDDED_DHCP !== '0' && Boolean(allocation?.assignedIp && allocation?.gatewayIp)
  return {
    networkIpConfig: {
      assignedIp: allocation?.assignedIp ?? '',
      prefixLen: allocation?.prefixLen ?? 24,
      ...(allocation?.gatewayIp ? { gatewayIp: allocation.gatewayIp, dnsIp: allocation.dnsIp } : {}),
      embeddedDhcp,
      antiSpoofing: true
    },
    networkFirewall: {
      enabled: true,
      defaultPolicy: 'allow',
      blockQuic443: process.env.HYPERION_BLOCK_QUIC_443 === '1'
    },
    networkRateLimits: {
      maxSynPps: Number.parseInt(process.env.HYPERION_NET_MAX_SYN_PPS || '1000', 10) || 1000,
      maxBumPps: Number.parseInt(process.env.HYPERION_NET_MAX_BUM_PPS || '500', 10) || 500
    }
  }
}
