import { Arg, Ctx, ID, Mutation, Query, Resolver } from 'type-graphql'
import { GraphQLError } from 'graphql'
import { GraphQLJSONObject } from 'graphql-type-json'
import { Disk, Node, Prisma, PrismaClient } from '@prisma/client'

import { InfinibayContext } from '@utils/context'
import { UserInputError } from '@utils/errors'
import { NodeDrainResultType, NodeInventorySummary, NodeType, PendingNodeType } from './type'
import { Can } from '@main/permissions'
import { calculateNodeCapacity, nodeHealth } from '../../../services/node/NodeCapacity'
import { ClusterCA } from '../../../services/node/ClusterCA'
import { NodeEnrollmentService } from '../../../services/node/NodeEnrollmentService'
import { NodeDrainService, type NodeDrainResult } from '../../../services/node/NodeDrainService'
import { emitNodesChanged } from '../../../services/NodesEventManager'

type NodeWithDisks = Node & { disks: Disk[] }

const HEALTHY_DISK_STATUSES = new Set(['healthy', 'online', 'ok', 'ready'])

type NodeWithInventory = NodeWithDisks & {
  machines?: Array<{
    status?: string
    cpuCores: number
    ramGB: number
    diskSizeGB: number
    haStranded?: boolean
    gpuPciAddress?: string | null
  }>
  gatewayForDepartments?: Array<{ name: string }>
}

function deriveGpuCount (labels: unknown, machines?: Array<{ gpuPciAddress?: string | null }>): number {
  if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
    const rec = labels as Record<string, unknown>
    if (typeof rec.gpuCount === 'number' && Number.isFinite(rec.gpuCount) && rec.gpuCount >= 0) {
      return Math.floor(rec.gpuCount)
    }
    if (rec.gpu === true || rec.gpu === 'true') {
      return 1
    }
  }
  const uniqueGpus = new Set(
    (machines ?? [])
      .map(m => m.gpuPciAddress)
      .filter((addr): addr is string => typeof addr === 'string' && addr.length > 0)
  )
  return uniqueGpus.size
}

const NODE_INVENTORY_INCLUDE = {
  disks: true,
  gatewayForDepartments: {
    select: { name: true }
  },
  machines: {
    select: {
      status: true,
      cpuCores: true,
      ramGB: true,
      diskSizeGB: true,
      haStranded: true,
      gpuPciAddress: true
    }
  }
} as const

function toGraphql (node: NodeWithInventory, now = new Date()): NodeType {
  const disks = node.disks ?? []
  const machines = node.machines ?? []
  const gatewayDepartmentNames = (node.gatewayForDepartments ?? []).map(d => d.name)
  const labels = (node.labels && typeof node.labels === 'object' && !Array.isArray(node.labels))
    ? (node.labels as Record<string, unknown>)
    : null
  const capacity = calculateNodeCapacity({
    cores: node.cores,
    ram: node.ram,
    updatedAt: node.updatedAt,
    lastHeartbeat: node.lastHeartbeat,
    maintenanceMode: node.maintenanceMode,
    machines
  }, now)
  return {
    id: node.id,
    name: node.name,
    role: node.role,
    status: node.status,
    address: node.address,
    fingerprint: node.fingerprint,
    currentRaid: node.currentRaid,
    nextRaid: node.nextRaid,
    cpuFlags: node.cpuFlags,
    ram: node.ram,
    cores: node.cores,
    maintenanceMode: node.maintenanceMode,
    health: nodeHealth(node.lastHeartbeat ?? node.updatedAt, now),
    diskCount: disks.length,
    healthyDiskCount: disks.filter(disk => HEALTHY_DISK_STATUSES.has(disk.status.toLowerCase())).length,
    availableCores: capacity.availableCores,
    availableRamGB: capacity.availableRamGB,
    machineCount: machines.length,
    runningMachineCount: machines.filter(machine => machine.status === 'running').length,
    haFencingMode: node.haFencingMode ?? 'manual',
    isGateway: gatewayDepartmentNames.length > 0,
    gatewayDepartmentNames,
    strandedMachineCount: machines.filter(machine => machine.haStranded === true).length,
    gpuCount: deriveGpuCount(labels, machines),
    drained: machines.length === 0,
    labels,
    leaseExpiresAt: node.leaseExpiresAt ?? null,
    fencedAt: node.fencedAt ?? null,
    lastHeartbeat: node.lastHeartbeat ?? null,
    bmcSystemId: node.bmcSystemId ?? null,
    bmcInsecureSkipVerify: node.bmcInsecureSkipVerify === true,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    disks
  }
}

