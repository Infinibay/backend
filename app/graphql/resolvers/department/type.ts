import { ObjectType, Field, ID, Int, Float, InputType, GraphQLTimestamp, registerEnumType } from 'type-graphql'
import { FirewallPolicy } from '@prisma/client'
import GraphQLJSON from 'graphql-type-json'

registerEnumType(FirewallPolicy, {
  name: 'FirewallPolicy',
  description: 'Política de firewall del departamento: ALLOW_ALL (Permitir Todo) o BLOCK_ALL (Bloquear Todo)'
})

@ObjectType()
export class DepartmentType {
  @Field(() => ID)
    id: string = ''

  @Field()
    name: string = ''

  @Field()
    createdAt: Date = new Date()

  @Field(() => Int, { nullable: true })
    internetSpeed?: number

  @Field({ nullable: true })
    ipSubnet?: string

  @Field(() => Number, { nullable: true })
    totalMachines?: number

  @Field({ nullable: true })
    bridgeName?: string

  @Field({ nullable: true })
    gatewayIP?: string

  @Field(() => [String], { nullable: true })
    dnsServers?: string[]

  @Field(() => [String], { nullable: true })
    ntpServers?: string[]

  @Field(() => FirewallPolicy)
    firewallPolicy: FirewallPolicy = 'BLOCK_ALL'

  @Field({ nullable: true })
    firewallDefaultConfig?: string

  @Field(() => GraphQLJSON, { nullable: true })
    firewallCustomRules?: any

  @Field(() => Int, { nullable: true })
    maxVcpus?: number

  @Field(() => Int, { nullable: true })
    maxRamGB?: number

  @Field(() => Int, { nullable: true })
    maxVramGB?: number

  @Field(() => Int, { nullable: true })
    maxStorageGB?: number

  @Field(() => Int, { nullable: true })
    maxDesktops?: number

  @Field({ defaultValue: false })
    autoSleepEnabled: boolean = false

  @Field(() => Int, { defaultValue: 30 })
    autoSleepIdleMinutes: number = 30

  @Field({ defaultValue: true })
    privateDnsEnabled: boolean = true

  @Field({ nullable: true })
    privateDnsDomain?: string

  @Field({ defaultValue: false })
    vmIsolationEnabled: boolean = false

  @Field({ defaultValue: false })
    airGappedEnabled: boolean = false

  @Field({ defaultValue: false })
    vpnEnabled: boolean = false

  @Field({ defaultValue: false })
    sharedStorageEnabled: boolean = false

  @Field(() => Int, { defaultValue: 100 })
    sharedStorageQuotaGB: number = 100
}

@InputType()
export class UpdateDepartmentNameInput {
  @Field(() => ID)
    id: string = ''

  @Field(() => String)
    name: string = ''
}

@InputType()
export class UpdateDepartmentNetworkInput {
  @Field(() => ID)
    id: string = ''

  @Field(() => [String], { nullable: true })
    dnsServers?: string[]

  @Field(() => [String], { nullable: true })
    ntpServers?: string[]
}

@InputType()
export class CreateDepartmentFirewallInput {
  @Field(() => FirewallPolicy, { defaultValue: 'BLOCK_ALL' })
    firewallPolicy: FirewallPolicy = 'BLOCK_ALL'

  @Field({ nullable: true, defaultValue: 'allow_outbound' })
    firewallDefaultConfig?: string

  @Field(() => GraphQLJSON, { nullable: true })
    firewallCustomRules?: any
}

@InputType()
export class UpdateDepartmentFirewallPolicyInput {
  @Field(() => FirewallPolicy)
    firewallPolicy: FirewallPolicy = 'BLOCK_ALL'

  @Field()
    firewallDefaultConfig: string = 'allow_outbound'

  @Field(() => GraphQLJSON, { nullable: true })
    firewallCustomRules?: any
}

// ===========================================================================
// Network Diagnostics Types
// ===========================================================================

@ObjectType()
class BridgeDiagnosticsType {
  @Field()
    exists: boolean = false

  @Field()
    isUp: boolean = false

  @Field(() => [String])
    ipAddresses: string[] = []

  @Field(() => [String])
    attachedInterfaces: string[] = []

  @Field(() => Int, { nullable: true })
    mtu?: number

  @Field({ nullable: true })
    state?: string
}

@ObjectType()
class DnsmasqDiagnosticsType {
  @Field()
    isRunning: boolean = false

  @Field(() => Int, { nullable: true })
    pid?: number

  @Field()
    pidMatches: boolean = false

  @Field()
    configPath: string = ''

  @Field()
    configExists: boolean = false

