import { Arg, Ctx, ID, Mutation, Query, Resolver } from 'type-graphql'
import { GraphQLError } from 'graphql'
import { InfinibayContext } from '@utils/context'
import { UserInputError } from '@utils/errors'
import { Can } from '@main/permissions'
import {
  BmcConfigInput,
  ClusterHaNodeSummaryType,
  ClusterHaStatusType,
  HaJoinCommandResultType,
  HaRecoveryResultType
} from '../types/HaTypes'
import { getClusterHealthService } from '../../services/ha/ClusterHealthService'
import { getNodeFailoverService } from '../../services/ha/NodeFailoverService'
import { encryptBmcSecret, validateRedfishEndpoint, validateSystemId } from '../../services/ha/RedfishFencingClient'
import { nodeHealth } from '../../services/node/NodeCapacity'
import { VALID_HA_FENCING_MODES, type HaFencingMode } from '../../services/node/NodeHeartbeatService'
import { emitNodesChanged } from '../../services/NodesEventManager'

const VALID_JOIN_ROLES = new Set(['control-plane', 'witness', 'compute'])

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

function quorumMessage (status: string, active: number, total: number): string {
  if (status === 'single') return 'Single-node mode'
  if (status === 'healthy') return `${active}/${total} active members`
  if (status === 'degraded') return `${active}/${total} — Degraded: no tolerance for another failure`
  return `${active}/${total} — No quorum: read-only`
}

function toHaNodeSummary (
  node: {
    id: string
    name: string
    role: string
    status: string
    maintenanceMode: boolean
    haFencingMode: string
    fencedAt: Date | null
    leaseExpiresAt: Date | null
    lastHeartbeat: Date | null
    updatedAt: Date
    bmcEndpoint: string | null
    bmcUsername: string | null
    bmcSecretEnc: string | null
    bmcSystemId: string | null
    bmcInsecureSkipVerify: boolean
    labels: unknown
    gatewayForDepartments: Array<{ name: string }>
    machines: Array<{ id: string, name: string, nodeId: string | null, haStranded: boolean, gpuPciAddress: string | null }>
  },
  now = new Date()
): ClusterHaNodeSummaryType {
  const strandedMachines = node.machines
    .filter(m => m.haStranded)
    .map(m => ({ id: m.id, name: m.name, nodeId: m.nodeId }))
  const gatewayDepartments = node.gatewayForDepartments.map(d => d.name)
  const labels = (node.labels && typeof node.labels === 'object' && !Array.isArray(node.labels))
    ? (node.labels as Record<string, unknown>)
    : null

  return {
    id: node.id,
    name: node.name,
    role: node.role,
    status: node.status,
    health: nodeHealth(node.lastHeartbeat ?? node.updatedAt, now),
    maintenanceMode: node.maintenanceMode,
    haFencingMode: node.haFencingMode ?? 'manual',
    fencedAt: node.fencedAt ?? null,
    leaseExpiresAt: node.leaseExpiresAt ?? null,
    lastHeartbeat: node.lastHeartbeat ?? null,
    isGateway: gatewayDepartments.length > 0,
    gatewayDepartments,
    strandedMachineCount: strandedMachines.length,
    strandedMachines,
    hasBmcConfig: Boolean(node.bmcEndpoint && node.bmcUsername && node.bmcSecretEnc),
    bmcUrl: node.bmcEndpoint ?? null,
    bmcSystemId: node.bmcSystemId ?? null,
    bmcInsecureSkipVerify: node.bmcInsecureSkipVerify === true,
    gpuCount: deriveGpuCount(labels, node.machines),
    drained: node.machines.length === 0,
    labels
  }
}