@Resolver(() => NodeType)
export class NodeResolver {
  @Query(() => [NodeType])
  @Can('node:view')
  async nodes (@Ctx() context: InfinibayContext): Promise<NodeType[]> {
    const { prisma } = context
    const now = new Date()
    const nodes = await prisma.node.findMany({
      include: NODE_INVENTORY_INCLUDE,
      orderBy: { name: 'asc' }
    })

    return nodes.map(node => toGraphql(node, now))
  }

  @Query(() => NodeType, { nullable: true })
  @Can('node:view', { id: (a) => a.id })
  async node (
    @Arg('id', () => ID) id: string,
      @Ctx() context: InfinibayContext
  ): Promise<NodeType | null> {
    const { prisma } = context
    const node = await prisma.node.findUnique({
      where: { id },
      include: NODE_INVENTORY_INCLUDE
    })

    return node ? toGraphql(node) : null
  }

  @Query(() => NodeInventorySummary)
  @Can('node:view')
  async nodeInventorySummary (@Ctx() context: InfinibayContext): Promise<NodeInventorySummary> {
    const { prisma } = context
    const now = new Date()
    const nodes = await prisma.node.findMany({
      include: NODE_INVENTORY_INCLUDE
    })
    const gqlNodes = nodes.map(node => toGraphql(node, now))

    const onlineNodesList = gqlNodes.filter(node => node.health === 'online')
    const capacityNodes = onlineNodesList.length > 0 ? onlineNodesList : gqlNodes

    return {
      totalNodes: gqlNodes.length,
      onlineNodes: onlineNodesList.length,
      staleNodes: gqlNodes.filter(node => node.health === 'stale').length,
      totalCores: capacityNodes.reduce((sum, node) => sum + node.cores, 0),
      totalRam: capacityNodes.reduce((sum, node) => sum + node.ram, 0),
      totalDisks: capacityNodes.reduce((sum, node) => sum + node.diskCount, 0)
    }
  }

  @Mutation(() => NodeType)
  @Can('node:edit', { id: (a) => a.id })
  async setNodeMaintenanceMode (
    @Arg('id', () => ID) id: string,
      @Arg('enabled', () => Boolean) enabled: boolean,
      @Ctx() context: InfinibayContext
  ): Promise<NodeType> {
    const { prisma } = context
    // Return a clean NOT_FOUND rather than letting Prisma's P2025 for a bogus id
    // reach the client as a raw internal error (with a stack trace in dev).
    const existing = await prisma.node.findUnique({ where: { id }, select: { id: true } })
    if (!existing) {
      throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
    }
    const node = await prisma.node.update({
      where: { id },
      data: { maintenanceMode: enabled },
      include: NODE_INVENTORY_INCLUDE
    })

    // Push the inventory change to admins so the Infrastructure page updates
    // live instead of polling.
    emitNodesChanged('update', { id })

    return toGraphql(node)
  }

  @Mutation(() => NodeDrainResultType)
  @Can('node:edit', { id: (a) => a.id })
  async drainNode (
    @Arg('id', () => ID) id: string,
    @Arg('stopRunningVms', () => Boolean, { nullable: true }) stopRunningVms: boolean | null,
      @Ctx() context: InfinibayContext
  ): Promise<NodeDrainResultType> {
    const { prisma } = context
    const existing = await prisma.node.findUnique({ where: { id }, select: { id: true } })
    if (!existing) {
      throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
    }
    const result = await new NodeDrainService(prisma).drainNode(id, { stopRunning: stopRunningVms === true })
    emitNodesChanged('update', { id })
    return {
      drained: result.drained,
      needsConfirmation: result.needsConfirmation,
      runningCount: result.runningCount,
      total: result.total,
      migrated: result.migrated.map(m => ({
        machineId: m.machineId,
        name: m.name,
        targetNodeId: m.targetNodeId ?? null,
        reason: m.reason ?? null
      })),
      failed: result.failed.map(f => ({
        machineId: f.machineId,
        name: f.name,
        targetNodeId: f.targetNodeId ?? null,
        reason: f.reason ?? null
      }))
    }
  }