  @Field()
    leasePath: string = ''

  @Field()
    leaseFileExists: boolean = false

  @Field()
    logPath: string = ''

  @Field()
    logExists: boolean = false

  @Field()
    listeningPort: boolean = false

  @Field(() => [String], { nullable: true })
    recentLogLines?: string[]
}

@ObjectType()
class BrNetfilterDiagnosticsType {
  @Field()
    moduleLoaded: boolean = false

  @Field(() => Int)
    callIptables: number = -1

  @Field(() => Int)
    callIp6tables: number = -1

  @Field(() => Int)
    callArptables: number = -1

  @Field()
    persistenceFileExists: boolean = false
}

@ObjectType()
class NatDiagnosticsType {
  @Field()
    ruleExists: boolean = false

  @Field()
    tableExists: boolean = false

  @Field()
    chainExists: boolean = false

  @Field()
    ipForwardingEnabled: boolean = false

  @Field({ nullable: true })
    ruleDetails?: string
}

@ObjectType()
export class DepartmentNetworkDiagnosticsType {
  @Field()
    departmentId: string = ''

  @Field()
    departmentName: string = ''

  @Field(() => GraphQLTimestamp)
    timestamp: Date = new Date()

  @Field(() => BridgeDiagnosticsType)
    bridge: BridgeDiagnosticsType = new BridgeDiagnosticsType()

  @Field(() => DnsmasqDiagnosticsType)
    dnsmasq: DnsmasqDiagnosticsType = new DnsmasqDiagnosticsType()

  @Field(() => BrNetfilterDiagnosticsType)
    brNetfilter: BrNetfilterDiagnosticsType = new BrNetfilterDiagnosticsType()

  @Field(() => NatDiagnosticsType)
    nat: NatDiagnosticsType = new NatDiagnosticsType()

  @Field(() => [String])
    recommendations: string[] = []

  @Field(() => [String])
    manualCommands: string[] = []
}

@ObjectType()
class DhcpPacketSummaryType {
  @Field(() => Int)
    totalPackets: number = 0

  @Field(() => Int)
    discoverPackets: number = 0

  @Field(() => Int)
    offerPackets: number = 0

  @Field(() => Int)
    requestPackets: number = 0

  @Field(() => Int)
    ackPackets: number = 0
}

@ObjectType()
export class DhcpTrafficCaptureType {
  @Field()
    bridgeName: string = ''

  @Field(() => Int)
    duration: number = 0

  @Field(() => [String])
    packets: string[] = []

  @Field(() => DhcpPacketSummaryType)
    summary: DhcpPacketSummaryType = new DhcpPacketSummaryType()
}

// ===========================================================================
// Department Overview, Quotas, Autopilot & Bulk Actions
// ===========================================================================

@ObjectType()
export class DepartmentActivityItemType {
  @Field()
    id: string = ''

  @Field()
    title: string = ''

  @Field()
    detail: string = ''

  @Field()
    severity: string = 'INFO'

  @Field(() => GraphQLTimestamp)
    timestamp: Date = new Date()
}

@ObjectType()
export class DepartmentOverviewType {
  @Field(() => ID)
    departmentId: string = ''

  @Field(() => Int)
    totalDesktops: number = 0

  @Field(() => Int)
    runningDesktops: number = 0

  @Field(() => Int)
    gpuDesktops: number = 0

  @Field(() => Int)
    poolsCount: number = 0

  @Field(() => Int)
    membersCount: number = 0

  @Field(() => Int)
    vpnPeersCount: number = 0

  @Field(() => Int)
    allocatedVcpus: number = 0

  @Field(() => Int)
    runningVcpus: number = 0

  @Field(() => Int, { nullable: true })
    maxVcpus?: number

  @Field(() => Int)
    allocatedRamGB: number = 0

  @Field(() => Int)
    runningRamGB: number = 0

  @Field(() => Int, { nullable: true })
    maxRamGB?: number

  @Field(() => Float)
    reservedVramMinGB: number = 0

  @Field(() => Float)
    reservedVramMaxGB: number = 0

  @Field(() => Float)
    runningVramGB: number = 0

  @Field(() => Int, { nullable: true })
    maxVramGB?: number

  @Field(() => Int)
    allocatedStorageGB: number = 0

  @Field(() => Float)
    backupStorageGB: number = 0

  @Field(() => Int, { nullable: true })
    maxStorageGB?: number

  @Field(() => Int, { nullable: true })
    maxDesktops?: number

  @Field(() => Int)
    protectedDesktops: number = 0

  @Field(() => Int)
    idleDesktopsCount: number = 0