@Resolver()
export class HaResolver {
  @Query(() => ClusterHaStatusType)
  @Can('node:view')
  async clusterHaStatus (@Ctx() context: InfinibayContext): Promise<ClusterHaStatusType> {
    const now = new Date()
    const [health, dbNodes] = await Promise.all([
      getClusterHealthService().getClusterHealth(),
      context.prisma.node.findMany({
        include: {
          gatewayForDepartments: { select: { name: true } },
          machines: {
            select: {
              id: true,
              name: true,
              nodeId: true,
              haStranded: true,
              gpuPciAddress: true
            }
          }
        },
        orderBy: { name: 'asc' }
      })
    ])

    const nodes = dbNodes.map(n => toHaNodeSummary(n, now))
    const totalStrandedMachines = nodes.reduce((sum, n) => sum + n.strandedMachineCount, 0)

    return {
      clusterMode: health.clusterMode,
      isLeader: health.isLeader,
      quorum: {
        healthy: health.quorum.healthy,
        status: health.quorum.status,
        activeMembers: health.quorum.activeMembers,
        totalMembers: health.quorum.totalMembers,
        message: quorumMessage(health.quorum.status, health.quorum.activeMembers, health.quorum.totalMembers)
      },
      vip: {
        address: health.vip.address ?? null,
        ownerNode: health.vip.ownerNode ?? null,
        active: health.vip.state === 'MASTER' || Boolean(health.vip.ownerNode)
      },
      database: {
        healthy: health.database.healthy,
        primaryNode: health.database.primaryNode ?? null,
        replicas: health.database.replicas.map(r => ({
          name: r.name,
          state: r.state,
          lagBytes: r.lagBytes ?? 0,
          lagMs: null
        }))
      },
      sharedStorage: {
        enabled: health.storage.shared,
        provider: health.storage.backend,
        mountPath: health.storage.path ?? null,
        nfsVersion: health.storage.nfsVersion ?? null,
        totalBytes: health.storage.totalBytes ?? null,
        freeBytes: health.storage.freeBytes ?? null,
        connected: health.storage.healthy,
        warning: health.storage.warning ?? null
      },
      nodes,
      totalStrandedMachines
    }
  }

  @Mutation(() => HaRecoveryResultType)
  @Can('node:edit', { id: (a) => a.nodeId })
  async confirmHostDownAndRecoverVms (
    @Arg('nodeId', () => ID) nodeId: string,
      @Ctx() context: InfinibayContext
  ): Promise<HaRecoveryResultType> {
    const failover = getNodeFailoverService(context.prisma)
    const operatorLabel = context.user?.email || context.user?.id || 'admin'
    try {
      return await failover.confirmHostDownAndRecoverVms(nodeId, operatorLabel)
    } catch (err: any) {
      const msg: string = err?.message ?? 'Failed to recover stranded VMs'
      if (msg.includes('not found')) {
        throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
      }
      if (msg.includes('Refusing manual recovery') || msg.includes('shared storage is required')) {
        throw new UserInputError(msg)
      }
      throw err
    }
  }

  @Mutation(() => ClusterHaNodeSummaryType)
  @Can('node:edit', { id: (a) => a.nodeId })
  async updateNodeFencing (
    @Arg('nodeId', () => ID) nodeId: string,
    @Arg('mode', () => String) mode: string,
    @Arg('bmcConfig', () => BmcConfigInput, { nullable: true }) bmcConfig: BmcConfigInput | null,
      @Ctx() context: InfinibayContext
  ): Promise<ClusterHaNodeSummaryType> {
    const normalizedMode = mode.trim().toLowerCase()
    if (!VALID_HA_FENCING_MODES.has(normalizedMode as HaFencingMode)) {
      throw new UserInputError(`Invalid fencing mode "${mode}". Allowed: manual, self_fence, watchdog, ipmi`)
    }

    const existing = await context.prisma.node.findUnique({
      where: { id: nodeId },
      select: {
        id: true,
        bmcEndpoint: true,
        bmcUsername: true,
        bmcSecretEnc: true,
        bmcSystemId: true,
        bmcInsecureSkipVerify: true
      }
    })
    if (!existing) {
      throw new GraphQLError('Node not found', { extensions: { code: 'NOT_FOUND' } })
    }

    let bmcEndpoint = existing.bmcEndpoint
    let bmcUsername = existing.bmcUsername
    let bmcSecretEnc = existing.bmcSecretEnc
    let bmcSystemId = existing.bmcSystemId
    let bmcInsecureSkipVerify = existing.bmcInsecureSkipVerify

    if (normalizedMode === 'ipmi') {
      if (bmcConfig) {
        try {
          validateRedfishEndpoint(bmcConfig.url)
          if (bmcConfig.systemId?.trim()) validateSystemId(bmcConfig.systemId)
        } catch (err: any) {
          throw new UserInputError(err?.message ?? 'Invalid BMC configuration')
        }
        const resolvedUsername = bmcConfig.username?.trim() || existing.bmcUsername
        if (!resolvedUsername) {
          throw new UserInputError('BMC username is required for IPMI/Redfish fencing')
        }
        let resolvedSecretEnc = existing.bmcSecretEnc
        if (bmcConfig.password && bmcConfig.password.length > 0) {
          resolvedSecretEnc = encryptBmcSecret(bmcConfig.password)
        }
        if (!resolvedSecretEnc) {
          throw new UserInputError('BMC password is required for IPMI/Redfish fencing')
        }
        bmcEndpoint = bmcConfig.url.trim()
        bmcUsername = resolvedUsername
        bmcSecretEnc = resolvedSecretEnc
        bmcSystemId = bmcConfig.systemId?.trim() || null
        if (typeof bmcConfig.insecureSkipVerify === 'boolean') {
          bmcInsecureSkipVerify = bmcConfig.insecureSkipVerify
        }
      } else if (!existing.bmcEndpoint || !existing.bmcUsername || !existing.bmcSecretEnc) {
        throw new UserInputError('bmcConfig (url, username, password) is required when enabling IPMI/Redfish fencing')
      }
    }

    const updated = await context.prisma.node.update({
      where: { id: nodeId },
      data: {
        haFencingMode: normalizedMode,
        bmcEndpoint,
        bmcUsername,
        bmcSecretEnc,
        bmcSystemId,
        bmcInsecureSkipVerify
      },
      include: {
        gatewayForDepartments: { select: { name: true } },
        machines: {
          select: {
            id: true,
            name: true,
            nodeId: true,
            haStranded: true,
            gpuPciAddress: true
          }
        }
      }
    })

    emitNodesChanged('update', { id: nodeId })
    return toHaNodeSummary(updated)
  }

