import { PrismaClient } from '@prisma/client'
import dgram from 'dgram'
import { promises as fs } from 'fs'
import os from 'os'
import logger from '@main/logger'
import { UserInputError } from '@utils/errors'
import { resolveConnectHost } from '@utils/resolveConnectHost'
import { DepartmentNetworkService } from './DepartmentNetworkService'
import { execFileAsync, isValidIPv4 } from './networkShellHelpers'
import { getDnsmasqPaths, parseDnsmasqLeases } from './dnsmasqConfigBuilder'
import {
  isValidIPv4OrCidr,
  normalizeFilterTarget,
  parseBulkFilterTargets,
  type NetworkFilterAction
} from './networkFilterHelpers'

const debug = logger.child({ module: 'dept-advanced-network' })

const NFT_POLICY_TABLE = 'infinibay_dept_pol'
const NFT_PORTFWD_TABLE = 'infinibay_portfwd'
const NFT_FILTER_TABLE = 'infinibay_dept_filter'
const NFT_FILTER_NAT_TABLE = 'infinibay_dept_filter_nat'

function slugifyDepartment (name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'dept'
}

function ipv4ToInt (ip: string): number {
  const parts = ip.split('.').map(Number)
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0
}

function isIpInSubnet (ip: string, cidr: string): boolean {
  const [net, prefixStr] = cidr.split('/')
  if (!net || !isValidIPv4(net) || !isValidIPv4(ip)) return false
  const prefix = Number(prefixStr)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0
  return ((ipv4ToInt(ip) & mask) >>> 0) === ((ipv4ToInt(net) & mask) >>> 0)
}

function isUdpPortAvailable (port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    sock.once('error', () => {
      try { sock.close() } catch { /* ignore */ }
      resolve(false)
    })
    sock.once('listening', () => {
      sock.close(() => resolve(true))
    })
    try {
      sock.bind(port, '0.0.0.0')
    } catch {
      try { sock.close() } catch { /* ignore */ }
      resolve(false)
    }
  })
}

function wgInterfaceName (departmentId: string): string {
  const short = departmentId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
  return `wg-${short}`
}

function isValidMac (mac: string): boolean {
  return /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(mac.trim())
}

async function execNftStdin (script: string): Promise<string> {
  const { spawn } = await import('child_process')
  return await new Promise((resolve, reject) => {
    const child = spawn('nft', ['-f', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out.trim())
      else reject(new Error(err.trim() || `nft -f - exited with code ${code}`))
    })
    child.stdin.write(script)
    child.stdin.end()
  })
}

async function execWgStdin (args: string[], stdinText: string): Promise<string> {
  const { spawn } = await import('child_process')
  return await new Promise((resolve, reject) => {
    const child = spawn('wg', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out.trim())
      else reject(new Error(err.trim() || `wg ${args.join(' ')} exited with code ${code}`))
    })
    child.stdin.write(stdinText)
    child.stdin.end()
  })
}

async function generateWgKeypair (): Promise<{ privateKey: string, publicKey: string }> {
  const { stdout } = await execFileAsync('wg', ['genkey'])
  const privateKey = stdout.trim()
  const publicKey = await execWgStdin(['pubkey'], `${privateKey}\n`)
  return { privateKey, publicKey }
}

