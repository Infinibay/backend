import logger from '@main/logger'
import { PrismaClient } from '@prisma/client'
import { Resolver, Query, Mutation, Arg, Ctx, Int } from 'type-graphql'
import { UserInputError } from '../../../utils/errors'
import { hostFromHeader } from '@utils/resolveConnectHost'
import { sanitizeErrorForUser } from '../../../utils/sanitizeError'
import {
  DepartmentType,
  UpdateDepartmentNameInput,
  UpdateDepartmentNetworkInput,
  CreateDepartmentFirewallInput,
  UpdateDepartmentFirewallPolicyInput,
  DepartmentNetworkDiagnosticsType,
  DhcpTrafficCaptureType,
  DepartmentOverviewType,
  DepartmentActionResultType,
  UpdateDepartmentSettingsInput,
  DepartmentNetworkConfigType,
  UpdateDepartmentNetworkPoliciesInput,
  AddDepartmentVpnPeerResultType,
  AddDepartmentPortForwardInput,
  AddDepartmentNetworkFilterInput,
  BulkImportDepartmentNetworkFiltersInput,
  BulkImportNetworkFiltersResultType,
  UpdateDepartmentNetworkFilterInput,
  DepartmentSharedStorageType,
  UpdateDepartmentSharedStorageInput,
  MountDepartmentSharedStorageResultType
} from './type'
import { InfinibayContext } from '../../../utils/context'
import { getEventManager } from '../../../services/EventManager'
import { DepartmentCleanupService } from '../../../services/cleanup/departmentCleanupService'
import { DepartmentNetworkService } from '../../../services/network/DepartmentNetworkService'
import { DepartmentAdvancedNetworkService } from '../../../services/network/DepartmentAdvancedNetworkService'
import { DepartmentOverviewService } from '../../../services/DepartmentOverviewService'
import { DepartmentSharedStorageService } from '../../../services/DepartmentSharedStorageService'
import { FirewallRuleService } from '../../../services/firewall/FirewallRuleService'
import { FirewallPolicyService } from '../../../services/firewall/FirewallPolicyService'
import { FirewallOrchestrationService } from '../../../services/firewall/FirewallOrchestrationService'
import { FirewallValidationService } from '../../../services/firewall/FirewallValidationService'
import { InfinizationFirewallService } from '../../../services/firewall/InfinizationFirewallService'
import { Can } from '@main/permissions'
import { AUDIT_ACTIONS, resolveAuditScope } from '@main/audit'

function toDepartmentDto (dep: any, totalMachines?: number): DepartmentType {
  return {
    id: dep.id,
    name: dep.name,
    createdAt: dep.createdAt,
    internetSpeed: dep.internetSpeed || undefined,
    ipSubnet: dep.ipSubnet || undefined,
    bridgeName: dep.bridgeName || undefined,
    gatewayIP: dep.gatewayIP || undefined,
    dnsServers: dep.dnsServers,
    ntpServers: dep.ntpServers,
    totalMachines: totalMachines ?? dep.machines?.length ?? 0,
    firewallPolicy: dep.firewallPolicy,
    firewallDefaultConfig: dep.firewallDefaultConfig || undefined,
    firewallCustomRules: dep.firewallCustomRules || undefined,
    maxVcpus: dep.maxVcpus ?? undefined,
    maxRamGB: dep.maxRamGB ?? undefined,
    maxVramGB: dep.maxVramGB ?? undefined,
    maxStorageGB: dep.maxStorageGB ?? undefined,
    maxDesktops: dep.maxDesktops ?? undefined,
    autoSleepEnabled: Boolean(dep.autoSleepEnabled),
    autoSleepIdleMinutes: dep.autoSleepIdleMinutes ?? 30,
    privateDnsEnabled: dep.privateDnsEnabled ?? true,
    privateDnsDomain: dep.privateDnsDomain || undefined,
    vmIsolationEnabled: Boolean(dep.vmIsolationEnabled),
    airGappedEnabled: Boolean(dep.airGappedEnabled),
    vpnEnabled: Boolean(dep.vpnEnabled),
    sharedStorageEnabled: Boolean(dep.sharedStorageEnabled),
    sharedStorageQuotaGB: dep.sharedStorageQuotaGB ?? 100
  }
}

@Resolver(DepartmentType)
export class DepartmentResolver {
  @Query(() => [DepartmentType])
  @Can('department:view')
  async departments (
    @Ctx() ctx: InfinibayContext
  ): Promise<DepartmentType[]> {
    const { prisma } = ctx
    // Narrow to the caller's granted scope. Departments have no owner column, so
    // BOTH scope fields map to the department's own id: DEPARTMENT scope resolves
    // to `id ∈ accessibleDepartments`, no grant to `__no_access__`, ANY to `{}`.
    // Without this, any holder of `department:view` sees every tenant's network +
    // firewall config (cross-tenant reconnaissance).
    const where = await ctx.scopedWhere!('department:view', {}, { ownerField: 'id', deptField: 'id' })
    const departments = await prisma.department.findMany({ where, include: { machines: true } })
    return departments.map(dep => toDepartmentDto(dep))
  }

