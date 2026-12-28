import logger from '@main/logger'
import { Arg, Ctx, ID, Mutation, Query, Resolver } from 'type-graphql'
import { UserInputError } from '@utils/errors'

import { getEventManager } from '@services/EventManager'
import { InfinibayContext } from '@utils/context'
import { Can } from '@main/permissions'
import { AUDIT_ACTIONS } from '@main/audit'

import { FirewallOrchestrationService } from '@services/firewall/FirewallOrchestrationService'
import { FirewallRuleService } from '@services/firewall/FirewallRuleService'
import { FirewallValidationService } from '@services/firewall/FirewallValidationService'
import { InfinizationFirewallService } from '@services/firewall/InfinizationFirewallService'

import { FirewallRule, RuleSetType } from '@prisma/client'

import { CreateFirewallRuleInput, UpdateFirewallRuleInput } from './inputs'
import {
  CleanupResultType,
  ConflictType,
  EffectiveRuleSetType,
  FirewallRuleSetType,
  FirewallRuleType,
  FlushResultType,
  NftablesChainInfoType,
  SyncResultType,
  ValidationResultType
} from './types'

const debug = logger.child({ module: 'resolver:firewall' })

@Resolver()
export class FirewallResolver {
  // Helper to convert service validation result to GraphQL type
  private convertValidationResult (serviceResult: import('@services/firewall/FirewallValidationService').ValidationResult): ValidationResultType {
    return {
      isValid: serviceResult.isValid,
      warnings: serviceResult.warnings,
      conflicts: serviceResult.conflicts.map(c => ({
        type: c.type as unknown as ConflictType,
        message: c.message,
        affectedRules: c.affectedRules as FirewallRuleType[]
      }))
    }
  }

  // Helper to create a temporary FirewallRule object from input for validation
  private createTempRuleFromInput (input: CreateFirewallRuleInput, ruleSetId: string): FirewallRule {
    return {
      id: 'temp',
      ruleSetId,
      name: input.name,
      description: input.description ?? null,
      action: input.action,
      direction: input.direction,
      priority: input.priority,
      protocol: input.protocol ?? 'all',
      srcPortStart: input.srcPortStart ?? null,
      srcPortEnd: input.srcPortEnd ?? null,
      dstPortStart: input.dstPortStart ?? null,
      dstPortEnd: input.dstPortEnd ?? null,
      srcIpAddr: input.srcIpAddr ?? null,
      srcIpMask: input.srcIpMask ?? null,
      dstIpAddr: input.dstIpAddr ?? null,
      dstIpMask: input.dstIpMask ?? null,
      connectionState: input.connectionState ?? null,
      overridesDept: input.overridesDept ?? false,
      createdAt: new Date(),
      updatedAt: new Date()
    } as FirewallRule
  }

  /**
   * Overlays the defined fields of an UpdateFirewallRuleInput onto an existing rule,
   * producing the rule as it WOULD be after the update — used to validate updates
   * before they are persisted (fields left undefined keep their current value).
   */
  private mergeRuleWithUpdate (existing: FirewallRule, input: UpdateFirewallRuleInput): FirewallRule {
    const merged: FirewallRule = { ...existing }
    const fields: Array<keyof UpdateFirewallRuleInput & keyof FirewallRule> = [
      'name', 'description', 'action', 'direction', 'priority', 'protocol',
      'srcPortStart', 'srcPortEnd', 'dstPortStart', 'dstPortEnd',
      'srcIpAddr', 'srcIpMask', 'dstIpAddr', 'dstIpMask', 'connectionState', 'overridesDept'
    ]
    for (const field of fields) {
      const value = (input as Record<string, unknown>)[field]
      if (value !== undefined) {
        (merged as Record<string, unknown>)[field] = value
      }
    }
    return merged
  }

  // Initialize services
  private async getServices (ctx: InfinibayContext) {
    const ruleService = new FirewallRuleService(ctx.prisma)
    const validationService = new FirewallValidationService()
    const infinizationService = new InfinizationFirewallService(ctx.prisma)
    await infinizationService.initialize()
    const orchestrationService = new FirewallOrchestrationService(
      ctx.prisma,
      ruleService,
      validationService,
      infinizationService
    )

    return { ruleService, validationService, infinizationService, orchestrationService }
  }