  @Mutation(() => NodeType)
  @Can('node:edit', { id: (a) => a.id })
  async updateNodeLabels (
    @Arg('id', () => ID) id: string,
    @Arg('labels', () => GraphQLJSONObject) labels: Record<string, unknown>,
      @Ctx() context: InfinibayContext
  ): Promise<NodeType> {
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
      throw new UserInputError('labels must be a flat JSON object')
    }
    const entries = Object.entries(labels)
    if (entries.length > 32) {
      throw new UserInputError('A node can have at most 32 labels')
    }
    const sanitized: Record<string, string | number | boolean> = {}
    for (const [rawKey, rawVal] of entries) {
      const key = rawKey.trim()
      if (!key || key.length > 63 || !/^[a-zA-Z0-9._/-]+$/.test(key)) {
        throw new UserInputError(`Invalid label key "${rawKey}" (1-63 chars: alphanumeric, ., _, /, -)`)
      }
      if (typeof rawVal === 'string') {
        if (rawVal.length > 128) {
          throw new UserInputError(`Label "${key}" value exceeds 128 characters`)
        }
        sanitized[key] = rawVal
      } else if (typeof rawVal === 'number') {
        if (!Number.isFinite(rawVal)) {
          throw new UserInputError(`Label "${key}" numeric value must be finite`)
        }
        sanitized[key] = rawVal
      } else if (typeof rawVal === 'boolean') {
        sanitized[key] = rawVal
      } else {
        throw new UserInputError(`Label "${key}" value must be a string, number, or boolean`)
      }
    }