  @Field(() => [String])
    idleMachineIds: string[] = []

  @Field(() => Int)
    reclaimableRamGB: number = 0

  @Field(() => Float)
    reclaimableVramGB: number = 0

  @Field()
    autoSleepEnabled: boolean = false

  @Field(() => Int)
    autoSleepIdleMinutes: number = 30

  @Field()
    sharedStorageEnabled: boolean = false

  @Field()
    vpnEnabled: boolean = false

  @Field()
    privateDnsEnabled: boolean = true

  @Field()
    privateDnsDomain: string = ''

  @Field(() => [DepartmentActivityItemType])
    recentActivity: DepartmentActivityItemType[] = []
}

@ObjectType()
export class DepartmentActionResultType {
  @Field()
    success: boolean = false

  @Field(() => Int)
    affectedCount: number = 0

  @Field(() => Int)
    failedCount: number = 0

  @Field({ nullable: true })
    message?: string
}

@InputType()
export class UpdateDepartmentSettingsInput {
  @Field(() => ID)
    departmentId: string = ''

  @Field(() => Int, { nullable: true })
    maxVcpus?: number | null

  @Field(() => Int, { nullable: true })
    maxRamGB?: number | null

  @Field(() => Int, { nullable: true })
    maxVramGB?: number | null

  @Field(() => Int, { nullable: true })
    maxStorageGB?: number | null

  @Field(() => Int, { nullable: true })
    maxDesktops?: number | null

  @Field({ nullable: true })
    autoSleepEnabled?: boolean

  @Field(() => Int, { nullable: true })
    autoSleepIdleMinutes?: number
}

// ===========================================================================
// Department Advanced Network (WireGuard VPN, Policies, DHCP Leases, Port Fwd)
// ===========================================================================

@ObjectType()
export class DepartmentVpnPeerType {
  @Field(() => ID)
    id: string = ''

  @Field()
    name: string = ''

  @Field()
    publicKey: string = ''

  @Field()
    allowedIp: string = ''

  @Field(() => GraphQLTimestamp, { nullable: true })
    lastHandshakeAt?: Date

  @Field(() => GraphQLTimestamp)
    createdAt: Date = new Date()
}

@ObjectType()
export class AddDepartmentVpnPeerResultType {
  @Field(() => DepartmentVpnPeerType)
    peer: DepartmentVpnPeerType = new DepartmentVpnPeerType()

  @Field()
    clientConfig: string = ''
}

@ObjectType()
export class DepartmentDhcpLeaseType {
  @Field()
    id: string = ''

  @Field()
    macAddress: string = ''

  @Field()
    ipAddress: string = ''

  @Field({ nullable: true })
    hostname?: string

  @Field({ nullable: true })
    dnsHostname?: string

  @Field({ nullable: true })
    machineId?: string

  @Field({ nullable: true })
    machineName?: string

  @Field({ nullable: true })
    machineStatus?: string

  @Field()
    isPinned: boolean = false

  @Field({ nullable: true })
    reservationId?: string

  @Field(() => GraphQLTimestamp, { nullable: true })
    expiresAt?: Date
}

@ObjectType()
export class DepartmentPortForwardType {
  @Field(() => ID)
    id: string = ''

  @Field({ nullable: true })
    machineId?: string

  @Field({ nullable: true })
    machineName?: string

  @Field()
    targetIp: string = ''

  @Field(() => Int)
    targetPort: number = 0

  @Field(() => Int)
    hostPort: number = 0

  @Field()
    protocol: string = 'tcp'

  @Field({ nullable: true })
    label?: string

  @Field()
    enabled: boolean = true

  @Field(() => GraphQLTimestamp)
    createdAt: Date = new Date()
}

@ObjectType()
export class DepartmentNetworkFilterType {
  @Field(() => ID)
    id: string = ''

  @Field(() => ID)
    departmentId: string = ''

  @Field()
    target: string = ''

  @Field()
    targetType: string = 'DOMAIN'

  @Field()
    action: string = 'BLOCK'

  @Field({ nullable: true })
    redirectTo?: string

  @Field({ nullable: true })
    category?: string

  @Field({ nullable: true })
    note?: string

  @Field()
    enabled: boolean = true

  @Field(() => GraphQLTimestamp)
    createdAt: Date = new Date()

  @Field(() => GraphQLTimestamp)
    updatedAt: Date = new Date()
}

@ObjectType()
export class DepartmentNetworkConfigType {
  @Field(() => ID)
    departmentId: string = ''

  @Field({ nullable: true })
    ipSubnet?: string

  @Field({ nullable: true })
    gatewayIP?: string

