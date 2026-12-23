import os from 'node:os'
import { Prisma } from '@prisma/client'
import { calculateNodeCapacity } from './NodeCapacity'

export type PlacementStrategy = 'spread' | 'balanced' | 'local-first'

export interface MachinePlacementRequest {
  cpuCores: number
  ramGB: number
  diskSizeGB: number
  /** When set (e.g. Desktop Pool VMs), automatically spreads VMs across nodes for anti-affinity. */
  poolId?: string | null
  /** Explicit placement strategy. Defaults to 'spread' in HA mode or for pool VMs, 'local-first' otherwise. */
  strategy?: PlacementStrategy
  /** Require nodes whose JSON `labels` match all provided key/value pairs (e.g. { gpu: true, zone: 'rack-a' }). */
  requiredLabels?: Record<string, unknown>
  /** Convenience shorthand requiring a GPU-capable compute node (labels.gpu === true or labels.gpuCount > 0). */
  requiresGpu?: boolean
}

interface NodePlacementCandidate {
  id: string
  name: string
  role?: string | null
  cores: number
  ram: number
  lastHeartbeat?: Date | null
  updatedAt: Date
  maintenanceMode: boolean
  labels?: unknown
  machines: Array<{
    cpuCores: number
    ramGB: number
    diskSizeGB: number
    poolId?: string | null
  }>
}

// Lifecycle states a VM may be scheduled onto. A node that is pending (not yet
// approved), rejected, decommissioned, or offline must NEVER receive a new VM —
// otherwise the VM is stranded on a host with no live agent.
const SCHEDULABLE_NODE_STATUSES = ['online', 'approved']

// Roles that never host VMs (e.g. etcd-only quorum witnesses).
const NON_COMPUTE_ROLES = new Set(['witness'])

function asLabelRecord (labels: unknown): Record<string, unknown> {
  if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
    return labels as Record<string, unknown>
  }
  return {}
}

function nodeHasGpu (labels: Record<string, unknown>): boolean {
  if (labels.gpu === true || labels.gpu === 'true') return true
  if (typeof labels.gpuCount === 'number' && labels.gpuCount > 0) return true
  return false
}

function matchesRequiredLabels (
  nodeLabels: Record<string, unknown>,
  requiredLabels?: Record<string, unknown>,
  requiresGpu?: boolean
): boolean {
  if (requiresGpu && !nodeHasGpu(nodeLabels)) {
    return false
  }
  if (!requiredLabels) {
    return true
  }
  for (const [key, expected] of Object.entries(requiredLabels)) {
    if (key === 'gpu' && expected === true) {
      if (!nodeHasGpu(nodeLabels)) return false
      continue
    }
    const actual = nodeLabels[key]
    if (typeof expected === 'string' && typeof actual === 'string') {
      if (actual.toLowerCase() !== expected.toLowerCase()) return false
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

function resolveStrategy (request: MachinePlacementRequest): PlacementStrategy {
  if (request.strategy) {
    return request.strategy
  }
  if (request.poolId) {
    return 'spread'
  }
  const envStrategy = (process.env.INFINIBAY_PLACEMENT_STRATEGY ?? '').toLowerCase()
  if (envStrategy === 'spread' || envStrategy === 'balanced' || envStrategy === 'local-first') {
    return envStrategy
  }
  if ((process.env.INFINIBAY_CLUSTER_MODE ?? '').toLowerCase() === 'ha') {
    return 'spread'
  }
  return 'local-first'
}

export class NodePlacementService {
  constructor (private readonly prisma: Prisma.TransactionClient) {}

  async chooseNodeForMachine (request: MachinePlacementRequest, excludeNodeId?: string): Promise<string | null> {
    const nodes = await this.prisma.node.findMany({
      // Only schedulable lifecycle states — never place onto a pending/rejected/
      // decommissioned/offline node (it has no live agent to run the VM). When
      // draining or failing over a node, exclude it explicitly (id) so a VM is
      // never placed back onto the host being evacuated.
      where: {
        status: { in: SCHEDULABLE_NODE_STATUSES },
        maintenanceMode: false,
        ...(excludeNodeId ? { id: { not: excludeNodeId } } : {})
      },
      select: {
        id: true,
        name: true,
        role: true,
        cores: true,
        ram: true,
        // lastHeartbeat drives liveness in calculateNodeCapacity — without it the
        // health falls back to updatedAt and a dead node whose row was merely
        // touched (e.g. a maintenance toggle) reads 'online' (fail-open).
        lastHeartbeat: true,
        updatedAt: true,
        maintenanceMode: true,
        labels: true,
        machines: {
          select: {
            cpuCores: true,
            ramGB: true,
            diskSizeGB: true,
            poolId: true
          }
        }
      }
    }) as NodePlacementCandidate[]

    if (nodes.length === 0) {
      return null
    }

    const strategy = resolveStrategy(request)
    const localNodeName = process.env.INFINIBAY_NODE_NAME || os.hostname()

    const scored = nodes
      .filter(node => {
        if (excludeNodeId && node.id === excludeNodeId) return false
        if (node.role && NON_COMPUTE_ROLES.has(node.role.toLowerCase())) return false
        const labels = asLabelRecord(node.labels)
        return matchesRequiredLabels(labels, request.requiredLabels, request.requiresGpu)
      })
      .map(node => {
        const capacity = calculateNodeCapacity(node)
        const fits = capacity.schedulable &&
          capacity.availableCores >= request.cpuCores &&
          capacity.availableRamGB >= request.ramGB

        const poolMachineCount = request.poolId
          ? node.machines.filter(m => m.poolId === request.poolId).length
          : 0

        return {
          node,
          fits,
          isLocal: node.name === localNodeName,
          poolMachineCount,
          totalMachineCount: node.machines.length,
          availableCores: capacity.availableCores,
          availableRamGB: capacity.availableRamGB
        }
      })
      .filter(candidate => candidate.fits)
      .sort((a, b) => {
        if (strategy === 'spread') {
          // Anti-affinity: first minimize co-located VMs from the same pool,
          // then minimize total VM count on the host, then prefer more free capacity.
          if (request.poolId && a.poolMachineCount !== b.poolMachineCount) {
            return a.poolMachineCount - b.poolMachineCount
          }
          if (a.totalMachineCount !== b.totalMachineCount) {
            return a.totalMachineCount - b.totalMachineCount
          }
          if (b.availableCores !== a.availableCores) return b.availableCores - a.availableCores
          if (b.availableRamGB !== a.availableRamGB) return b.availableRamGB - a.availableRamGB
          return a.node.name.localeCompare(b.node.name)
        }

        if (strategy === 'balanced') {
          if (b.availableCores !== a.availableCores) return b.availableCores - a.availableCores
          if (b.availableRamGB !== a.availableRamGB) return b.availableRamGB - a.availableRamGB
          if (a.totalMachineCount !== b.totalMachineCount) return a.totalMachineCount - b.totalMachineCount
          return a.node.name.localeCompare(b.node.name)
        }

        // 'local-first' (single-node default): preserve local preference when it fits.
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
        if (b.availableCores !== a.availableCores) return b.availableCores - a.availableCores
        if (b.availableRamGB !== a.availableRamGB) return b.availableRamGB - a.availableRamGB
        return a.node.name.localeCompare(b.node.name)
      })

    return scored[0]?.node.id ?? null
  }
}
