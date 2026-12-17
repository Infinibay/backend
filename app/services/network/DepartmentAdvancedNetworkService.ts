import { PrismaClient } from '@prisma/client'
import { promises as fs } from 'fs'
import os from 'os'
import logger from '@main/logger'
import { UserInputError } from '@utils/errors'
import { resolveConnectHost } from '@utils/resolveConnectHost'
import { DepartmentNetworkService } from './DepartmentNetworkService'
import { execFileAsync, isValidIPv4 } from './networkShellHelpers'
import { getDnsmasqPaths, parseDnsmasqLeases } from './dnsmasqConfigBuilder'

const debug = logger.child({ module: 'dept-advanced-network' })

const NFT_POLICY_TABLE = 'infinibay_dept_pol'
const NFT_PORTFWD_TABLE = 'infinibay_portfwd'

function slugifyDepartment (name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'dept'
}

function wgInterfaceName (departmentId: string): string {
  const short = departmentId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
  return `wg-${short}`
}

function isValidMac (mac: string): boolean {
  return /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(mac.trim())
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

export class DepartmentAdvancedNetworkService {
  private prisma: PrismaClient

  constructor (prisma: PrismaClient) {
    this.prisma = prisma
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
        machines: {
          select: {
            id: true,
            name: true,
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
          machineId: vm.id,
          machineName: vm.name,
          machineStatus: vm.status,
          isPinned: false
        })
      }
    }

    // Live WireGuard handshake lookup (best-effort)
    const handshakes = dept.vpnEnabled ? await this.readWgHandshakes(wgInterfaceName(dept.id)) : new Map<string, Date>()
    const endpointHost = resolveConnectHost({ envHost: process.env.GRAPHIC_HOST })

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
      vpnEndpoint: dept.vpnPort ? `${endpointHost}:${dept.vpnPort}` : undefined,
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
      })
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

    if (enabled) {
      if (!vpnPrivateKey || !vpnPublicKey) {
        const keys = await generateWgKeypair()
        vpnPrivateKey = keys.privateKey
        vpnPublicKey = keys.publicKey
      }
      if (!vpnPort) {
        vpnPort = await this.allocateNextVpnPort()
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

    const iface = wgInterfaceName(departmentId)
    if (enabled && updated.vpnPrivateKey && updated.vpnPort && updated.vpnSubnet) {
      await this.bringUpWireGuard(iface, updated.vpnPrivateKey, updated.vpnPort, updated.vpnSubnet, updated.vpnPeers, updated.bridgeName)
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

    const endpointHost = resolveConnectHost({ envHost: process.env.GRAPHIC_HOST })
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
      `Endpoint = ${endpointHost}:${activeDept.vpnPort}`,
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

  private async applyNftPolicies (bridgeName: string, vmIsolation: boolean, airGapped: boolean): Promise<void> {
    try {
      // Ensure base table & forward chain exist
      await execFileAsync('nft', ['add', 'table', 'inet', NFT_POLICY_TABLE])
      await execFileAsync('nft', [
        'add', 'chain', 'inet', NFT_POLICY_TABLE, 'forward',
        '{ type filter hook forward priority -5; policy accept; }'
      ])

      // Flush and re-apply rules for ALL departments cleanly so it's idempotent
      await execFileAsync('nft', ['flush', 'chain', 'inet', NFT_POLICY_TABLE, 'forward'])
      const depts = await this.prisma.department.findMany({
        where: { bridgeName: { not: null } },
        select: { bridgeName: true, vmIsolationEnabled: true, airGappedEnabled: true }
      })
      for (const d of depts) {
        if (!d.bridgeName) continue
        if (d.vmIsolationEnabled) {
          await execFileAsync('nft', [
            'add', 'rule', 'inet', NFT_POLICY_TABLE, 'forward',
            'iifname', d.bridgeName, 'oifname', d.bridgeName, 'drop'
          ])
        }
        if (d.airGappedEnabled) {
          await execFileAsync('nft', [
            'add', 'rule', 'inet', NFT_POLICY_TABLE, 'forward',
            'iifname', d.bridgeName, 'oifname', '!=', d.bridgeName, 'drop'
          ])
        }
      }
      debug.info(`Applied nftables policies for ${bridgeName} (isolation=${vmIsolation}, airGapped=${airGapped})`)
    } catch (err) {
      debug.warn(`Could not apply nftables policies for ${bridgeName}:`, err)
    }
  }

  async syncPortForwardsNft (): Promise<void> {
    try {
      await execFileAsync('nft', ['add', 'table', 'ip', NFT_PORTFWD_TABLE])
      await execFileAsync('nft', [
        'add', 'chain', 'ip', NFT_PORTFWD_TABLE, 'prerouting',
        '{ type nat hook prerouting priority -100; policy accept; }'
      ])
      await execFileAsync('nft', [
        'add', 'chain', 'ip', NFT_PORTFWD_TABLE, 'forward',
        '{ type filter hook forward priority 0; policy accept; }'
      ])
      await execFileAsync('nft', ['flush', 'chain', 'ip', NFT_PORTFWD_TABLE, 'prerouting'])
      await execFileAsync('nft', ['flush', 'chain', 'ip', NFT_PORTFWD_TABLE, 'forward'])

      const activeForwards = await this.prisma.departmentPortForward.findMany({
        where: { enabled: true }
      })
      for (const pf of activeForwards) {
        await execFileAsync('nft', [
          'add', 'rule', 'ip', NFT_PORTFWD_TABLE, 'prerouting',
          pf.protocol, 'dport', String(pf.hostPort),
          'dnat', 'to', `${pf.targetIp}:${pf.targetPort}`
        ])
        await execFileAsync('nft', [
          'add', 'rule', 'ip', NFT_PORTFWD_TABLE, 'forward',
          'ip', 'daddr', pf.targetIp, pf.protocol, 'dport', String(pf.targetPort), 'accept'
        ])
      }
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
      if (bridgeName) {
        debug.info(`WireGuard VPN ${iface} UP on UDP:${port} (${serverIp}) routing to ${bridgeName}`)
      }
    } catch (err) {
      debug.warn(`Could not bring up WireGuard interface ${iface}:`, err)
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
  }

  private async allocateNextVpnPort (): Promise<number> {
    const used = await this.prisma.department.findMany({
      where: { vpnPort: { not: null } },
      select: { vpnPort: true }
    })
    const usedSet = new Set(used.map(u => u.vpnPort!))
    for (let port = 51820; port < 52000; port++) {
      if (!usedSet.has(port)) return port
    }
    throw new UserInputError('No available WireGuard ports')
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