  @Field({ nullable: true })
    bridgeName?: string

  @Field()
    privateDnsEnabled: boolean = true

  @Field()
    privateDnsDomain: string = ''

  @Field()
    vmIsolationEnabled: boolean = false

  @Field()
    airGappedEnabled: boolean = false

  @Field()
    vpnEnabled: boolean = false

  @Field()
    vpnInterface: string = ''

  @Field(() => Int, { nullable: true })
    vpnPort?: number

  @Field({ nullable: true })
    vpnPublicKey?: string

  @Field({ nullable: true })
    vpnSubnet?: string

  @Field({ nullable: true })
    vpnEndpoint?: string

  @Field(() => [DepartmentVpnPeerType])
    vpnPeers: DepartmentVpnPeerType[] = []

  @Field(() => [DepartmentDhcpLeaseType])
    dhcpLeases: DepartmentDhcpLeaseType[] = []

  @Field(() => [DepartmentPortForwardType])
    portForwards: DepartmentPortForwardType[] = []

  @Field(() => [DepartmentNetworkFilterType])
    networkFilters: DepartmentNetworkFilterType[] = []
}

@InputType()
export class UpdateDepartmentNetworkPoliciesInput {
  @Field({ nullable: true })
    privateDnsEnabled?: boolean

  @Field({ nullable: true })
    privateDnsDomain?: string

  @Field({ nullable: true })
    vmIsolationEnabled?: boolean

  @Field({ nullable: true })
    airGappedEnabled?: boolean
}

@InputType()
export class AddDepartmentPortForwardInput {
  @Field()
    targetIp: string = ''

  @Field(() => Int)
    targetPort: number = 0

  @Field(() => Int)
    hostPort: number = 0

  @Field({ nullable: true, defaultValue: 'tcp' })
    protocol?: string

  @Field({ nullable: true })
    label?: string

  @Field({ nullable: true })
    machineId?: string
}

@ObjectType()
export class BulkImportNetworkFiltersResultType {
  @Field(() => Int)
    added: number = 0

  @Field(() => Int)
    duplicates: number = 0

  @Field(() => Int)
    skipped: number = 0

  @Field(() => DepartmentNetworkConfigType)
    config: DepartmentNetworkConfigType = new DepartmentNetworkConfigType()
}

@InputType()
export class AddDepartmentNetworkFilterInput {
  @Field()
    target: string = ''

  @Field({ defaultValue: 'BLOCK' })
    action: string = 'BLOCK'

  @Field({ nullable: true })
    redirectTo?: string

  @Field({ nullable: true })
    category?: string

  @Field({ nullable: true })
    note?: string
}

@InputType()
export class BulkImportDepartmentNetworkFiltersInput {
  @Field()
    rawList: string = ''

  @Field({ nullable: true, defaultValue: 'BLOCK' })
    action?: string

  @Field({ nullable: true })
    redirectTo?: string

  @Field({ nullable: true })
    category?: string
}

@InputType()
export class UpdateDepartmentNetworkFilterInput {
  @Field({ nullable: true })
    enabled?: boolean

  @Field({ nullable: true })
    action?: string

  @Field({ nullable: true })
    redirectTo?: string

  @Field({ nullable: true })
    category?: string

  @Field({ nullable: true })
    note?: string
}

// ===========================================================================
// Department Shared Storage
// ===========================================================================

@ObjectType()
export class SharedStorageEntryType {
  @Field()
    name: string = ''

  @Field()
    isDirectory: boolean = false

  @Field(() => Float)
    sizeBytes: number = 0

  @Field(() => GraphQLTimestamp)
    modifiedAt: Date = new Date()
}

@ObjectType()
export class DepartmentSharedStorageType {
  @Field(() => ID)
    departmentId: string = ''

  @Field()
    enabled: boolean = false

  @Field(() => Int)
    quotaGB: number = 100

  @Field(() => Float)
    usedBytes: number = 0

  @Field(() => Int)
    fileCount: number = 0

  @Field()
    hostPath: string = ''

  @Field()
    mountTag: string = ''

  @Field(() => [SharedStorageEntryType])
    entries: SharedStorageEntryType[] = []
}

@InputType()
export class UpdateDepartmentSharedStorageInput {
  @Field({ nullable: true })
    enabled?: boolean

  @Field(() => Int, { nullable: true })
    quotaGB?: number
}

@ObjectType()
export class MountDepartmentSharedStorageResultType {
  @Field(() => Int)
    mountedCount: number = 0

  @Field(() => Int)
    skippedCount: number = 0

  @Field(() => [String])
    errors: string[] = []
}