    const { prisma } = context
    const existing = await prisma.node.findUnique({ where: { id }, select: { id: true } })
    if (!existing) {
      throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
    }
    const node = await prisma.node.update({
      where: { id },
      data: { labels: sanitized as Prisma.InputJsonValue },
      include: NODE_INVENTORY_INCLUDE
    })
    emitNodesChanged('update', { id })
    return toGraphql(node)
  }

  /**
   * Nodes awaiting SAS approval, each with the pairing code to compare against the
   * one on the node terminal (Phase 2 onboarding / double-verification).
   */
  @Query(() => [PendingNodeType])
  @Can('node:view')
  async pendingNodes (@Ctx() context: InfinibayContext): Promise<PendingNodeType[]> {
    const enrollment = new NodeEnrollmentService(context.prisma, new ClusterCA())
    return enrollment.listPending()
  }

  /**
   * Approve a pending node into the cluster. If `pairingCode` is supplied it must
   * match the node's SAS — i.e. the admin confirms they read the code off the
   * node's own terminal (the strongest form of the double-check). On the node's
   * next poll the master signs its client certificate.
   */
  @Mutation(() => Boolean)
  @Can('node:edit', { id: (a) => a.id })
  async approveNode (
    @Arg('id', () => ID) id: string,
      @Arg('pairingCode', () => String, { nullable: true }) pairingCode: string | undefined,
      @Ctx() context: InfinibayContext
  ): Promise<boolean> {
    const enrollment = new NodeEnrollmentService(context.prisma, new ClusterCA())
    try {
      await enrollment.approve(id, pairingCode ?? undefined)
    } catch (err: any) {
      // Map the service's plain Error(s) to typed GraphQL errors so the boundary
      // returns a clean NOT_FOUND / BAD_USER_INPUT instead of masking them to a
      // generic "Internal server error".
      const msg: string = err?.message ?? ''
      if (msg.startsWith('node not found')) {
        throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
      }
      if (msg.includes('is not pending') || msg.includes('SAS code mismatch')) {
        throw new UserInputError(msg)
      }
      throw err
    }
    return true
  }

  /** Reject a pending node's join request. */
  /**
   * Evacuate every VM off a node before it is removed (dar de baja / eliminar).
   * Removing a node with VMs still assigned would orphan them (Machine.nodeId is
   * onDelete:SetNull; the disk lives on a host that is gone) — "porque sino, se
   * pierden". So both rejectNode and deleteNode drain first via NodeDrainService,
   * which cold-migrates each VM to another node (master preferred). Throws a clear
   * UserInputError when live VMs need an explicit power-off confirmation
   * (stopRunningVms) or when some VM could not be migrated (node left intact + in
   * maintenance, NOT removed). Returns quietly only when the node is fully drained.
   */
  private async drainNodeOrThrow (prisma: PrismaClient, nodeId: string, stopRunningVms: boolean): Promise<void> {
    const result: NodeDrainResult = await new NodeDrainService(prisma).drainNode(nodeId, { stopRunning: stopRunningVms })
    if (result.needsConfirmation) {
      throw new UserInputError(
        `This node has ${result.runningCount} running VM(s). Removing it will POWER THEM OFF and migrate all ${result.total} VM(s) to another node. ` +
        'Confirm to proceed (stopRunningVms=true).'
      )
    }
    if (!result.drained) {
      const detail = result.failed.map(f => `${f.name} (${f.reason})`).join('; ')
      throw new UserInputError(
        `Could not migrate all VMs off the node — it was left in maintenance and NOT removed ` +
        `(migrated ${result.migrated.length}/${result.total}). Failed: ${detail}`
      )
    }
  }

  @Mutation(() => Boolean)
  @Can('node:edit', { id: (a) => a.id })
  async rejectNode (
    @Arg('id', () => ID) id: string,
    @Arg('stopRunningVms', () => Boolean, { nullable: true }) stopRunningVms: boolean | null,
      @Ctx() context: InfinibayContext
  ): Promise<boolean> {
    const { prisma } = context
    // Guard before delegating: reject() unconditionally nulls the row's identity
    // material (certPem/joinNonce/joinCodeHash). Load the target first so we (a)
    // return a clean NOT_FOUND for a bogus id and (b) refuse to reject the master
    // node — doing so would strip the control-plane row's cert and drop it out of
    // healthy inventory, a cluster-wide availability event from a single call.
    // Rejecting an already-approved compute node stays allowed (the documented
    // re-enrollment reset).
    const target = await prisma.node.findUnique({
      where: { id },
      select: { id: true, role: true }
    })
    if (!target) {
      throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
    }
    if (target.role === 'master') {
      throw new UserInputError('The master node cannot be rejected')
    }
    // Evacuate its VMs first so decommissioning never strands them.
    await this.drainNodeOrThrow(prisma, id, stopRunningVms === true)
    const enrollment = new NodeEnrollmentService(context.prisma, new ClusterCA())
    await enrollment.reject(id)
    return true
  }

  /**
   * Permanently remove a node from the inventory (delete the row), for
   * decommissioned hosts you no longer want listed. Refuses the master
   * (control-plane) node. First DRAINS the node (migrates every VM off it — see
   * drainNodeOrThrow) so deletion never orphans a VM; the delete only proceeds once
   * the node is empty. The node's own Disk rows are removed with it (Disk.nodeId is
   * a required relation, so they must go first).
   *
   * NOTE: MigrationJob.sourceNodeId/targetNodeId are plain columns (no FK), so
   * historical migration rows are left pointing at the deleted id. And a node
   * whose agent is still running will re-register on its next heartbeat — for a
   * durable removal, `rejectNode` it (revokes its cert) and/or stop the agent first.
   */
  @Mutation(() => Boolean)
  @Can('node:edit', { id: (a) => a.id })
  async deleteNode (
    @Arg('id', () => ID) id: string,
    @Arg('stopRunningVms', () => Boolean, { nullable: true }) stopRunningVms: boolean | null,
      @Ctx() context: InfinibayContext
  ): Promise<boolean> {
    const { prisma } = context
    const target = await prisma.node.findUnique({
      where: { id },
      select: { id: true, role: true }
    })
    if (!target) {
      throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
    }
    if (target.role === 'master') {
      throw new UserInputError('The master node cannot be deleted')
    }
    // Evacuate its VMs first; only a fully-drained node is removed.
    await this.drainNodeOrThrow(prisma, id, stopRunningVms === true)
    try {
      await prisma.$transaction([
        prisma.disk.deleteMany({ where: { nodeId: id } }),
        prisma.node.delete({ where: { id } })
      ])
    } catch (err: any) {
      // Lost a race with a concurrent delete (row already gone) → surface a clean
      // NOT_FOUND like the pre-check, not a masked "Internal server error".
      if (err?.code === 'P2025') {
        throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
      }
      throw err
    }
    // Node removed — tell admins to drop it from the live inventory.
    emitNodesChanged('delete', { id })
    return true
  }
}