  @Query(() => DepartmentType, { nullable: true })
  @Can('department:view', { id: (a) => a.id })
  async department (
    @Arg('id') id: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentType | null> {
    const department = await prisma.department.findUnique({
      where: { id },
      include: { machines: true }
    })

    if (!department) {
      return null
    }

    return toDepartmentDto(department)
  }

  @Mutation(() => DepartmentType)
  @Can('department:create')
  async createDepartment (
    @Arg('name') name: string,
    @Arg('firewallConfig', { nullable: true }) firewallConfig: CreateDepartmentFirewallInput,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentType> {
    const { prisma, user } = context
    // Validate name is not empty
    const trimmedName = name.trim()
    if (!trimmedName) {
      throw new UserInputError('Department name cannot be empty')
    }

    // Check if department name already exists (case insensitive)
    const existingByName = await prisma.department.findFirst({
      where: {
        name: {
          equals: trimmedName,
          mode: 'insensitive'
        }
      }
    })

    if (existingByName) {
      throw new UserInputError(`A department with the name "${trimmedName}" already exists`)
    }

    // Check if slug already exists (slug = name.toLowerCase())
    const slug = trimmedName.toLowerCase()
    const existingBySlug = await prisma.department.findFirst({
      where: {
        name: {
          equals: slug,
          mode: 'insensitive'
        }
      }
    })

    if (existingBySlug && existingBySlug.name.toLowerCase() === slug) {
      throw new UserInputError(`A department with the URL "${slug}" already exists`)
    }

    // Auto-assign the next available subnet
    const ipSubnet = await this.getNextAvailableSubnet(prisma)

    // Determine firewall policy and validate/default the config
    const firewallPolicy = firewallConfig?.firewallPolicy ?? 'BLOCK_ALL'
    const validBlockAllConfigs = ['allow_internet', 'allow_outbound', 'block_all']
    const validAllowAllConfigs = ['block_ssh', 'block_smb', 'block_databases', 'none']

    // Choose default config based on policy, or validate provided config
    let firewallDefaultConfig: string
    if (firewallConfig?.firewallDefaultConfig) {
      // Validate that the provided config matches the policy
      if (firewallPolicy === 'BLOCK_ALL' && !validBlockAllConfigs.includes(firewallConfig.firewallDefaultConfig)) {
        throw new UserInputError(`Invalid default config for BLOCK_ALL policy: ${firewallConfig.firewallDefaultConfig}`)
      }
      if (firewallPolicy === 'ALLOW_ALL' && !validAllowAllConfigs.includes(firewallConfig.firewallDefaultConfig)) {
        throw new UserInputError(`Invalid default config for ALLOW_ALL policy: ${firewallConfig.firewallDefaultConfig}`)
      }
      firewallDefaultConfig = firewallConfig.firewallDefaultConfig
    } else {
      // Use appropriate default based on policy
      firewallDefaultConfig = firewallPolicy === 'BLOCK_ALL' ? 'allow_outbound' : 'none'
    }

    // Create department with ipSubnet and firewall config
    const department = await prisma.department.create({
      data: {
        name: trimmedName,
        ipSubnet,
        firewallPolicy,
        firewallDefaultConfig,
        firewallCustomRules: firewallConfig?.firewallCustomRules ?? null
      }
    })

    // Configure network infrastructure (bridge, dnsmasq, NAT, firewall)
    // If this fails, the department creation should fail
    const firewallRuleService = new FirewallRuleService(prisma)
    const firewallPolicyService = new FirewallPolicyService(prisma, firewallRuleService)
    const firewallValidationService = new FirewallValidationService()
    const infinizationFirewallService = new InfinizationFirewallService(prisma)
    const firewallOrchestrationService = new FirewallOrchestrationService(
      prisma,
      firewallRuleService,
      firewallValidationService,
      infinizationFirewallService
    )

    const networkService = new DepartmentNetworkService(
      prisma,
      firewallRuleService,
      firewallPolicyService,
      firewallOrchestrationService
    )
    try {
      await networkService.configureNetwork(department.id, ipSubnet)
    } catch (networkError) {
      // Network configuration failed - delete the department and throw
      logger.error(`Failed to configure network for department ${department.id}:`, networkError)
      await prisma.department.delete({ where: { id: department.id } })
      const errorMessage = networkError instanceof Error ? networkError.message : String(networkError)
      // Sanitize before exposing: raw service errors embed host paths + command stderr.
      throw new UserInputError(`Failed to configure department network: ${sanitizeErrorForUser(errorMessage)}`)
    }

    // Get updated department with network info
    const updatedDepartment = await prisma.department.findUnique({
      where: { id: department.id }
    })

    if (!updatedDepartment) {
      throw new UserInputError('Department was created but could not be retrieved')
    }

    // Trigger real-time event for department creation
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('departments', 'create', { id: department.id }, user?.id)
      logger.info(`🎯 Triggered real-time event: departments:create for department ${department.id}`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DEPARTMENT_CREATED,
      resourceType: 'department',
      resourceId: updatedDepartment.id,
      resourceName: updatedDepartment.name,
      departmentId: updatedDepartment.id,
      departmentName: updatedDepartment.name,
      summary: `Created department "${updatedDepartment.name}"`,
      metadata: { ipSubnet, firewallPolicy }
    }).catch(() => {})

    return toDepartmentDto(updatedDepartment, 0)
  }

  // Destroy department
  @Mutation(() => DepartmentType)
  @Can('department:delete', { id: (a) => a.id })
  async destroyDepartment (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentType> {
    const { prisma, user } = context
    // Check if deparment exist, if not, error, if yes, dlete it
    const department = await prisma.department.findUnique({
      where: { id }
    })
    if (!department) {
      throw new UserInputError('Department not found')
    }
    // check if there are machines in the department, if yes, error, if no, delete it
    const machines = await prisma.machine.findMany({
      where: { departmentId: id }
    })
    if (machines.length > 0) {
      throw new UserInputError('Cannot delete department with machines')
    }

    // Use cleanup service to properly remove department and associated resources
    const cleanupService = new DepartmentCleanupService(prisma)
    await cleanupService.cleanupDepartment(id)

    // Trigger real-time event for department deletion
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('departments', 'delete', { id }, user?.id)
      logger.info(`🎯 Triggered real-time event: departments:delete for department ${id}`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DEPARTMENT_DELETED,
      resourceType: 'department',
      resourceId: id,
      resourceName: department.name,
      departmentId: id,
      departmentName: department.name,
      summary: `Deleted department "${department.name}"`
    }).catch(() => {})

    return toDepartmentDto(department, 0)
  }

  @Mutation(() => DepartmentType)
  @Can('department:edit', { id: (a) => a.input.id })
  async updateDepartmentName (
    @Arg('input') input: UpdateDepartmentNameInput,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentType> {
    const { prisma, user } = context
    const { id, name } = input

    // Check if department exists
    const department = await prisma.department.findUnique({
      where: { id },
      include: { machines: true }
    })

    if (!department) {
      throw new UserInputError('Department not found')
    }

    // Validate name is not empty
    const trimmedName = name.trim()
    if (!trimmedName) {
      throw new UserInputError('Department name cannot be empty')
    }

    // Check if name is already taken by another department (case insensitive)
    const existingByName = await prisma.department.findFirst({
      where: {
        name: {
          equals: trimmedName,
          mode: 'insensitive'
        },
        id: { not: id } // Exclude the current department
      }
    })

    if (existingByName) {
      throw new UserInputError(`A department with the name "${trimmedName}" already exists`)
    }

    // Check if slug would conflict with another department
    const slug = trimmedName.toLowerCase()
    const existingBySlug = await prisma.department.findFirst({
      where: {
        id: { not: id },
        name: {
          equals: slug,
          mode: 'insensitive'
        }
      }
    })

    if (existingBySlug && existingBySlug.name.toLowerCase() === slug) {
      throw new UserInputError(`A department with the URL "${slug}" already exists`)
    }

    // Update the department name
    const updatedDepartment = await prisma.department.update({
      where: { id },
      data: { name: trimmedName },
      include: { machines: true }
    })

    // Trigger real-time event for department update
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('departments', 'update', { id: updatedDepartment.id }, user?.id)
      logger.info(`🎯 Triggered real-time event: departments:update for department ${updatedDepartment.id}`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DEPARTMENT_UPDATED,
      resourceType: 'department',
      resourceId: updatedDepartment.id,
      resourceName: updatedDepartment.name,
      departmentId: updatedDepartment.id,
      departmentName: updatedDepartment.name,
      summary: `Renamed department "${department.name}" to "${updatedDepartment.name}"`,
      changes: { before: { name: department.name }, after: { name: updatedDepartment.name } }
    }).catch(() => {})

    return toDepartmentDto(updatedDepartment)
  }

  // find deparment by name
  @Query(() => DepartmentType, { nullable: true })
  @Can('department:view')
  async findDepartmentByName (
    @Arg('name') name: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<DepartmentType | null> {
    const { prisma } = ctx
    // Enforce per-department scope so the by-name lookup can't be used to
    // enumerate/read departments the caller has no grant for. Same id-based
    // scope mapping as the `departments` list (no owner column on Department).
    const where = await ctx.scopedWhere!(
      'department:view',
      { name: { equals: name, mode: 'insensitive' } },
      { ownerField: 'id', deptField: 'id' }
    )
    const department = await prisma.department.findFirst({
      where,
      include: { machines: true }
    })
    if (!department) {
      return null
    }
    return toDepartmentDto(department)
  }

  @Mutation(() => DepartmentType)
  @Can('department:edit', { id: (a) => a.input.id })
  async updateDepartmentNetwork (
    @Arg('input') input: UpdateDepartmentNetworkInput,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentType> {
    const { prisma, user } = context
    const { id, dnsServers, ntpServers } = input

    // Check if department exists
    const department = await prisma.department.findUnique({
      where: { id },
      include: { machines: true }
    })

    if (!department) {
      throw new UserInputError('Department not found')
    }

    // Validate DNS servers (IPv4 addresses or hostnames)
    const ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/
    const hostnameRegex = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/

    if (dnsServers !== undefined) {
      if (dnsServers.length === 0) {
        throw new UserInputError('At least one DNS server is required')
      }
      for (const dns of dnsServers) {
        if (!ipv4Regex.test(dns) && !hostnameRegex.test(dns)) {
          throw new UserInputError(`Invalid DNS server: ${dns}. Must be a valid IPv4 address or hostname`)
        }
        // Reject invalid private IPs
        if (dns.startsWith('127.') || dns.startsWith('169.254.')) {
          throw new UserInputError(`Invalid DNS server: ${dns}. Loopback and link-local addresses are not allowed`)
        }
      }
    }

    if (ntpServers !== undefined) {
      for (const ntp of ntpServers) {
        if (!ipv4Regex.test(ntp) && !hostnameRegex.test(ntp)) {
          throw new UserInputError(`Invalid NTP server: ${ntp}. Must be a valid IPv4 address or hostname`)
        }
      }
    }

    // Update department with new DNS/NTP servers
    const updatedDepartment = await prisma.department.update({
      where: { id },
      data: {
        ...(dnsServers !== undefined && { dnsServers }),
        ...(ntpServers !== undefined && { ntpServers })
      },
      include: { machines: true }
    })

    // Restart dnsmasq to apply changes (if department has network configured)
    if (department.bridgeName && department.ipSubnet && department.dnsmasqPid) {
      const networkService = new DepartmentNetworkService(prisma)
      try {
        await networkService.restartDnsmasq(id)
      } catch (networkError) {
        logger.error(`Failed to restart dnsmasq for department ${id}:`, networkError)
        // Don't fail the mutation, just log the error - the new config will be applied on next restart
      }
    }

    // Trigger real-time event for department update
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('departments', 'update', { id: updatedDepartment.id }, user?.id)
      logger.info(`🎯 Triggered real-time event: departments:update for department ${updatedDepartment.id}`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
    }

    return toDepartmentDto(updatedDepartment)
  }

  /**
   * Updates the firewall policy for a department.
   * This includes the policy type, default config, and optional custom rules.
   * If the policy changes and the department has a configured network, the subnet
   * will be restarted to apply the new firewall rules.
   */
  @Mutation(() => DepartmentType)
  @Can('department:manageFirewall', { id: (a) => a.departmentId })
  async updateDepartmentFirewallPolicy (
    @Arg('departmentId', () => String) departmentId: string,
    @Arg('input') input: UpdateDepartmentFirewallPolicyInput,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentType> {
    const { prisma, user } = context
    const { firewallPolicy, firewallDefaultConfig, firewallCustomRules } = input
    const id = departmentId

    // Verify department exists
    const department = await prisma.department.findUnique({
      where: { id },
      include: { machines: true }
    })

    if (!department) {
      throw new UserInputError('Department not found')
    }

    // Validate that the default config is valid for the policy
    const validBlockAllConfigs = ['allow_internet', 'allow_outbound', 'block_all']
    const validAllowAllConfigs = ['block_ssh', 'block_smb', 'block_databases', 'none']

    // Determine the effective default config to use
    let effectiveDefaultConfig: string | undefined = firewallDefaultConfig

    if (firewallDefaultConfig) {
      // Validate explicitly provided config against the new policy
      if (firewallPolicy === 'BLOCK_ALL' && !validBlockAllConfigs.includes(firewallDefaultConfig)) {
        throw new UserInputError(`Invalid default config for BLOCK_ALL policy: ${firewallDefaultConfig}`)
      }
      if (firewallPolicy === 'ALLOW_ALL' && !validAllowAllConfigs.includes(firewallDefaultConfig)) {
        throw new UserInputError(`Invalid default config for ALLOW_ALL policy: ${firewallDefaultConfig}`)
      }
    } else if (department.firewallPolicy !== firewallPolicy) {
      // Policy is changing but no new config provided - check if existing config is compatible
      const existingConfig = department.firewallDefaultConfig
      const existingConfigValid = firewallPolicy === 'BLOCK_ALL'
        ? existingConfig && validBlockAllConfigs.includes(existingConfig)
        : existingConfig && validAllowAllConfigs.includes(existingConfig)

      if (!existingConfigValid) {
        // Existing config is incompatible with new policy - use policy's default
        effectiveDefaultConfig = firewallPolicy === 'BLOCK_ALL' ? 'allow_outbound' : 'none'
        logger.info(`⚠️ Existing config '${existingConfig}' incompatible with ${firewallPolicy}, using default '${effectiveDefaultConfig}'`)
      }
    }

    // Check if policy actually changed
    const policyChanged = department.firewallPolicy !== firewallPolicy ||
                          department.firewallDefaultConfig !== (effectiveDefaultConfig ?? department.firewallDefaultConfig)

    // Update the firewall policy
    const updatedDepartment = await prisma.department.update({
      where: { id },
      data: {
        firewallPolicy,
        ...(effectiveDefaultConfig !== undefined && { firewallDefaultConfig: effectiveDefaultConfig }),
        ...(firewallCustomRules !== undefined && { firewallCustomRules })
      },
      include: { machines: true }
    })

    // Restart the department subnet if policy changed and network is configured
    if (policyChanged && department.bridgeName && department.ipSubnet) {
      logger.info(`🔄 Firewall policy changed for department ${id}. Restarting subnet...`)

      try {
        // Initialize firewall services
        const firewallRuleService = new FirewallRuleService(prisma)
        const firewallPolicyService = new FirewallPolicyService(prisma, firewallRuleService)
        const firewallValidationService = new FirewallValidationService()
        const infinizationFirewallService = new InfinizationFirewallService(prisma)
        const firewallOrchestrationService = new FirewallOrchestrationService(
          prisma,
          firewallRuleService,
          firewallValidationService,
          infinizationFirewallService
        )

        // Create network service with firewall capabilities
        const networkService = new DepartmentNetworkService(
          prisma,
          firewallRuleService,
          firewallPolicyService,
          firewallOrchestrationService
        )

        await networkService.restartDepartmentSubnet(id)
        logger.info(`✅ Subnet restarted successfully for department ${id}`)
      } catch (networkError) {
        logger.error(`❌ Failed to restart subnet for department ${id}:`, networkError)
        // Don't fail the mutation - the policy is saved, network will sync on next restart
        // The user will see the policy change but may need to manually restart VMs
      }
    }

    // Trigger real-time event
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('departments', 'update', { id: updatedDepartment.id }, user?.id)
      logger.info('Triggered real-time event: departments:update for firewall policy change')
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DEPARTMENT_UPDATED,
      resourceType: 'department',
      resourceId: updatedDepartment.id,
      resourceName: updatedDepartment.name,
      departmentId: updatedDepartment.id,
      departmentName: updatedDepartment.name,
      summary: `Updated firewall policy for department "${updatedDepartment.name}"`,
      changes: {
        before: {
          firewallPolicy: department.firewallPolicy,
          firewallDefaultConfig: department.firewallDefaultConfig
        },
        after: {
          firewallPolicy: updatedDepartment.firewallPolicy,
          firewallDefaultConfig: updatedDepartment.firewallDefaultConfig
        }
      }
    }).catch(() => {})

    return toDepartmentDto(updatedDepartment)
  }

  /**
   * Gets comprehensive network diagnostics for a department.
   * Checks bridge, dnsmasq, br_netfilter, and NAT status.
   */
  @Query(() => DepartmentNetworkDiagnosticsType)
  @Can('department:view', { id: (a) => a.departmentId })
  async departmentNetworkDiagnostics (
    @Arg('departmentId') departmentId: string,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentNetworkDiagnosticsType> {
    const { prisma } = context
    const networkService = new DepartmentNetworkService(prisma)

    try {
      return await networkService.diagnoseDepartmentNetwork(departmentId)
    } catch (error) {
      // Log the full raw error server-side; expose only a sanitized message
      // (raw ip/ss/bridge stderr + host paths must not reach the tenant).
      logger.error(`Failed to get network diagnostics for department ${departmentId}:`, error)
      const errorMessage = error instanceof Error ? error.message : String(error)
      throw new UserInputError(`Failed to get network diagnostics: ${sanitizeErrorForUser(errorMessage)}`)
    }
  }

  /**
   * Captures DHCP traffic on a department's bridge for debugging.
   * Returns captured packets with summary statistics.
   */
  @Query(() => DhcpTrafficCaptureType)
  @Can('department:view', { id: (a) => a.departmentId })
  async captureDepartmentDhcpTraffic (
    @Arg('departmentId') departmentId: string,
    @Arg('durationSeconds', () => Int, { defaultValue: 30 }) durationSeconds: number,
    @Ctx() context: InfinibayContext
  ): Promise<DhcpTrafficCaptureType> {
    const { prisma } = context
    // Validate duration
    if (durationSeconds < 5 || durationSeconds > 120) {
      throw new UserInputError('Duration must be between 5 and 120 seconds')
    }

    const networkService = new DepartmentNetworkService(prisma)

    try {
      return await networkService.captureDhcpTraffic(departmentId, durationSeconds)
    } catch (error) {
      // Log the full raw error server-side; expose only a sanitized message
      // (raw tcpdump/command stderr + host paths must not reach the tenant).
      logger.error(`Failed to capture DHCP traffic for department ${departmentId}:`, error)
      const errorMessage = error instanceof Error ? error.message : String(error)
      throw new UserInputError(`Failed to capture DHCP traffic: ${sanitizeErrorForUser(errorMessage)}`)
    }
  }

  // ===========================================================================
  // Department Overview, Quotas, Auto-Sleep & Bulk Actions
  // ===========================================================================

  @Query(() => DepartmentOverviewType)
  @Can('department:view', { id: (a) => a.departmentId })
  async departmentOverview (
    @Arg('departmentId') departmentId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<DepartmentOverviewType> {
    let includeAudit = false
    if (ctx.user) {
      const grants = ctx.permissionGrants ? await ctx.permissionGrants() : undefined
      const { scope, departmentIds } = await resolveAuditScope(ctx.prisma, ctx.user.id, 'audit:view', grants)
      includeAudit = scope === 'ANY' || (scope === 'DEPARTMENT' && departmentIds.includes(departmentId))
    }
    const svc = new DepartmentOverviewService(ctx.prisma)
    return await svc.getOverview(departmentId, { includeAudit })
  }

  @Mutation(() => DepartmentType)
  @Can('department:edit', { id: (a) => a.input.departmentId })
  async updateDepartmentSettings (
    @Arg('input') input: UpdateDepartmentSettingsInput,
    @Ctx() context: InfinibayContext
  ): Promise<DepartmentType> {
    const { prisma, user } = context
    const dept = await prisma.department.findUnique({ where: { id: input.departmentId } })
    if (!dept) throw new UserInputError('Department not found')

    if (input.autoSleepIdleMinutes !== undefined && (input.autoSleepIdleMinutes < 5 || input.autoSleepIdleMinutes > 1440)) {
      throw new UserInputError('Auto-sleep idle timeout must be between 5 and 1440 minutes')
    }

    const updated = await prisma.department.update({
      where: { id: input.departmentId },
      data: {
        ...(input.maxVcpus !== undefined && { maxVcpus: input.maxVcpus }),
        ...(input.maxRamGB !== undefined && { maxRamGB: input.maxRamGB }),
        ...(input.maxVramGB !== undefined && { maxVramGB: input.maxVramGB }),
        ...(input.maxStorageGB !== undefined && { maxStorageGB: input.maxStorageGB }),
        ...(input.maxDesktops !== undefined && { maxDesktops: input.maxDesktops }),
        ...(input.autoSleepEnabled !== undefined && { autoSleepEnabled: input.autoSleepEnabled }),
        ...(input.autoSleepIdleMinutes !== undefined && { autoSleepIdleMinutes: input.autoSleepIdleMinutes })
      },
      include: { machines: true }
    })

    try {
      await getEventManager().dispatchEvent('departments', 'update', { id: updated.id }, user?.id)
    } catch { /* non-fatal */ }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DEPARTMENT_UPDATED,
      resourceType: 'department',
      resourceId: updated.id,
      resourceName: updated.name,
      departmentId: updated.id,
      departmentName: updated.name,
      summary: `Updated settings for department "${updated.name}"`,
      changes: {
        before: {
          maxVcpus: dept.maxVcpus,
          maxRamGB: dept.maxRamGB,
          maxVramGB: dept.maxVramGB,
          maxStorageGB: dept.maxStorageGB,
          maxDesktops: dept.maxDesktops,
          autoSleepEnabled: dept.autoSleepEnabled,
          autoSleepIdleMinutes: dept.autoSleepIdleMinutes
        },
        after: {
          maxVcpus: updated.maxVcpus,
          maxRamGB: updated.maxRamGB,
          maxVramGB: updated.maxVramGB,
          maxStorageGB: updated.maxStorageGB,
          maxDesktops: updated.maxDesktops,
          autoSleepEnabled: updated.autoSleepEnabled,
          autoSleepIdleMinutes: updated.autoSleepIdleMinutes
        }
      }
    }).catch(() => {})

    return toDepartmentDto(updated)
  }

  @Mutation(() => DepartmentActionResultType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async stopIdleDepartmentDesktops (
    @Arg('departmentId') departmentId: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentActionResultType> {
    const svc = new DepartmentOverviewService(prisma)
    return await svc.stopIdleDesktops(departmentId)
  }

  @Mutation(() => DepartmentActionResultType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async bulkDepartmentVmAction (
    @Arg('departmentId') departmentId: string,
    @Arg('machineIds', () => [String]) machineIds: string[],
    @Arg('action') action: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentActionResultType> {
    const normalized = action.toLowerCase()
    if (!['start', 'stop', 'pause', 'snapshot'].includes(normalized)) {
      throw new UserInputError('Action must be start, stop, pause, or snapshot')
    }
    const svc = new DepartmentOverviewService(prisma)
    return await svc.bulkVmAction(departmentId, machineIds, normalized as 'start' | 'stop' | 'pause' | 'snapshot')
  }

  // ===========================================================================
  // Advanced Department Networking (Policies, WireGuard VPN, DHCP Pinning, Port Fwd)
  // ===========================================================================

  @Query(() => DepartmentNetworkConfigType)
  @Can('department:view', { id: (a) => a.departmentId })
  async departmentNetworkConfig (
    @Arg('departmentId') departmentId: string,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.getNetworkConfig(departmentId)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async updateDepartmentNetworkPolicies (
    @Arg('departmentId') departmentId: string,
    @Arg('input') input: UpdateDepartmentNetworkPoliciesInput,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.updateNetworkPolicies(departmentId, input)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async toggleDepartmentVpn (
    @Arg('departmentId') departmentId: string,
    @Arg('enabled') enabled: boolean,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.toggleVpn(departmentId, enabled)
  }

  @Mutation(() => AddDepartmentVpnPeerResultType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async addDepartmentVpnPeer (
    @Arg('departmentId') departmentId: string,
    @Arg('name') name: string,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<AddDepartmentVpnPeerResultType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.addVpnPeer(departmentId, name)
  }

  @Mutation(() => Boolean)
  @Can('department:edit')
  async removeDepartmentVpnPeer (
    @Arg('peerId') peerId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<boolean> {
    const peer = await ctx.prisma.departmentVpnPeer.findUnique({ where: { id: peerId }, select: { departmentId: true } })
    if (!peer) throw new UserInputError('VPN device not found')
    if (ctx.assertCan) await ctx.assertCan('department:edit', { departmentId: peer.departmentId })
    const svc = new DepartmentAdvancedNetworkService(ctx.prisma)
    return await svc.removeVpnPeer(peerId)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async pinDepartmentDhcpLease (
    @Arg('departmentId', () => String) departmentId: string,
    @Arg('macAddress', () => String) macAddress: string,
    @Arg('ipAddress', () => String) ipAddress: string,
    @Arg('hostname', () => String, { nullable: true }) hostname: string | undefined,
    @Arg('machineId', () => String, { nullable: true }) machineId: string | undefined,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.pinDhcpLease(departmentId, macAddress, ipAddress, hostname, machineId)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit')
  async unpinDepartmentDhcpLease (
    @Arg('reservationId') reservationId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const res = await ctx.prisma.departmentDhcpReservation.findUnique({ where: { id: reservationId }, select: { departmentId: true } })
    if (!res) throw new UserInputError('DHCP reservation not found')
    if (ctx.assertCan) await ctx.assertCan('department:edit', { departmentId: res.departmentId })
    const requestHost = hostFromHeader(ctx.req?.headers['x-forwarded-host'] ?? ctx.req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(ctx.prisma, requestHost)
    return await svc.unpinDhcpLease(reservationId)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async addDepartmentPortForward (
    @Arg('departmentId') departmentId: string,
    @Arg('input') input: AddDepartmentPortForwardInput,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.addPortForward(departmentId, input)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit')
  async removeDepartmentPortForward (
    @Arg('id') id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const pf = await ctx.prisma.departmentPortForward.findUnique({ where: { id }, select: { departmentId: true } })
    if (!pf) throw new UserInputError('Port forward rule not found')
    if (ctx.assertCan) await ctx.assertCan('department:edit', { departmentId: pf.departmentId })
    const requestHost = hostFromHeader(ctx.req?.headers['x-forwarded-host'] ?? ctx.req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(ctx.prisma, requestHost)
    return await svc.removePortForward(id)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async addDepartmentNetworkFilter (
    @Arg('departmentId') departmentId: string,
    @Arg('input') input: AddDepartmentNetworkFilterInput,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.addNetworkFilter(departmentId, input)
  }

  @Mutation(() => BulkImportNetworkFiltersResultType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async bulkImportDepartmentNetworkFilters (
    @Arg('departmentId') departmentId: string,
    @Arg('input') input: BulkImportDepartmentNetworkFiltersInput,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<BulkImportNetworkFiltersResultType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.bulkImportNetworkFilters(departmentId, input)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async updateDepartmentNetworkFilter (
    @Arg('departmentId') departmentId: string,
    @Arg('id') id: string,
    @Arg('input') input: UpdateDepartmentNetworkFilterInput,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.updateNetworkFilter(departmentId, id, input)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async removeDepartmentNetworkFilter (
    @Arg('departmentId') departmentId: string,
    @Arg('id') id: string,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.removeNetworkFilter(departmentId, id)
  }

  @Mutation(() => DepartmentNetworkConfigType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async clearDepartmentNetworkFilters (
    @Arg('departmentId') departmentId: string,
    @Arg('category', () => String, { nullable: true }) category: string | undefined,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<DepartmentNetworkConfigType> {
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    const svc = new DepartmentAdvancedNetworkService(prisma, requestHost)
    return await svc.clearNetworkFilters(departmentId, category)
  }

  // ===========================================================================
  // Department Shared Storage
  // ===========================================================================

  @Query(() => DepartmentSharedStorageType)
  @Can('department:view', { id: (a) => a.departmentId })
  async departmentSharedStorage (
    @Arg('departmentId') departmentId: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentSharedStorageType> {
    const svc = new DepartmentSharedStorageService(prisma)
    return await svc.getSharedStorage(departmentId)
  }

  @Mutation(() => DepartmentSharedStorageType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async updateDepartmentSharedStorage (
    @Arg('departmentId') departmentId: string,
    @Arg('input') input: UpdateDepartmentSharedStorageInput,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentSharedStorageType> {
    const svc = new DepartmentSharedStorageService(prisma)
    return await svc.updateSharedStorage(departmentId, input)
  }

  @Mutation(() => DepartmentSharedStorageType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async createDepartmentSharedFolder (
    @Arg('departmentId') departmentId: string,
    @Arg('name') name: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentSharedStorageType> {
    const svc = new DepartmentSharedStorageService(prisma)
    return await svc.createFolder(departmentId, name)
  }

  @Mutation(() => DepartmentSharedStorageType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async uploadDepartmentSharedFile (
    @Arg('departmentId') departmentId: string,
    @Arg('fileName') fileName: string,
    @Arg('contentBase64') contentBase64: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentSharedStorageType> {
    const svc = new DepartmentSharedStorageService(prisma)
    return await svc.uploadFile(departmentId, fileName, contentBase64)
  }

  @Mutation(() => DepartmentSharedStorageType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async deleteDepartmentSharedEntry (
    @Arg('departmentId') departmentId: string,
    @Arg('name') name: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<DepartmentSharedStorageType> {
    const svc = new DepartmentSharedStorageService(prisma)
    return await svc.deleteEntry(departmentId, name)
  }

  @Mutation(() => MountDepartmentSharedStorageResultType)
  @Can('department:edit', { id: (a) => a.departmentId })
  async mountDepartmentSharedStorage (
    @Arg('departmentId') departmentId: string,
    @Ctx() { prisma }: InfinibayContext
  ): Promise<MountDepartmentSharedStorageResultType> {
    const svc = new DepartmentSharedStorageService(prisma)
    return await svc.mountOnRunningLinuxVMs(departmentId)
  }

  /**
   * Finds the next available subnet for a new department.
   * Uses pattern 10.10.X.0/24 where X starts at 1 and increments.
   * Finds gaps in existing subnets to reuse freed numbers.
   */
  private async getNextAvailableSubnet (prisma: PrismaClient): Promise<string> {
    // Get all existing subnets
    const departments = await prisma.department.findMany({
      where: { ipSubnet: { not: null } },
      select: { ipSubnet: true }
    })

    // Extract the third octet from each subnet (10.10.X.0/24)
    const usedOctets = new Set<number>()
    for (const dept of departments) {
      if (dept.ipSubnet) {
        const match = dept.ipSubnet.match(/^10\.10\.(\d+)\.0\/24$/)
        if (match && match[1]) {
          usedOctets.add(parseInt(match[1], 10))
        }
      }
    }

    // Find the first available octet starting from 1
    // Max is 254 (10.10.254.0/24)
    for (let octet = 1; octet <= 254; octet++) {
      if (!usedOctets.has(octet)) {
        return `10.10.${octet}.0/24`
      }
    }

    throw new UserInputError('No available subnets remaining. Maximum of 254 departments reached.')
  }
}