  @Mutation(() => Boolean)
  @Can('node:edit')
  async setMachineHaEnabled (
    @Arg('machineId', () => ID) machineId: string,
    @Arg('enabled', () => Boolean) enabled: boolean,
      @Ctx() context: InfinibayContext
  ): Promise<boolean> {
    const existing = await context.prisma.machine.findUnique({
      where: { id: machineId },
      select: { id: true }
    })
    if (!existing) {
      throw new GraphQLError('Machine not found', { extensions: { code: 'NOT_FOUND' } })
    }
    await context.prisma.machine.update({
      where: { id: machineId },
      data: { haEnabled: enabled }
    })
    return true
  }

  @Mutation(() => HaJoinCommandResultType)
  @Can('node:edit')
  async generateHaJoinCommand (
    @Arg('role', () => String) role: string,
    @Arg('withGpu', () => Boolean, { nullable: true }) withGpu: boolean | null
  ): Promise<HaJoinCommandResultType> {
    const normalizedRole = role.trim().toLowerCase()
    if (!VALID_JOIN_ROLES.has(normalizedRole)) {
      throw new UserInputError(`Invalid HA node role "${role}". Allowed: control-plane, witness, compute`)
    }

    const token = process.env.INFINIBAY_CLUSTER_TOKEN?.trim()
    if (!token) {
      throw new UserInputError(
        'INFINIBAY_CLUSTER_TOKEN is not configured on this control plane. ' +
        'Set INFINIBAY_CLUSTER_TOKEN in .env before generating node join commands.'
      )
    }

    const vip = (process.env.INFINIBAY_VIP || process.env.INFINIBAY_NODE_ADDRESS || '127.0.0.1').trim()
    const iface = (process.env.INFINIBAY_VIP_INTERFACE || 'eth0').trim()
    const sharedStorage = (process.env.INFINIBAY_SHARED_STORAGE_PATH || '/mnt/infinibay-nfs').trim()
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000)

    const parts = [
      './infinibay-init.sh',
      '--ha',
      '--join', vip,
      '--role', normalizedRole
    ]
    if (normalizedRole === 'control-plane') {
      parts.push('--interface', iface)
    }
    if (normalizedRole === 'control-plane' || normalizedRole === 'compute') {
      parts.push('--shared-storage', sharedStorage)
    }
    if (withGpu && normalizedRole !== 'witness') {
      parts.push('--gpu')
    }
    parts.push('--token', token)

    return {
      command: parts.join(' '),
      role: normalizedRole,
      vip,
      token,
      expiresAt,
      sasHint: null
    }
  }
}