  // ============================================================================
  // QUERIES
  // ============================================================================

  @Query(() => FirewallRuleSetType, { nullable: true })
  @Can('department:manageFirewall', { id: (a) => a.departmentId, scopeVia: 'department' })
  async getDepartmentFirewallRules (
    @Arg('departmentId', () => ID) departmentId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<FirewallRuleSetType | null> {
    const { ruleService } = await this.getServices(ctx)

    const ruleSet = await ruleService.getRuleSetByEntity(RuleSetType.DEPARTMENT, departmentId)

    if (!ruleSet) {
      return null
    }

    return ruleSet as FirewallRuleSetType
  }

  @Query(() => FirewallRuleSetType, { nullable: true })
  @Can('firewallRule:view', { id: (a) => a.vmId, scopeVia: 'vm' })
  async getVMFirewallRules (
    @Arg('vmId', () => ID) vmId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<FirewallRuleSetType | null> {
    const { ruleService } = await this.getServices(ctx)

    const ruleSet = await ruleService.getRuleSetByEntity(RuleSetType.VM, vmId)

    if (!ruleSet) {
      return null
    }

    return ruleSet as FirewallRuleSetType
  }

  @Query(() => EffectiveRuleSetType)
  @Can('firewallRule:view', { id: (a) => a.vmId, scopeVia: 'vm' })
  async getEffectiveFirewallRules (
    @Arg('vmId', () => ID) vmId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<EffectiveRuleSetType> {
    const { orchestrationService, validationService } = await this.getServices(ctx)

    // Get VM with department and rule sets
    const vm = await ctx.prisma.machine.findUnique({
      where: { id: vmId },
      include: {
        department: {
          include: {
            firewallRuleSet: {
              include: { rules: true }
            }
          }
        },
        firewallRuleSet: {
          include: { rules: true }
        }
      }
    })

    if (!vm) {
      throw new UserInputError('VM not found')
    }

    const deptRules = vm.department?.firewallRuleSet?.rules || []
    const vmRules = vm.firewallRuleSet?.rules || []

    // Get effective rules
    const effectiveRules = await orchestrationService.getEffectiveRules(vmId)

    // Validate for conflicts
    const validation = await validationService.validateRuleConflicts(effectiveRules)
    const convertedValidation = this.convertValidationResult(validation)

    return {
      vmId,
      departmentRules: deptRules as FirewallRuleType[],
      vmRules: vmRules as FirewallRuleType[],
      effectiveRules: effectiveRules as FirewallRuleType[],
      conflicts: convertedValidation.conflicts
    }
  }

  @Query(() => ValidationResultType)
  @Can('firewallRule:view')
  async validateFirewallRule (
    @Arg('input') input: CreateFirewallRuleInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ValidationResultType> {
    const { validationService } = await this.getServices(ctx)

    // Create a temporary rule object for validation
    const tempRule = {
      ...input,
      id: 'temp',
      ruleSetId: 'temp',
      createdAt: new Date(),
      updatedAt: new Date(),
      overridesDept: input.overridesDept ?? false,
      protocol: input.protocol ?? 'all',
      description: input.description ?? null,
      srcPortStart: input.srcPortStart ?? null,
      srcPortEnd: input.srcPortEnd ?? null,
      dstPortStart: input.dstPortStart ?? null,
      dstPortEnd: input.dstPortEnd ?? null,
      srcIpAddr: input.srcIpAddr ?? null,
      srcIpMask: input.srcIpMask ?? null,
      dstIpAddr: input.dstIpAddr ?? null,
      dstIpMask: input.dstIpMask ?? null,
      connectionState: input.connectionState ?? null
    } as FirewallRule

    const validation = await validationService.validateRuleConflicts([tempRule])

    return this.convertValidationResult(validation)
  }

  @Query(() => [NftablesChainInfoType])
  // Fleet-wide diagnostic: listVMChains() enumerates EVERY VM's nft chain across the
  // whole deployment (unscoped machine scan). Require the verb at ANY scope so an
  // OWN/DEPARTMENT grant no longer leaks the full cross-tenant VM inventory — matching
  // the sibling fleet ops syncFirewallToLibvirt / cleanupInfinibayFirewall.
  @Can('firewallRule:view', { minScope: 'ANY' })
  async listInfinibayFilters (
    @Ctx() ctx: InfinibayContext
  ): Promise<NftablesChainInfoType[]> {
    const { infinizationService } = await this.getServices(ctx)

    const vmChains = await infinizationService.listVMChains()

    return vmChains.map(chain => ({
      chainName: chain.chainName,
      vmId: chain.vmId,
      // Deprecated fields for backward compatibility
      name: chain.chainName,
      uuid: chain.vmId
    }))
  }

  // ============================================================================
  // MUTATIONS
  // ============================================================================

  @Mutation(() => FirewallRuleType)
  @Can('department:manageFirewall', { id: (a) => a.departmentId, scopeVia: 'department' })
  async createDepartmentFirewallRule (
    @Arg('departmentId', () => ID) departmentId: string,
    @Arg('input') input: CreateFirewallRuleInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<FirewallRuleType> {
    const { ruleService, validationService, orchestrationService } = await this.getServices(ctx)

    // Check if department exists
    const department = await ctx.prisma.department.findUnique({
      where: { id: departmentId },
      include: {
        firewallRuleSet: {
          include: { rules: true }
        }
      }
    })

    if (!department) {
      throw new UserInputError('Department not found')
    }

    // Create rule set if it doesn't exist
    let ruleSet = department.firewallRuleSet
    if (!ruleSet) {
      const internalName = `department_${departmentId.substring(0, 8)}`
      ruleSet = await ruleService.createRuleSet(
        RuleSetType.DEPARTMENT,
        departmentId,
        `Firewall rules for ${department.name}`,
        internalName
      )

      // Link rule set to department
      await ctx.prisma.department.update({
        where: { id: departmentId },
        data: { firewallRuleSetId: ruleSet.id }
      })
    }

    // VM rules cannot use overridesDept in department context
    if (input.overridesDept) {
      throw new UserInputError('overridesDept can only be used for VM rules')
    }

    // Validate input before creating the rule
    const tempRule = this.createTempRuleFromInput(input, ruleSet.id)
    const inputValidation = await validationService.validateRuleInput(tempRule)

    if (!inputValidation.isValid) {
      throw new UserInputError(inputValidation.warnings.join('; '))
    }

    // Get existing department rules to validate with new rule
    const existingDeptRules = department.firewallRuleSet?.rules || []
    const allDeptRules = [...existingDeptRules, tempRule]

    // Validate department rules for conflicts and overlaps
    const deptValidation = await validationService.validateRuleConflicts(allDeptRules)

    if (!deptValidation.isValid) {
      const errorMessages = deptValidation.conflicts.map(c => c.message)
      throw new UserInputError(errorMessages.join(' '))
    }

    // Create the rule
    const rule = await ruleService.createRule(ruleSet.id, input)

    debug.info(`Created department rule ${rule.id} for department ${departmentId}`)

    // Emit real-time event
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('firewall', 'create', {
        id: rule.id,
        ruleSet: { entityType: ruleSet.entityType, entityId: ruleSet.entityId }
      }, ctx.user?.id)
    } catch (err) {
      debug.error(`Failed to emit firewall event: ${err}`)
    }

    await ctx.audit?.record({
      action: AUDIT_ACTIONS.FIREWALL_RULE_CREATED,
      resourceType: 'firewall_rule',
      resourceId: rule.id,
      resourceName: rule.name,
      departmentId,
      departmentName: department.name,
      summary: `Created firewall rule "${rule.name}" for department "${department.name}"`,
      metadata: { action: rule.action, direction: rule.direction, protocol: rule.protocol, priority: rule.priority }
    }).catch(() => {})

    // Apply rules to all VMs in the department
    try {
      await orchestrationService.applyDepartmentRules(departmentId)
      debug.info(`Applied department rules to all VMs in department ${departmentId}`)
    } catch (err) {
      debug.error(`Failed to apply department rules: ${err}`)
      // Don't fail the mutation, just log the error
    }

    return rule as FirewallRuleType
  }

  @Mutation(() => FirewallRuleType)
  @Can('firewallRule:create', { id: (a) => a.vmId, scopeVia: 'vm' })
  async createVMFirewallRule (
    @Arg('vmId', () => ID) vmId: string,
    @Arg('input') input: CreateFirewallRuleInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<FirewallRuleType> {
    const { ruleService, validationService, orchestrationService } = await this.getServices(ctx)

    // Check if VM exists
    const vm = await ctx.prisma.machine.findUnique({
      where: { id: vmId },
      include: {
        firewallRuleSet: {
          include: { rules: true }
        }
      }
    })

    if (!vm) {
      throw new UserInputError('VM not found')
    }

    // Create rule set if it doesn't exist
    let ruleSet = vm.firewallRuleSet
    if (!ruleSet) {
      const internalName = `vm_${vmId.substring(0, 8)}`
      ruleSet = await ruleService.createRuleSet(
        RuleSetType.VM,
        vmId,
        `Firewall rules for ${vm.name}`,
        internalName
      )

      // Link rule set to VM
      await ctx.prisma.machine.update({
        where: { id: vmId },
        data: { firewallRuleSetId: ruleSet.id }
      })
    }

    // Validate input before creating the rule
    const tempRule = this.createTempRuleFromInput(input, ruleSet.id)
    const inputValidation = await validationService.validateRuleInput(tempRule)

    if (!inputValidation.isValid) {
      throw new UserInputError(inputValidation.warnings.join('; '))
    }

    // Get existing VM rules to build effective rules with new rule
    const existingVMRules = vm.firewallRuleSet?.rules || []

    // Get department rules
    const deptRules = vm.departmentId
      ? await ctx.prisma.firewallRule.findMany({
        where: {
          ruleSet: {
            entityType: 'DEPARTMENT',
            entityId: vm.departmentId
          }
        }
      })
      : []

    // Build effective rules including the new rule. When the new VM rule sets overridesDept=true,
    // exclude department rules with matching protocol/direction from conflict checks so overriding
    // a department rule works as advertised by the UI's "Override & retry" flow.
    const filteredDeptRules = tempRule.overridesDept
      ? deptRules.filter(dr => !(dr.protocol === tempRule.protocol && (dr.direction === tempRule.direction || String(dr.direction) === 'INOUT' || String(tempRule.direction) === 'INOUT')))
      : deptRules
    const effectiveRules = [...filteredDeptRules, ...existingVMRules, tempRule]

    // Validate effective rules for conflicts and overlaps
    const effectiveValidation = await validationService.validateRuleConflicts(effectiveRules)

    if (!effectiveValidation.isValid) {
      const errorMessages = effectiveValidation.conflicts.map(c => c.message)
      throw new UserInputError(errorMessages.join(' '))
    }

    // Create the rule
    const rule = await ruleService.createRule(ruleSet.id, input)

    debug.info(`Created VM rule ${rule.id} for VM ${vmId}`)

    // Emit real-time event
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('firewall', 'create', {
        id: rule.id,
        ruleSet: { entityType: ruleSet.entityType, entityId: ruleSet.entityId }
      }, ctx.user?.id)
    } catch (err) {
      debug.error(`Failed to emit firewall event: ${err}`)
    }

    await ctx.audit?.record({
      action: AUDIT_ACTIONS.FIREWALL_RULE_CREATED,
      resourceType: 'firewall_rule',
      resourceId: rule.id,
      resourceName: rule.name,
      departmentId: vm.departmentId ?? null,
      summary: `Created firewall rule "${rule.name}" for VM "${vm.name}"`,
      metadata: { vmId, vmName: vm.name, action: rule.action, direction: rule.direction, protocol: rule.protocol, priority: rule.priority }
    }).catch(() => {})

    // Apply rules to the VM
    try {
      await orchestrationService.applyVMRules(vmId)
      debug.info(`Applied rules to VM ${vmId}`)
    } catch (err) {
      debug.error(`Failed to apply VM rules: ${err}`)
      // Don't fail the mutation, just log the error
    }

    return rule as FirewallRuleType
  }

  @Mutation(() => FirewallRuleType)
  @Can('firewallRule:edit', { id: (a) => a.ruleId, scopeVia: 'firewallRule' })
  async updateFirewallRule (
    @Arg('ruleId', () => ID) ruleId: string,
    @Arg('input') input: UpdateFirewallRuleInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<FirewallRuleType> {
    const { ruleService, validationService, orchestrationService } = await this.getServices(ctx)

    // Get existing rule to find associated VM/Department (and sibling rules for conflict checks)
    const existingRule = await ctx.prisma.firewallRule.findUnique({
      where: { id: ruleId },
      include: {
        ruleSet: { include: { rules: true } }
      }
    })

    if (!existingRule) {
      throw new UserInputError('Rule not found')
    }

    // Validate the UPDATE the same way create is validated. Previously updates
    // skipped validation entirely, so a valid rule could be mutated into an
    // out-of-range port / invalid IP / unsupported protocol that then failed (and
    // was swallowed) at apply time, drifting the DB from the kernel.
    const mergedRule = this.mergeRuleWithUpdate(existingRule, input)

    const inputValidation = await validationService.validateRuleInput(mergedRule)
    if (!inputValidation.isValid) {
      throw new UserInputError(inputValidation.warnings.join('; '))
    }

    const siblingRules = existingRule.ruleSet.rules.filter(r => r.id !== ruleId)
    const conflictValidation = await validationService.validateRuleConflicts([...siblingRules, mergedRule])
    if (!conflictValidation.isValid) {
      throw new UserInputError(conflictValidation.conflicts.map(c => c.message).join(' '))
    }

    // Update the rule
    const rule = await ruleService.updateRule(ruleId, input)

    debug.info(`Updated rule ${ruleId}`)

    // Emit real-time event
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('firewall', 'update', {
        id: rule.id,
        ruleSet: { entityType: existingRule.ruleSet.entityType, entityId: existingRule.ruleSet.entityId }
      }, ctx.user?.id)
    } catch (err) {
      debug.error(`Failed to emit firewall event: ${err}`)
    }

    await ctx.audit?.record({
      action: AUDIT_ACTIONS.FIREWALL_RULE_UPDATED,
      resourceType: 'firewall_rule',
      resourceId: rule.id,
      resourceName: rule.name,
      departmentId: existingRule.ruleSet.entityType === RuleSetType.DEPARTMENT ? existingRule.ruleSet.entityId : null,
      summary: `Updated firewall rule "${rule.name}"`,
      changes: {
        before: {
          name: existingRule.name,
          action: existingRule.action,
          direction: existingRule.direction,
          priority: existingRule.priority,
          protocol: existingRule.protocol
        },
        after: {
          name: rule.name,
          action: rule.action,
          direction: rule.direction,
          priority: rule.priority,
          protocol: rule.protocol
        }
      }
    }).catch(() => {})

    // Re-apply rules to affected entities
    try {
      if (existingRule.ruleSet.entityType === RuleSetType.DEPARTMENT) {
        await orchestrationService.applyDepartmentRules(existingRule.ruleSet.entityId)
      } else {
        await orchestrationService.applyVMRules(existingRule.ruleSet.entityId)
      }
      debug.info('Re-applied rules after update')
    } catch (err) {
      debug.error('Failed to re-apply rules:', String(err))
    }

    return rule as FirewallRuleType
  }

  @Mutation(() => Boolean)
  @Can('firewallRule:delete', { id: (a) => a.ruleId, scopeVia: 'firewallRule' })
  async deleteFirewallRule (
    @Arg('ruleId', () => ID) ruleId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<boolean> {
    const { ruleService, orchestrationService } = await this.getServices(ctx)

    // Get existing rule to find associated VM/Department
    const existingRule = await ctx.prisma.firewallRule.findUnique({
      where: { id: ruleId },
      include: {
        ruleSet: true
      }
    })

    if (!existingRule) {
      throw new UserInputError('Rule not found')
    }

    // Delete the rule
    await ruleService.deleteRule(ruleId)

    debug.info(`Deleted rule ${ruleId}`)

    // Emit real-time event
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('firewall', 'delete', {
        id: existingRule.id,
        ruleSet: { entityType: existingRule.ruleSet.entityType, entityId: existingRule.ruleSet.entityId }
      }, ctx.user?.id)
    } catch (err) {
      debug.error(`Failed to emit firewall event: ${err}`)
    }

    await ctx.audit?.record({
      action: AUDIT_ACTIONS.FIREWALL_RULE_DELETED,
      resourceType: 'firewall_rule',
      resourceId: existingRule.id,
      resourceName: existingRule.name,
      departmentId: existingRule.ruleSet.entityType === RuleSetType.DEPARTMENT ? existingRule.ruleSet.entityId : null,
      summary: `Deleted firewall rule "${existingRule.name}"`
    }).catch(() => {})

    // Re-apply rules to affected entities
    try {
      if (existingRule.ruleSet.entityType === RuleSetType.DEPARTMENT) {
        await orchestrationService.applyDepartmentRules(existingRule.ruleSet.entityId)
      } else {
        await orchestrationService.applyVMRules(existingRule.ruleSet.entityId)
      }
      debug.info('Re-applied rules after deletion')
    } catch (err) {
      debug.error('Failed to re-apply rules:', String(err))
    }

    return true
  }

  @Mutation(() => FlushResultType)
  @Can('firewallRule:apply', { id: (a) => a.vmId, scopeVia: 'vm' })
  async flushFirewallRules (
    @Arg('vmId', () => ID) vmId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<FlushResultType> {
    const { orchestrationService } = await this.getServices(ctx)

    const result = await orchestrationService.applyVMRules(vmId)

    return {
      success: result.success,
      vmId,
      rulesApplied: result.rulesApplied,
      chainName: result.chainName,
      // Deprecated field for backward compatibility
      libvirtFilterName: result.chainName,
      timestamp: new Date()
    }
  }

  @Mutation(() => SyncResultType)
  @Can('firewallRule:apply', { minScope: 'ANY' })
  async syncFirewallToLibvirt (
    @Ctx() ctx: InfinibayContext
  ): Promise<SyncResultType> {
    const { orchestrationService } = await this.getServices(ctx)

    const result = await orchestrationService.syncAllToNftables()

    // Note: nftables always replaces chains, so there's no distinction between
    // "create" and "update". Both fields reflect the count of VMs successfully synced.
    return {
      success: result.success,
      filtersCreated: result.vmsUpdated,
      filtersUpdated: result.vmsUpdated,
      vmsUpdated: result.vmsUpdated,
      errors: result.errors
    }
  }

  @Mutation(() => CleanupResultType)
  @Can('firewallRule:delete', { minScope: 'ANY' })
  async cleanupInfinibayFirewall (
    @Ctx() ctx: InfinibayContext
  ): Promise<CleanupResultType> {
    const { infinizationService } = await this.getServices(ctx)

    const vmChains = await infinizationService.listVMChains()

    const removed: string[] = []
    let hadErrors = false
    for (const chain of vmChains) {
      try {
        // Remove by chain name — the chain name is a non-invertible hash of the
        // vmId, so removing "by vmId" would re-derive and target the wrong chain.
        await infinizationService.removeVMChainByName(chain.chainName)
        removed.push(chain.chainName)
      } catch (error) {
        hadErrors = true
        debug.error(`Failed to remove chain ${chain.chainName}: ${error}`)
      }
    }

    return {
      success: !hadErrors,
      filtersRemoved: removed.length,
      filterNames: removed
    }
  }
}