export function formatEndpoint (host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`
}

/**
 * Resolve the client-facing WireGuard endpoint host for a department VPN.
 * Precedence (skipping blank/wildcard/loopback values):
 *   1. INFINIBAY_WG_ENDPOINT_HOST (explicit WireGuard/public IP or FQDN override)
 *   2. GRAPHIC_HOST               (shared public host override)
 *   3. HOST_IP                    (explicit host IP override)
 *   4. APP_HOST                   (host LAN IP configured in .env / docker-compose)
 *   5. requestHost                (Host / X-Forwarded-Host header used to reach the API)
 *   6. 'localhost'                (last resort when nothing routable is known)
 */
export function resolveVpnEndpointHost (
  requestHost?: string | null,
  env: NodeJS.ProcessEnv = process.env
): string {
  const explicitOverride = resolveConnectHost({
    configuredHost: env.INFINIBAY_WG_ENDPOINT_HOST,
    envHost: env.GRAPHIC_HOST
  })
  return resolveConnectHost({
    configuredHost: explicitOverride,
    nodeAddress: env.HOST_IP,
    envHost: env.APP_HOST,
    requestHost
  })
}

export class DepartmentAdvancedNetworkService {
  private prisma: PrismaClient
  private requestHost: string | null

  constructor (prisma: PrismaClient, requestHost?: string | null) {
    this.prisma = prisma
    this.requestHost = requestHost ?? null
  }

  /**
   * Returns complete actionable networking state for a department:
   * - Policies (Private DNS, VM-to-VM Isolation, Air-gapped)
   * - WireGuard VPN status + peers (with live handshake info if up)
   * - Active DHCP leases merged with pinned static reservations & VM metadata
   * - Port forwarding rules
   */
  async getNetworkConfig (departmentId: string) {
    const dept = await this.prisma.department.findUnique({
      where: { id: departmentId },
      include: {
        vpnPeers: { orderBy: { createdAt: 'desc' } },
        dhcpReservations: { orderBy: { createdAt: 'desc' } },
        portForwards: { orderBy: { createdAt: 'desc' } },
        networkFilters: { orderBy: [{ createdAt: 'desc' }, { target: 'asc' }] },
        machines: {
          select: {
            id: true,
            name: true,
            dnsHostname: true,
            status: true,
            localIP: true,
            configuration: { select: { tapDeviceName: true } }
          }
        }
      }
    })

    if (!dept) throw new UserInputError('Department not found')

    const privateDnsDomain = dept.privateDnsDomain || `${slugifyDepartment(dept.name)}.local`

    // Parse live dnsmasq leases if bridge is configured
    const rawLeases = dept.bridgeName ? await this.readLiveLeases(dept.bridgeName) : []
    const reservationsByMac = new Map(dept.dhcpReservations.map(r => [r.macAddress.toLowerCase(), r]))
    const reservationsByIp = new Map(dept.dhcpReservations.map(r => [r.ipAddress, r]))
    const machinesByIp = new Map(dept.machines.filter(m => m.localIP).map(m => [m.localIP!, m]))
    const machinesById = new Map(dept.machines.map(m => [m.id, m]))

    const seenMacs = new Set<string>()
    const leases: Array<{
      id: string
      macAddress: string
      ipAddress: string
      hostname?: string
      dnsHostname?: string
      machineId?: string
      machineName?: string
      machineStatus?: string
      isPinned: boolean
      reservationId?: string
      expiresAt?: Date
    }> = []

    for (const lease of rawLeases) {
      const macLower = lease.macAddress.toLowerCase()
      const macTail = macLower.replace(/:/g, '').slice(4) // matches vnet-<8 hex chars> derived from MAC
      seenMacs.add(macLower)
      const res = reservationsByMac.get(macLower) || reservationsByIp.get(lease.ipAddress)
      const vm =
        (res?.machineId ? machinesById.get(res.machineId) : undefined) ||
        machinesByIp.get(lease.ipAddress) ||
        dept.machines.find((m) => {
          const tap = (m.configuration?.tapDeviceName || '').toLowerCase()
          return (macTail.length === 8 && tap.includes(macTail)) ||
            (lease.hostname && lease.hostname !== '*' && lease.hostname.toLowerCase() === m.name.toLowerCase())
        })
      // Best-effort backfill of machine.localIP when discovered from live DHCP/ARP
      if (vm && !vm.localIP && isValidIPv4(lease.ipAddress)) {
        this.prisma.machine.update({ where: { id: vm.id }, data: { localIP: lease.ipAddress } }).catch(() => {})
      }
      leases.push({
        id: res?.id || `${lease.macAddress}-${lease.ipAddress}`,
        macAddress: lease.macAddress,
        ipAddress: lease.ipAddress,
        hostname: res?.hostname || (lease.hostname !== '*' ? lease.hostname : vm?.name),
        dnsHostname: vm?.dnsHostname || undefined,
        machineId: vm?.id || res?.machineId || undefined,
        machineName: vm?.name,
        machineStatus: vm?.status,
        isPinned: Boolean(res),
        reservationId: res?.id,
        expiresAt: lease.expiresAt > 0 ? new Date(lease.expiresAt * 1000) : undefined
      })
    }

    // Also include pinned reservations whose lease is currently offline/expired
    for (const res of dept.dhcpReservations) {
      if (seenMacs.has(res.macAddress.toLowerCase())) continue
      const vm = (res.machineId ? machinesById.get(res.machineId) : undefined) || machinesByIp.get(res.ipAddress)
      leases.push({
        id: res.id,
        macAddress: res.macAddress,
        ipAddress: res.ipAddress,
        hostname: res.hostname || vm?.name,
        dnsHostname: vm?.dnsHostname || undefined,
        machineId: vm?.id || res.machineId || undefined,
        machineName: vm?.name,
        machineStatus: vm?.status,
        isPinned: true,
        reservationId: res.id
      })
    }

    // Also surface running VMs that have a localIP reported by the guest agent even if dnsmasq lease wasn't seen yet
    const seenIps = new Set(leases.map(l => l.ipAddress))
    for (const vm of dept.machines) {
      if (vm.localIP && !seenIps.has(vm.localIP)) {
        leases.push({
          id: `vm-${vm.id}`,
          macAddress: '',
          ipAddress: vm.localIP,
          hostname: vm.name,
          dnsHostname: vm.dnsHostname || undefined,
          machineId: vm.id,
          machineName: vm.name,
          machineStatus: vm.status,
          isPinned: false
        })
      }
    }

    // Live WireGuard handshake lookup (best-effort)
    const handshakes = dept.vpnEnabled ? await this.readWgHandshakes(wgInterfaceName(dept.id)) : new Map<string, Date>()
    const endpointHost = resolveVpnEndpointHost(this.requestHost)

    return {
      departmentId: dept.id,
      ipSubnet: dept.ipSubnet || undefined,
      gatewayIP: dept.gatewayIP || undefined,
      bridgeName: dept.bridgeName || undefined,
      privateDnsEnabled: dept.privateDnsEnabled,
      privateDnsDomain,
      vmIsolationEnabled: dept.vmIsolationEnabled,
      airGappedEnabled: dept.airGappedEnabled,
      vpnEnabled: dept.vpnEnabled,
      vpnInterface: wgInterfaceName(dept.id),
      vpnPort: dept.vpnPort || undefined,
      vpnPublicKey: dept.vpnPublicKey || undefined,
      vpnSubnet: dept.vpnSubnet || undefined,
      vpnEndpoint: dept.vpnPort ? formatEndpoint(endpointHost, dept.vpnPort) : undefined,
      vpnPeers: dept.vpnPeers.map(p => ({
        id: p.id,
        name: p.name,
        publicKey: p.publicKey,
        allowedIp: p.allowedIp,
        lastHandshakeAt: handshakes.get(p.publicKey) || p.lastHandshakeAt || undefined,
        createdAt: p.createdAt
      })),
      dhcpLeases: leases,
      portForwards: dept.portForwards.map(pf => {
        const vm = pf.machineId ? machinesById.get(pf.machineId) : machinesByIp.get(pf.targetIp)
        return {
          id: pf.id,
          machineId: pf.machineId || vm?.id || undefined,
          machineName: vm?.name || undefined,
          targetIp: pf.targetIp,
          targetPort: pf.targetPort,
          hostPort: pf.hostPort,
          protocol: pf.protocol,
          label: pf.label || undefined,
          enabled: pf.enabled,
          createdAt: pf.createdAt
        }
      }),
      networkFilters: dept.networkFilters.map(f => ({
        id: f.id,
        departmentId: f.departmentId,
        target: f.target,
        targetType: f.targetType,
        action: f.action,
        redirectTo: f.redirectTo || undefined,
        category: f.category || undefined,
        note: f.note || undefined,
        enabled: f.enabled,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt
      }))
    }
  }

  async updateNetworkPolicies (
    departmentId: string,
    input: {
      privateDnsEnabled?: boolean
      privateDnsDomain?: string
      vmIsolationEnabled?: boolean
      airGappedEnabled?: boolean
    }
  ) {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')

    const sanitizedDomain = input.privateDnsDomain
      ? input.privateDnsDomain.trim().toLowerCase().replace(/[^a-z0-9.-]/g, '')
      : undefined

    const updated = await this.prisma.department.update({
      where: { id: departmentId },
      data: {
        ...(input.privateDnsEnabled !== undefined && { privateDnsEnabled: input.privateDnsEnabled }),
        ...(sanitizedDomain && { privateDnsDomain: sanitizedDomain }),
        ...(input.vmIsolationEnabled !== undefined && { vmIsolationEnabled: input.vmIsolationEnabled }),
        ...(input.airGappedEnabled !== undefined && { airGappedEnabled: input.airGappedEnabled })
      }
    })

    // Apply real nftables policy rules for bridge isolation & air-gapped mode
    if (updated.bridgeName) {
      await this.applyNftPolicies(updated.bridgeName, updated.vmIsolationEnabled, updated.airGappedEnabled)
    }

    // Restart dnsmasq if Private DNS changed and dnsmasq is running
    if ((input.privateDnsEnabled !== undefined || sanitizedDomain) && updated.bridgeName && updated.ipSubnet) {
      try {
        const netSvc = new DepartmentNetworkService(this.prisma)
        await netSvc.restartDnsmasq(departmentId)
      } catch (err) {
        debug.warn(`Could not restart dnsmasq after Private DNS toggle for ${departmentId}:`, err)
      }
    }

    return await this.getNetworkConfig(departmentId)
  }

  async toggleVpn (departmentId: string, enabled: boolean) {
    const dept = await this.prisma.department.findUnique({
      where: { id: departmentId },
      include: { vpnPeers: true }
    })
    if (!dept) throw new UserInputError('Department not found')

    let vpnPrivateKey = dept.vpnPrivateKey
    let vpnPublicKey = dept.vpnPublicKey
    let vpnPort = dept.vpnPort
    let vpnSubnet = dept.vpnSubnet

    const iface = wgInterfaceName(departmentId)
    if (enabled) {
      if (!vpnPrivateKey || !vpnPublicKey) {
        const keys = await generateWgKeypair()
        vpnPrivateKey = keys.privateKey
        vpnPublicKey = keys.publicKey
      }
      if (!vpnPort) {
        vpnPort = await this.allocateNextVpnPort()
      } else {
        // Verify saved port is not occupied by an unrelated host service (e.g. host wg0 on 51820).
        // If our own interface isn't already UP on this port and the UDP port is busy, pick a free one.
        let ownedBySelf = false
        try {
          const { stdout } = await execFileAsync('wg', ['show', iface, 'listen-port'])
          const linkOut = await execFileAsync('ip', ['link', 'show', 'dev', iface])
          ownedBySelf = stdout.trim() === String(vpnPort) && linkOut.stdout.includes('UP')
        } catch {
          ownedBySelf = false
        }
        if (!ownedBySelf && !(await isUdpPortAvailable(vpnPort))) {
          const replacement = await this.allocateNextVpnPort(vpnPort)
          debug.warn(`WireGuard UDP port ${vpnPort} is already in use on the host; reallocating ${iface} to UDP:${replacement}`)
          vpnPort = replacement
        }
      }
      if (!vpnSubnet) {
        vpnSubnet = await this.allocateNextVpnSubnet()
      }
    }

    const updated = await this.prisma.department.update({
      where: { id: departmentId },
      data: {
        vpnEnabled: enabled,
        vpnPrivateKey,
        vpnPublicKey,
        vpnPort,
        vpnSubnet
      },
      include: { vpnPeers: true }
    })

    if (enabled && updated.vpnPrivateKey && updated.vpnPort && updated.vpnSubnet) {
      try {
        await this.bringUpWireGuard(iface, updated.vpnPrivateKey, updated.vpnPort, updated.vpnSubnet, updated.vpnPeers, updated.bridgeName)
      } catch (err) {
        await this.prisma.department.update({ where: { id: departmentId }, data: { vpnEnabled: false } }).catch(() => {})
        await this.tearDownWireGuard(iface).catch(() => {})
        throw err
      }
    } else {
      await this.tearDownWireGuard(iface)
    }

    return await this.getNetworkConfig(departmentId)
  }

  async addVpnPeer (departmentId: string, name: string) {
    const trimmed = name.trim()
    if (!trimmed) throw new UserInputError('Device name is required')

    const dept = await this.prisma.department.findUnique({
      where: { id: departmentId },
      include: { vpnPeers: true }
    })
    if (!dept) throw new UserInputError('Department not found')

    // Auto-enable VPN if not enabled yet so 1-click "Add Device" always works
    let activeDept = dept
    if (!dept.vpnEnabled || !dept.vpnPublicKey || !dept.vpnPort || !dept.vpnSubnet) {
      await this.toggleVpn(departmentId, true)
      const refreshed = await this.prisma.department.findUnique({
        where: { id: departmentId },
        include: { vpnPeers: true }
      })
      if (!refreshed) throw new UserInputError('Department not found')
      activeDept = refreshed
    }

    const clientKeys = await generateWgKeypair()
    const allowedIp = this.allocateNextPeerIp(activeDept.vpnSubnet!, activeDept.vpnPeers.map(p => p.allowedIp))

    const peer = await this.prisma.departmentVpnPeer.create({
      data: {
        departmentId,
        name: trimmed,
        publicKey: clientKeys.publicKey,
        allowedIp
      }
    })

    // Add peer live to WireGuard interface
    const iface = wgInterfaceName(departmentId)
    try {
      await execFileAsync('wg', ['set', iface, 'peer', clientKeys.publicKey, 'allowed-ips', `${allowedIp}/32`])
    } catch (err) {
      debug.warn(`Could not live-add peer to ${iface} (will apply on interface bring-up):`, err)
    }

    const endpointHost = resolveVpnEndpointHost(this.requestHost)
    const allowedCidrs = [activeDept.vpnSubnet, activeDept.ipSubnet].filter(Boolean).join(', ')
    const dnsLine = activeDept.gatewayIP ? `DNS = ${activeDept.gatewayIP}\n` : ''
    const clientConfig = [
      '[Interface]',
      `PrivateKey = ${clientKeys.privateKey}`,
      `Address = ${allowedIp}/32`,
      dnsLine.trimEnd(),
      '',
      '[Peer]',
      `PublicKey = ${activeDept.vpnPublicKey}`,
      `Endpoint = ${formatEndpoint(endpointHost, activeDept.vpnPort!)}`,
      `AllowedIPs = ${allowedCidrs || '10.10.0.0/16'}`,
      'PersistentKeepalive = 25'
    ].filter(line => line !== undefined).join('\n').replace(/\n\n\n+/g, '\n\n')

    return {
      peer: {
        id: peer.id,
        name: peer.name,
        publicKey: peer.publicKey,
        allowedIp: peer.allowedIp,
        createdAt: peer.createdAt
      },
      clientConfig
    }
  }

  async removeVpnPeer (peerId: string) {
    const peer = await this.prisma.departmentVpnPeer.findUnique({ where: { id: peerId } })
    if (!peer) throw new UserInputError('VPN device not found')

    await this.prisma.departmentVpnPeer.delete({ where: { id: peerId } })

    const iface = wgInterfaceName(peer.departmentId)
    try {
      await execFileAsync('wg', ['set', iface, 'peer', peer.publicKey, 'remove'])
    } catch {
      // Interface may be down — safe to ignore
    }

    return true
  }

  async pinDhcpLease (
    departmentId: string,
    macAddress: string,
    ipAddress: string,
    hostname?: string,
    machineId?: string
  ) {
    const mac = macAddress.trim().toLowerCase()
    const ip = ipAddress.trim()
    if (!isValidMac(mac)) throw new UserInputError(`Invalid MAC address: ${macAddress}`)
    if (!isValidIPv4(ip)) throw new UserInputError(`Invalid IPv4 address: ${ipAddress}`)

    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')
    if (dept.ipSubnet && !isIpInSubnet(ip, dept.ipSubnet)) {
      throw new UserInputError(`IP address ${ip} is outside department subnet ${dept.ipSubnet}`)
    }
    if (dept.gatewayIP && ip === dept.gatewayIP) {
      throw new UserInputError(`IP address ${ip} is reserved for the department gateway`)
    }

    await this.prisma.departmentDhcpReservation.upsert({
      where: { departmentId_macAddress: { departmentId, macAddress: mac } },
      update: { ipAddress: ip, hostname: hostname?.trim() || null, machineId: machineId || null },
      create: {
        departmentId,
        macAddress: mac,
        ipAddress: ip,
        hostname: hostname?.trim() || null,
        machineId: machineId || null
      }
    })

    // Keep machine.localIP in sync so Hyperion's embedded DHCP & IPAM also serve the pinned IP
    if (machineId) {
      await this.prisma.machine.updateMany({
        where: { id: machineId, departmentId },
        data: { localIP: ip }
      }).catch(() => {})
    }

    if (dept.bridgeName && dept.ipSubnet) {
      try {
        const netSvc = new DepartmentNetworkService(this.prisma)
        await netSvc.restartDnsmasq(departmentId)
      } catch (err) {
        debug.warn(`Could not restart dnsmasq after pinning IP ${ip}:`, err)
      }
    }

    return await this.getNetworkConfig(departmentId)
  }

  async unpinDhcpLease (reservationId: string) {
    const res = await this.prisma.departmentDhcpReservation.findUnique({ where: { id: reservationId } })
    if (!res) throw new UserInputError('DHCP reservation not found')

    await this.prisma.departmentDhcpReservation.delete({ where: { id: reservationId } })

    const dept = await this.prisma.department.findUnique({ where: { id: res.departmentId } })
    if (dept?.bridgeName && dept.ipSubnet) {
      try {
        const netSvc = new DepartmentNetworkService(this.prisma)
        await netSvc.restartDnsmasq(res.departmentId)
      } catch (err) {
        debug.warn('Could not restart dnsmasq after unpinning IP:', err)
      }
    }

    return await this.getNetworkConfig(res.departmentId)
  }

  async addPortForward (
    departmentId: string,
    input: {
      targetIp: string
      targetPort: number
      hostPort: number
      protocol?: string
      label?: string
      machineId?: string
    }
  ) {
    const targetIp = input.targetIp.trim()
    if (!isValidIPv4(targetIp)) throw new UserInputError('Invalid target IP address')
    if (input.targetPort < 1 || input.targetPort > 65535) throw new UserInputError('Target port must be 1-65535')
    if (input.hostPort < 1024 || input.hostPort > 65535) throw new UserInputError('Host port must be 1024-65535')
    const protocol = (input.protocol || 'tcp').toLowerCase()
    if (!['tcp', 'udp'].includes(protocol)) throw new UserInputError('Protocol must be tcp or udp')

    const dept = await this.prisma.department.findUnique({ where: { id: departmentId }, select: { ipSubnet: true } })
    if (!dept) throw new UserInputError('Department not found')
    if (dept.ipSubnet && !isIpInSubnet(targetIp, dept.ipSubnet)) {
      throw new UserInputError(`Target IP ${targetIp} must belong to department subnet ${dept.ipSubnet}`)
    }

    const existing = await this.prisma.departmentPortForward.findUnique({ where: { hostPort: input.hostPort } })
    if (existing) throw new UserInputError(`Host port ${input.hostPort} is already exposed`)

    let resolvedMachineId = input.machineId || null
    if (!resolvedMachineId) {
      const matched = await this.prisma.machine.findFirst({
        where: { departmentId, localIP: targetIp },
        select: { id: true }
      })
      resolvedMachineId = matched?.id || null
    }

    await this.prisma.departmentPortForward.create({
      data: {
        departmentId,
        machineId: resolvedMachineId,
        targetIp,
        targetPort: input.targetPort,
        hostPort: input.hostPort,
        protocol,
        label: input.label?.trim() || null,
        enabled: true
      }
    })

    await this.syncPortForwardsNft()
    return await this.getNetworkConfig(departmentId)
  }

  async removePortForward (id: string) {
    const pf = await this.prisma.departmentPortForward.findUnique({ where: { id } })
    if (!pf) throw new UserInputError('Port forward rule not found')

    await this.prisma.departmentPortForward.delete({ where: { id } })
    await this.syncPortForwardsNft()
    return await this.getNetworkConfig(pf.departmentId)
  }

  // -------------------------------------------------------------------------
  // Content & Network Filter rules (DNS block/redirect + IP block/DNAT)
  // -------------------------------------------------------------------------

  private parseFilterAction (rawAction: string, redirectTo?: string | null): { action: NetworkFilterAction, redirectTo: string | null } {
    const action = (rawAction || 'BLOCK').trim().toUpperCase()
    if (action !== 'BLOCK' && action !== 'REDIRECT') {
      throw new UserInputError('Action must be BLOCK or REDIRECT')
    }
    if (action === 'REDIRECT') {
      const dest = (redirectTo || '').trim()
      if (!isValidIPv4(dest)) {
        throw new UserInputError('Redirect destination must be a valid IPv4 address (e.g. 10.10.1.50 or 127.0.0.1)')
      }
      return { action, redirectTo: dest }
    }
    return { action, redirectTo: null }
  }

  private async applyFilterEnforcement (departmentId: string, domainChanged: boolean, ipChanged: boolean): Promise<void> {
    if (ipChanged || domainChanged) {
      await this.syncNetworkFiltersNft()
    }
    if (domainChanged) {
      try {
        const dept = await this.prisma.department.findUnique({
          where: { id: departmentId },
          select: { bridgeName: true, ipSubnet: true }
        })
        if (dept?.bridgeName && dept?.ipSubnet) {
          const netSvc = new DepartmentNetworkService(this.prisma)
          await netSvc.restartDnsmasq(departmentId)
        }
      } catch (err) {
        debug.warn(`Could not restart dnsmasq after network filter update for ${departmentId}:`, err)
      }
    }
  }

  async addNetworkFilter (
    departmentId: string,
    input: {
      target: string
      action: string
      redirectTo?: string | null
      category?: string | null
      note?: string | null
    }
  ) {
    const parsed = normalizeFilterTarget(input.target)
    if (!parsed) {
      throw new UserInputError(`Invalid domain, URL, IPv4, or CIDR: "${input.target}"`)
    }
    const { action, redirectTo } = this.parseFilterAction(input.action, input.redirectTo)

    const dept = await this.prisma.department.findUnique({ where: { id: departmentId }, select: { id: true } })
    if (!dept) throw new UserInputError('Department not found')

    await this.prisma.departmentNetworkFilter.upsert({
      where: { departmentId_target: { departmentId, target: parsed.target } },
      update: {
        targetType: parsed.targetType,
        action,
        redirectTo,
        category: input.category?.trim() || null,
        note: input.note?.trim() || null,
        enabled: true
      },
      create: {
        departmentId,
        target: parsed.target,
        targetType: parsed.targetType,
        action,
        redirectTo,
        category: input.category?.trim() || null,
        note: input.note?.trim() || null,
        enabled: true
      }
    })

    await this.applyFilterEnforcement(departmentId, parsed.targetType === 'DOMAIN', parsed.targetType === 'IP')
    return await this.getNetworkConfig(departmentId)
  }

  async bulkImportNetworkFilters (
    departmentId: string,
    input: {
      rawList: string
      action?: string | null
      redirectTo?: string | null
      category?: string | null
    }
  ) {
    const { action, redirectTo } = this.parseFilterAction(input.action || 'BLOCK', input.redirectTo)
    const { entries, skipped } = parseBulkFilterTargets(input.rawList || '', 2000)
    if (entries.length === 0) {
      throw new UserInputError('No valid domains, URLs, or IPv4/CIDR addresses found in the list')
    }

    const dept = await this.prisma.department.findUnique({ where: { id: departmentId }, select: { id: true } })
    if (!dept) throw new UserInputError('Department not found')

    const category = input.category?.trim() || null
    const existing = await this.prisma.departmentNetworkFilter.findMany({
      where: { departmentId, target: { in: entries.map(e => e.target) } },
      select: { target: true }
    })
    const existingSet = new Set(existing.map(e => e.target))
    const toCreate = entries.filter(e => !existingSet.has(e.target))

    if (toCreate.length > 0) {
      await this.prisma.departmentNetworkFilter.createMany({
        data: toCreate.map(e => ({
          departmentId,
          target: e.target,
          targetType: e.targetType,
          action,
          redirectTo,
          category,
          enabled: true
        })),
        skipDuplicates: true
      })
    }

    const domainChanged = toCreate.some(e => e.targetType === 'DOMAIN')
    const ipChanged = toCreate.some(e => e.targetType === 'IP')
    if (domainChanged || ipChanged) {
      await this.applyFilterEnforcement(departmentId, domainChanged, ipChanged)
    }

    return {
      added: toCreate.length,
      duplicates: existingSet.size,
      skipped,
      config: await this.getNetworkConfig(departmentId)
    }
  }

  async updateNetworkFilter (
    departmentId: string,
    id: string,
    input: {
      enabled?: boolean | null
      action?: string | null
      redirectTo?: string | null
      category?: string | null
      note?: string | null
    }
  ) {
    const existing = await this.prisma.departmentNetworkFilter.findFirst({
      where: { id, departmentId }
    })
    if (!existing) throw new UserInputError('Network filter rule not found')

    const nextActionRaw = input.action ?? existing.action
    const nextRedirectRaw = input.redirectTo !== undefined ? input.redirectTo : existing.redirectTo
    const { action, redirectTo } = this.parseFilterAction(nextActionRaw, nextRedirectRaw)

    await this.prisma.departmentNetworkFilter.update({
      where: { id: existing.id },
      data: {
        ...(input.enabled !== undefined && input.enabled !== null ? { enabled: input.enabled } : {}),
        action,
        redirectTo,
        ...(input.category !== undefined ? { category: input.category?.trim() || null } : {}),
        ...(input.note !== undefined ? { note: input.note?.trim() || null } : {})
      }
    })

    await this.applyFilterEnforcement(
      departmentId,
      existing.targetType === 'DOMAIN',
      existing.targetType === 'IP'
    )
    return await this.getNetworkConfig(departmentId)
  }

  async removeNetworkFilter (departmentId: string, id: string) {
    const existing = await this.prisma.departmentNetworkFilter.findFirst({
      where: { id, departmentId }
    })
    if (!existing) throw new UserInputError('Network filter rule not found')

    await this.prisma.departmentNetworkFilter.delete({ where: { id: existing.id } })
    await this.applyFilterEnforcement(
      departmentId,
      existing.targetType === 'DOMAIN',
      existing.targetType === 'IP'
    )
    return await this.getNetworkConfig(departmentId)
  }

  async clearNetworkFilters (departmentId: string, category?: string | null) {
    const trimmedCategory = category?.trim() || null
    const where = trimmedCategory
      ? { departmentId, category: trimmedCategory }
      : { departmentId }

    const matching = await this.prisma.departmentNetworkFilter.findMany({
      where,
      select: { targetType: true }
    })
    if (matching.length === 0) {
      return await this.getNetworkConfig(departmentId)
    }

    await this.prisma.departmentNetworkFilter.deleteMany({ where })
    const domainChanged = matching.some(m => m.targetType === 'DOMAIN')
    const ipChanged = matching.some(m => m.targetType === 'IP')
    await this.applyFilterEnforcement(departmentId, domainChanged, ipChanged)
    return await this.getNetworkConfig(departmentId)
  }

  async syncNetworkFiltersNft (): Promise<void> {
    try {
      const [ipRules, domainDepts] = await Promise.all([
        this.prisma.departmentNetworkFilter.findMany({
          where: {
            enabled: true,
            targetType: 'IP',
            department: { bridgeName: { not: null } }
          },
          include: {
            department: { select: { bridgeName: true } }
          }
        }),
        this.prisma.department.findMany({
          where: {
            bridgeName: { not: null },
            ipSubnet: { not: null },
            networkFilters: { some: { enabled: true, targetType: 'DOMAIN' } }
          },
          select: { bridgeName: true, ipSubnet: true, gatewayIP: true }
        })
      ])

      const lines: string[] = [
        `add table inet ${NFT_FILTER_TABLE}`,
        `add chain inet ${NFT_FILTER_TABLE} forward { type filter hook forward priority -4; policy accept; }`,
        `flush chain inet ${NFT_FILTER_TABLE} forward`,
        `add table ip ${NFT_FILTER_NAT_TABLE}`,
        `add chain ip ${NFT_FILTER_NAT_TABLE} prerouting { type nat hook prerouting priority -105; policy accept; }`,
        `flush chain ip ${NFT_FILTER_NAT_TABLE} prerouting`,
        `add chain ip ${NFT_FILTER_NAT_TABLE} postrouting { type nat hook postrouting priority 105; policy accept; }`,
        `flush chain ip ${NFT_FILTER_NAT_TABLE} postrouting`
      ]

      for (const rule of ipRules) {
        const bridge = rule.department?.bridgeName
        if (!bridge || !/^[a-zA-Z0-9_-]{1,15}$/.test(bridge)) continue
        if (!isValidIPv4OrCidr(rule.target)) continue

        if (rule.action === 'REDIRECT' && rule.redirectTo && isValidIPv4(rule.redirectTo)) {
          lines.push(
            `add rule ip ${NFT_FILTER_NAT_TABLE} prerouting iifname "${bridge}" ip daddr ${rule.target} dnat to ${rule.redirectTo}`,
            `add rule ip ${NFT_FILTER_NAT_TABLE} postrouting oifname "${bridge}" ip daddr ${rule.redirectTo} masquerade`
          )
        } else if (rule.action === 'BLOCK') {
          lines.push(
            `add rule inet ${NFT_FILTER_TABLE} forward iifname "${bridge}" ip daddr ${rule.target} drop`,
            `add rule inet ${NFT_FILTER_TABLE} forward oifname "${bridge}" ip saddr ${rule.target} drop`
          )
        }
      }

      // Enforce domain filters even when guests override static DNS (e.g. 8.8.8.8 / 1.1.1.1)
      // or attempt DNS-over-TLS (port 853): transparently DNAT UDP/TCP 53 to department dnsmasq.
      for (const dept of domainDepts) {
        const bridge = dept.bridgeName
        const subnet = dept.ipSubnet
        if (!bridge || !subnet || !/^[a-zA-Z0-9_-]{1,15}$/.test(bridge)) continue
        let gatewayIp = dept.gatewayIP && isValidIPv4(dept.gatewayIP) ? dept.gatewayIP : null
        if (!gatewayIp) {
          const m = subnet.split('/')[0]?.match(/^(\d+)\.(\d+)\.(\d+)\.\d+$/)
          if (m) gatewayIp = `${m[1]}.${m[2]}.${m[3]}.1`
        }
        if (!gatewayIp || !isValidIPv4(gatewayIp)) continue

        lines.push(
          `add rule ip ${NFT_FILTER_NAT_TABLE} prerouting iifname "${bridge}" ip daddr != ${gatewayIp} udp dport 53 dnat to ${gatewayIp}:53`,
          `add rule ip ${NFT_FILTER_NAT_TABLE} prerouting iifname "${bridge}" ip daddr != ${gatewayIp} tcp dport 53 dnat to ${gatewayIp}:53`,
          `add rule inet ${NFT_FILTER_TABLE} forward iifname "${bridge}" tcp dport 853 drop`,
          `add rule inet ${NFT_FILTER_TABLE} forward iifname "${bridge}" udp dport 853 drop`
        )
      }

      await execNftStdin(`${lines.join('\n')}\n`)
      debug.info(`Synced ${ipRules.length} IP filter(s) and ${domainDepts.length} DNS-enforced dept(s) to nftables`)
    } catch (err) {
      debug.warn('Could not sync IP/DNS network filters to nftables:', err)
    }
  }

  // -------------------------------------------------------------------------
  // Low-level Linux helpers (nftables, WireGuard, dnsmasq leases)
  // -------------------------------------------------------------------------

  private async readLiveLeases (bridgeName: string) {
    let leases: Array<{ macAddress: string; ipAddress: string; hostname: string; expiresAt: number }> = []
    try {
      const { leasePath } = getDnsmasqPaths(bridgeName)
      const content = await fs.readFile(leasePath, 'utf8')
      leases = parseDnsmasqLeases(content)
    } catch {
      leases = []
    }
    // Supplement with live ARP neighbor table on the bridge so VMs whose lease file
    // lives elsewhere (or was rotated) still resolve their active IP.
    const seenIps = new Set(leases.map((l) => l.ipAddress))
    try {
      const { stdout } = await execFileAsync('ip', ['neigh', 'show', 'dev', bridgeName])
      for (const line of stdout.split('\n')) {
        const m = line.trim().match(/^(\d+\.\d+\.\d+\.\d+)\s+lladdr\s+([0-9a-fA-F:]{17})\s+(\S+)/)
        if (!m) continue
        const [, ipAddress, macAddress, state] = m
        if (state === 'FAILED' || state === 'INCOMPLETE' || seenIps.has(ipAddress)) continue
        seenIps.add(ipAddress)
        leases.push({ macAddress, ipAddress, hostname: '*', expiresAt: 0 })
      }
    } catch {
      // Bridge might not be up
    }
    return leases
  }

  private async readWgHandshakes (iface: string): Promise<Map<string, Date>> {
    const map = new Map<string, Date>()
    try {
      const { stdout } = await execFileAsync('wg', ['show', iface, 'latest-handshakes'])
      for (const line of stdout.split('\n')) {
        const [pubKey, ts] = line.trim().split(/\s+/)
        const epoch = parseInt(ts || '0', 10)
        if (pubKey && epoch > 0) {
          map.set(pubKey, new Date(epoch * 1000))
        }
      }
    } catch {
      // Interface not up or no handshakes yet
    }
    return map
  }

  private async syncBridgePortIsolation (bridgeName: string, isolated: boolean): Promise<void> {
    try {
      const { stdout } = await execFileAsync('ip', ['-o', 'link', 'show', 'master', bridgeName])
      const mode = isolated ? 'on' : 'off'
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\d+:\s+([^:@]+)[@:]/)
        if (!m) continue
        const iface = m[1].trim()
        if (!iface) continue
        await execFileAsync('bridge', ['link', 'set', 'dev', iface, 'isolated', mode]).catch(() => {})
      }
    } catch {
      // Bridge may have no ports attached yet
    }
  }

  async syncAllNftPolicies (): Promise<void> {
    try {
      const depts = await this.prisma.department.findMany({
        where: { bridgeName: { not: null } },
        select: {
          id: true,
          bridgeName: true,
          vmIsolationEnabled: true,
          airGappedEnabled: true,
          vpnEnabled: true
        }
      })

      const lines: string[] = [
        `add table inet ${NFT_POLICY_TABLE}`,
        `add chain inet ${NFT_POLICY_TABLE} forward { type filter hook forward priority -5; policy accept; }`,
        `flush chain inet ${NFT_POLICY_TABLE} forward`
      ]

      for (const d of depts) {
        if (!d.bridgeName || !/^[a-zA-Z0-9_-]{1,15}$/.test(d.bridgeName)) continue

        // Real L2 VM-to-VM isolation on Linux bridge slave ports (works even with bridge-nf-call-iptables=0)
        await this.syncBridgePortIsolation(d.bridgeName, Boolean(d.vmIsolationEnabled))

        if (d.vmIsolationEnabled) {
          lines.push(
            `add rule inet ${NFT_POLICY_TABLE} forward iifname "${d.bridgeName}" oifname "${d.bridgeName}" drop`
          )
        }
        if (d.airGappedEnabled) {
          // Permit authorized WireGuard VPN traffic even on air-gapped departments
          const vpnIface = wgInterfaceName(d.id)
          if (d.vpnEnabled && /^[a-zA-Z0-9_-]{1,15}$/.test(vpnIface)) {
            lines.push(
              `add rule inet ${NFT_POLICY_TABLE} forward iifname "${d.bridgeName}" oifname "${vpnIface}" accept`,
              `add rule inet ${NFT_POLICY_TABLE} forward iifname "${vpnIface}" oifname "${d.bridgeName}" accept`
            )
          }
          lines.push(
            `add rule inet ${NFT_POLICY_TABLE} forward iifname "${d.bridgeName}" oifname != "${d.bridgeName}" drop`
          )
        }
      }

      await execNftStdin(`${lines.join('\n')}\n`)
      debug.info(`Synced nftables & L2 bridge isolation policies for ${depts.length} department(s)`)
    } catch (err) {
      debug.warn('Could not sync department nftables policies:', err)
    }
  }

  private async applyNftPolicies (bridgeName: string, vmIsolation: boolean, airGapped: boolean): Promise<void> {
    await this.syncAllNftPolicies()
    debug.info(`Applied nftables policies for ${bridgeName} (isolation=${vmIsolation}, airGapped=${airGapped})`)
  }

  async syncVpnNftRules (): Promise<void> {
    try {
      const vpnDepts = await this.prisma.department.findMany({
        where: { vpnEnabled: true, bridgeName: { not: null } },
        select: { id: true, bridgeName: true }
      })

      const lines: string[] = [
        'add table inet infinibay_dept_vpn',
        'add chain inet infinibay_dept_vpn forward { type filter hook forward priority -6; policy accept; }',
        'flush chain inet infinibay_dept_vpn forward',
        'add table ip infinibay_dept_vpn_nat',
        'add chain ip infinibay_dept_vpn_nat postrouting { type nat hook postrouting priority 100; policy accept; }',
        'flush chain ip infinibay_dept_vpn_nat postrouting'
      ]

      for (const d of vpnDepts) {
        if (!d.bridgeName) continue
        const vpnIface = wgInterfaceName(d.id)
        if (!/^[a-zA-Z0-9_-]{1,15}$/.test(vpnIface) || !/^[a-zA-Z0-9_-]{1,15}$/.test(d.bridgeName)) continue
        lines.push(
          `add rule inet infinibay_dept_vpn forward iifname "${vpnIface}" oifname "${d.bridgeName}" accept`,
          `add rule inet infinibay_dept_vpn forward iifname "${d.bridgeName}" oifname "${vpnIface}" ct state established,related accept`,
          `add rule ip infinibay_dept_vpn_nat postrouting iifname "${vpnIface}" oifname "${d.bridgeName}" masquerade`
        )
      }

      await execNftStdin(`${lines.join('\n')}\n`)
    } catch (err) {
      debug.warn('Could not sync WireGuard VPN nftables rules:', err)
    }
  }

  /**
   * Restores all department advanced networking state after container/host restart:
   * IP/DNS filters, port forwards, L2/L3 isolation & air-gap policies, and WireGuard VPNs.
   */
  async restoreAllAdvancedNetworking (): Promise<void> {
    debug.info('Restoring department advanced networking (filters, port forwards, policies, VPN)...')
    await this.syncNetworkFiltersNft()
    await this.syncPortForwardsNft()

    const vpnDepts = await this.prisma.department.findMany({
      where: { vpnEnabled: true, vpnPrivateKey: { not: null } },
      include: { vpnPeers: true }
    })
    for (const dept of vpnDepts) {
      if (!dept.vpnPrivateKey || !dept.vpnPort || !dept.vpnSubnet) continue
      const iface = wgInterfaceName(dept.id)
      try {
        await this.bringUpWireGuard(
          iface,
          dept.vpnPrivateKey,
          dept.vpnPort,
          dept.vpnSubnet,
          dept.vpnPeers.map(p => ({ publicKey: p.publicKey, allowedIp: p.allowedIp })),
          dept.bridgeName
        )
      } catch (err) {
        debug.warn(`Failed to restore WireGuard VPN for department ${dept.name}:`, err)
      }
    }

    await this.syncAllNftPolicies()
    await this.syncVpnNftRules()
    debug.info('Finished restoring department advanced networking')
  }

  async syncPortForwardsNft (): Promise<void> {
    try {
      const activeForwards = await this.prisma.departmentPortForward.findMany({
        where: { enabled: true }
      })
      // Atomic nftables update: restrict prerouting DNAT to local host destinations
      // (`fib daddr type local`) so outbound VM connections to external servers on the
      // same port are NEVER hijacked, and allow established return traffic.
      const lines: string[] = [
        `add table ip ${NFT_PORTFWD_TABLE}`,
        `add chain ip ${NFT_PORTFWD_TABLE} prerouting { type nat hook prerouting priority -100; policy accept; }`,
        `add chain ip ${NFT_PORTFWD_TABLE} forward { type filter hook forward priority 0; policy accept; }`,
        `flush chain ip ${NFT_PORTFWD_TABLE} prerouting`,
        `flush chain ip ${NFT_PORTFWD_TABLE} forward`,
        `add rule ip ${NFT_PORTFWD_TABLE} forward ct state established,related accept`
      ]
      for (const pf of activeForwards) {
        if (!isValidIPv4(pf.targetIp)) continue
        const proto = pf.protocol === 'udp' ? 'udp' : 'tcp'
        lines.push(
          `add rule ip ${NFT_PORTFWD_TABLE} prerouting fib daddr type local ${proto} dport ${pf.hostPort} dnat to ${pf.targetIp}:${pf.targetPort}`,
          `add rule ip ${NFT_PORTFWD_TABLE} forward ip daddr ${pf.targetIp} ${proto} dport ${pf.targetPort} accept`
        )
      }
      await execNftStdin(`${lines.join('\n')}\n`)
    } catch (err) {
      debug.warn('Could not sync port forwarding nftables rules:', err)
    }
  }

  private async bringUpWireGuard (
    iface: string,
    privateKey: string,
    port: number,
    vpnSubnet: string,
    peers: Array<{ publicKey: string, allowedIp: string }>,
    bridgeName?: string | null
  ): Promise<void> {
    const serverIp = vpnSubnet.replace(/\.0\/24$/, '.1/24')
    const tmpKeyFile = `${os.tmpdir()}/infinibay-${iface}.key`
    try {
      await fs.writeFile(tmpKeyFile, `${privateKey}\n`, { mode: 0o600 })
      // Create interface if it doesn't exist
      try {
        await execFileAsync('ip', ['link', 'show', 'dev', iface])
      } catch {
        await execFileAsync('ip', ['link', 'add', 'dev', iface, 'type', 'wireguard'])
      }
      await execFileAsync('wg', ['set', iface, 'listen-port', String(port), 'private-key', tmpKeyFile])
      for (const peer of peers) {
        await execFileAsync('wg', ['set', iface, 'peer', peer.publicKey, 'allowed-ips', `${peer.allowedIp}/32`])
      }
      try {
        await execFileAsync('ip', ['address', 'replace', serverIp, 'dev', iface])
      } catch {
        // Ignore if already assigned
      }
      await execFileAsync('ip', ['link', 'set', 'up', 'dev', iface])
      await this.syncVpnNftRules()
      await this.syncAllNftPolicies()
      if (bridgeName) {
        debug.info(`WireGuard VPN ${iface} UP on UDP:${port} (${serverIp}) routing to ${bridgeName}`)
      }
    } catch (err) {
      debug.warn(`Could not bring up WireGuard interface ${iface}:`, err)
      throw err
    } finally {
      await fs.unlink(tmpKeyFile).catch(() => {})
    }
  }

  private async tearDownWireGuard (iface: string): Promise<void> {
    try {
      await execFileAsync('ip', ['link', 'del', 'dev', iface])
    } catch {
      // Already removed
    }
    await this.syncVpnNftRules()
    await this.syncAllNftPolicies()
  }

  private async allocateNextVpnPort (excludePort?: number): Promise<number> {
    const used = await this.prisma.department.findMany({
      where: { vpnPort: { not: null } },
      select: { vpnPort: true }
    })
    const usedSet = new Set(used.map(u => u.vpnPort!))
    if (excludePort) usedSet.add(excludePort)
    for (let port = 51820; port < 52100; port++) {
      if (usedSet.has(port)) continue
      if (await isUdpPortAvailable(port)) return port
    }
    throw new UserInputError('No available WireGuard UDP ports on this host')
  }

  private async allocateNextVpnSubnet (): Promise<string> {
    const used = await this.prisma.department.findMany({
      where: { vpnSubnet: { not: null } },
      select: { vpnSubnet: true }
    })
    const usedOctets = new Set<number>()
    for (const u of used) {
      const m = u.vpnSubnet?.match(/^10\.20\.(\d+)\.0\/24$/)
      if (m?.[1]) usedOctets.add(parseInt(m[1], 10))
    }
    for (let octet = 1; octet <= 254; octet++) {
      if (!usedOctets.has(octet)) return `10.20.${octet}.0/24`
    }
    throw new UserInputError('No available WireGuard subnets')
  }

  private allocateNextPeerIp (vpnSubnet: string, existingIps: string[]): string {
    const prefix = vpnSubnet.replace(/\.0\/24$/, '')
    const used = new Set(existingIps)
    for (let host = 2; host <= 254; host++) {
      const candidate = `${prefix}.${host}`
      if (!used.has(candidate)) return candidate
    }
    throw new UserInputError('WireGuard subnet is full (max 253 devices)')
  }
}
