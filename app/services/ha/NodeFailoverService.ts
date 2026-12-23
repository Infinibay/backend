import { PrismaClient } from '@prisma/client'
import { KeyedMutex } from '@infinibay/core'
import logger from '@main/logger'
import {
  assertFencingTimingInvariant,
  calculateNodeCapacity,
  FAILOVER_GRACE_MS,
  NODE_STALE_AFTER_MS,
  SELF_FENCE_TIMEOUT_MS
} from '../node/NodeCapacity'
import { NodePlacementService } from '../node/NodePlacementService'
import { NodeDispatcher } from '../node/NodeDispatcher'
import { OverlayCoordinatorService } from '../network/OverlayCoordinatorService'
import { getStorageProviderFromEnv } from '../storage'
import { emitNodesChanged } from '../NodesEventManager'
import { MOVING_STATUS } from '../../constants/machine-status'
import { getLeaderElectionService, type LeaderElectionService } from './LeaderElectionService'
import { RedfishFencingClient } from './RedfishFencingClient'

const log = logger.child({ module: 'node-failover' })

export const FAILOVER_POLL_INTERVAL_MS = 10_000
/** Extra safety margin beyond leaseExpiresAt (35s + 5s = 40s >= T_self_fence 30s + 10s). */
export const LEASE_SAFETY_MARGIN_MS = 5_000

export interface FailoverNodeOutcome {
  nodeId: string
  nodeName: string
  action: 'marked_offline' | 'fenced_and_recovered' | 'stranded_manual' | 'stranded_local_storage' | 'stranded_fencing_failed' | 'waiting_grace'
  recoveredMachineIds: string[]
  strandedMachineIds: string[]
  gatewayFailovers: Array<{ departmentId: string, newGatewayNodeId: string | null }>
  errors: string[]
}

export interface FailoverTickResult {
  skipped?: 'not_leader' | 'in_flight'
  checkedNodes: number
  outcomes: FailoverNodeOutcome[]
}

export interface ManualRecoveryResult {
  success: boolean
  nodeId: string
  recoveredCount: number
  failedCount: number
  recoveredMachineIds: string[]
  errors: string[]
}

export interface NodeFailoverServiceDeps {
  leaderElection?: Pick<LeaderElectionService, 'isLeader' | 'registerLeaderTask'>
  redfishClient?: RedfishFencingClient
  dispatcher?: NodeDispatcher
  overlayCoordinator?: OverlayCoordinatorService
  isSharedStorage?: () => boolean
  now?: () => Date
  staleAfterMs?: number
  failoverGraceMs?: number
  leaseSafetyMarginMs?: number
  pollIntervalMs?: number
}

/**
 * Compute Plane Node Failover & Gateway Failover Service (Spec 01 §4.1C & ADR-N2).
 *
 * Runs every 10s strictly when `LeaderElectionService.isLeader()` is true:
 *  1. Marks nodes `offline` when `lastHeartbeat` is stale (> 35s).
 *  2. After `FAILOVER_GRACE_MS` (40s > T_self_fence 30s), verifies fencing:
 *     - `ipmi`: invokes Redfish `ForceOff` and requires confirmation.
 *     - `watchdog` / `self_fence`: verifies `now >= leaseExpiresAt + safetyMargin`.
 *     - `manual` (or non-shared storage): NEVER auto-starts VMs — marks running VMs
 *       as `haStranded = true` and notifies the operator.
 *  3. When fenced + shared storage: atomically reassigns `haEnabled` running VMs
 *     via `NodePlacementService` (`excludeNodeId`), boots them on the target node
 *     via `NodeDispatcher.startVM`, and records `SystemEvent` audit entries.
 *  4. Gateway Failover (ADR-N2): if the dead node was `Department.gatewayNodeId`,
 *     elects a healthy replacement node, updates `gatewayNodeId`, and pushes
 *     updated overlay peers via `OverlayCoordinatorService`.
 */
export class NodeFailoverService {
  private readonly leaderElection: Pick<LeaderElectionService, 'isLeader' | 'registerLeaderTask'>
  private readonly redfishClient: RedfishFencingClient
  private readonly dispatcher: NodeDispatcher
  private readonly overlayCoordinator: OverlayCoordinatorService
  private readonly isSharedStorage: () => boolean
  private readonly now: () => Date
  private readonly staleAfterMs: number
  private readonly failoverGraceMs: number
  private readonly leaseSafetyMarginMs: number
  private readonly pollIntervalMs: number

  private timer: NodeJS.Timeout | null = null
  private tickInFlight = false
  private unregisterLeaderTask: (() => void) | null = null
  /** Serializes automatic failover ticks and manual operator recovery per nodeId. */
  private readonly nodeLock = new KeyedMutex()

  constructor (
    private readonly prisma: PrismaClient,
    deps: NodeFailoverServiceDeps = {}
  ) {
    this.leaderElection = deps.leaderElection ?? getLeaderElectionService()
    this.redfishClient = deps.redfishClient ?? new RedfishFencingClient()
    this.dispatcher = deps.dispatcher ?? new NodeDispatcher(prisma)
    this.overlayCoordinator = deps.overlayCoordinator ?? new OverlayCoordinatorService(prisma, this.dispatcher)
    this.isSharedStorage = deps.isSharedStorage ?? (() => getStorageProviderFromEnv().isShared())
    this.now = deps.now ?? (() => new Date())
    this.staleAfterMs = deps.staleAfterMs ?? NODE_STALE_AFTER_MS
    this.failoverGraceMs = deps.failoverGraceMs ?? FAILOVER_GRACE_MS
    this.leaseSafetyMarginMs = deps.leaseSafetyMarginMs ?? LEASE_SAFETY_MARGIN_MS
    this.pollIntervalMs = deps.pollIntervalMs ?? FAILOVER_POLL_INTERVAL_MS

    assertFencingTimingInvariant(SELF_FENCE_TIMEOUT_MS, this.failoverGraceMs)
  }

  /**
   * Register the 10s failover loop with LeaderElectionService so it runs only
   * while this Control Plane instance holds the leader advisory lock.
   */
  start (): void {
    if (this.unregisterLeaderTask) return
    this.unregisterLeaderTask = this.leaderElection.registerLeaderTask('node-failover', {
      start: () => this.startPollingLoop(),
      stop: () => this.stopPollingLoop()
    })
  }

  stop (): void {
    this.stopPollingLoop()
    if (this.unregisterLeaderTask) {
      this.unregisterLeaderTask()
      this.unregisterLeaderTask = null
    }
  }

  private startPollingLoop (): void {
    if (this.timer) return
    log.info(`Starting NodeFailoverService polling loop (interval=${this.pollIntervalMs}ms)`)
    this.timer = setInterval(() => {
      void this.runFailoverTick().catch((err) => {
        log.error(`NodeFailoverService tick error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, this.pollIntervalMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  private stopPollingLoop (): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
      log.info('Stopped NodeFailoverService polling loop')
    }
  }

  /**
   * Execute a single leader-gated failover sweep across all compute nodes.
   */
  async runFailoverTick (): Promise<FailoverTickResult> {
    if (!this.leaderElection.isLeader()) {
      return { skipped: 'not_leader', checkedNodes: 0, outcomes: [] }
    }
    if (this.tickInFlight) {
      return { skipped: 'in_flight', checkedNodes: 0, outcomes: [] }
    }

    this.tickInFlight = true
    try {
      const now = this.now()
      const nodes = await this.prisma.node.findMany({
        where: {
          status: { in: ['online', 'offline'] },
          role: { notIn: ['master', 'witness'] },
          lastHeartbeat: { not: null }
        },
        include: {
          machines: {
            where: {
              status: 'running',
              haStranded: false
            },
            select: {
              id: true,
              name: true,
              status: true,
              cpuCores: true,
              ramGB: true,
              diskSizeGB: true,
              poolId: true,
              departmentId: true,
              gpuPciAddress: true,
              haEnabled: true,
              haStranded: true
            }
          },
          gatewayForDepartments: {
            select: { id: true, name: true }
          }
        }
      })

      const outcomes: FailoverNodeOutcome[] = []
      const placement = new NodePlacementService(this.prisma)
      let needsOverlayReconcile = false

      for (const node of nodes) {
        if (!node.lastHeartbeat) continue
        const ageMs = now.getTime() - node.lastHeartbeat.getTime()
        if (ageMs <= this.staleAfterMs) continue

        await this.nodeLock.runExclusive(node.id, async () => {
          // Step 1: Mark node offline as soon as heartbeat exceeds NODE_STALE_AFTER_MS (35s).
          if (node.status !== 'offline') {
            await this.prisma.node.update({
              where: { id: node.id },
              data: { status: 'offline' }
            })
            emitNodesChanged('update', { id: node.id })
            log.warn(`Node ${node.name} (${node.id}) marked offline (heartbeat age ${ageMs}ms > ${this.staleAfterMs}ms)`)
          }

          const hasWork = node.machines.length > 0 || node.gatewayForDepartments.length > 0
          if (!hasWork) {
            if (node.status !== 'offline') {
              outcomes.push({
                nodeId: node.id,
                nodeName: node.name,
                action: 'marked_offline',
                recoveredMachineIds: [],
                strandedMachineIds: [],
                gatewayFailovers: [],
                errors: []
              })
            }
            return
          }

          // Step 2: Enforce FAILOVER_GRACE_MS (40s > T_self_fence 30s).
          if (ageMs < this.failoverGraceMs) {
            outcomes.push({
              nodeId: node.id,
              nodeName: node.name,
              action: 'waiting_grace',
              recoveredMachineIds: [],
              strandedMachineIds: [],
              gatewayFailovers: [],
              errors: []
            })
            return
          }

          // Step 3: Gateway failover (ADR-N2) — safe to move gateway as soon as node is offline > 40s.
          const gatewayFailovers: Array<{ departmentId: string, newGatewayNodeId: string | null }> = []
          for (const dept of node.gatewayForDepartments) {
            const newGwId = await this.failoverDepartmentGateway(dept.id, dept.name, node.id, false)
            if (newGwId) needsOverlayReconcile = true
            gatewayFailovers.push({ departmentId: dept.id, newGatewayNodeId: newGwId })
          }

          if (node.machines.length === 0) {
            outcomes.push({
              nodeId: node.id,
              nodeName: node.name,
              action: 'marked_offline',
              recoveredMachineIds: [],
              strandedMachineIds: [],
              gatewayFailovers,
              errors: []
            })
            return
          }

          // Step 4: Storage check — local storage can NEVER be auto-restarted on another node.
          if (!this.isSharedStorage()) {
            const strandedIds = await this.markMachinesStranded(
              node.id,
              node.name,
              node.machines,
              'Node is offline and cluster storage is local (not shared). Automatic failover is disabled to prevent data loss.'
            )
            outcomes.push({
              nodeId: node.id,
              nodeName: node.name,
              action: 'stranded_local_storage',
              recoveredMachineIds: [],
              strandedMachineIds: strandedIds,
              gatewayFailovers,
              errors: []
            })
            return
          }

          // Step 5: Fencing check — NEVER auto-start VMs without confirmed fencing.
          const fencing = await this.verifyNodeFenced(node, now)
          if (!fencing.fenced) {
            const strandedIds = await this.markMachinesStranded(
              node.id,
              node.name,
              node.machines,
              fencing.reason
            )
            outcomes.push({
              nodeId: node.id,
              nodeName: node.name,
              action: node.haFencingMode === 'manual' ? 'stranded_manual' : 'stranded_fencing_failed',
              recoveredMachineIds: [],
              strandedMachineIds: strandedIds,
              gatewayFailovers,
              errors: [fencing.reason]
            })
            return
          }

          // Step 6: Fenced + shared storage → auto-restart haEnabled VMs on healthy nodes.
          const haMachines = node.machines.filter(m => m.haEnabled)
          const nonHaMachines = node.machines.filter(m => !m.haEnabled)

          const recoveredMachineIds: string[] = []
          const strandedMachineIds: string[] = []
          const errors: string[] = []

          for (const vm of haMachines) {
            const res = await this.recoverSingleVm(vm, node.id, node.name, node.haFencingMode, now, placement)
            if (res.recovered) {
              recoveredMachineIds.push(vm.id)
            } else {
              strandedMachineIds.push(vm.id)
              if (res.error) errors.push(res.error)
            }
          }

          // Non-HA VMs on a confirmed-fenced dead node are marked stranded (not auto-restarted).
          if (nonHaMachines.length > 0) {
            const nonHaStranded = await this.markMachinesStranded(
              node.id,
              node.name,
              nonHaMachines,
              `Node ${node.name} went offline and was fenced (${node.haFencingMode}), but HA auto-restart is disabled for this VM.`
            )
            strandedMachineIds.push(...nonHaStranded)
          }

          outcomes.push({
            nodeId: node.id,
            nodeName: node.name,
            action: 'fenced_and_recovered',
            recoveredMachineIds,
            strandedMachineIds,
            gatewayFailovers,
            errors
          })
        })
      }

      // Reconcile overlay mesh at most once per tick after all gateway failovers.
      if (needsOverlayReconcile) {
        try {
          await this.overlayCoordinator.reconcileAll()
        } catch (err) {
          log.warn(`OverlayCoordinator.reconcileAll after tick gateway failovers failed: ${String(err)}`)
        }
      }

      return { checkedNodes: nodes.length, outcomes }
    } finally {
      this.tickInFlight = false
    }
  }

  /**
   * Operator-confirmed manual fencing & VM recovery (Spec 01 §6.2).
   * Called when an admin explicitly confirms a dead node is powered off and
   * authorizes starting its stranded VMs on healthy nodes.
   */
  async confirmHostDownAndRecoverVms (nodeId: string, operatorLabel = 'operator'): Promise<ManualRecoveryResult> {
    if (!this.leaderElection.isLeader()) {
      throw new Error('Refusing manual recovery: this Control Plane instance is not the active HA leader.')
    }

    return this.nodeLock.runExclusive(nodeId, async () => {
      const now = this.now()
      const node = await this.prisma.node.findUnique({
        where: { id: nodeId },
        include: {
          machines: {
            where: {
              OR: [
                { haStranded: true },
                { status: 'running' }
              ]
            },
            select: {
              id: true,
              name: true,
              status: true,
              cpuCores: true,
              ramGB: true,
              diskSizeGB: true,
              poolId: true,
              departmentId: true,
              gpuPciAddress: true,
              haEnabled: true,
              haStranded: true
            }
          },
          gatewayForDepartments: {
            select: { id: true, name: true }
          }
        }
      })

      if (!node) {
        throw new Error(`Node ${nodeId} not found`)
      }

      // Refuse if the node is actively heartbeating — prevents catastrophic QCOW2 split-brain.
      const lastSeen = node.lastHeartbeat
      if (node.status === 'online' && lastSeen && (now.getTime() - lastSeen.getTime()) <= this.staleAfterMs) {
        throw new Error(
          `Refusing manual recovery: node ${node.name} is currently online (last heartbeat ${Math.round((now.getTime() - lastSeen.getTime()) / 1000)}s ago).`
        )
      }

      if (!this.isSharedStorage()) {
        throw new Error('Cannot recover VMs on another node: cluster storage is local (shared storage is required).')
      }

      // Mark node offline + fenced by operator confirmation (held inside nodeLock
      // so no concurrent runFailoverTick can race on this node's VMs or gateways).
      await this.prisma.node.update({
        where: { id: node.id },
        data: {
          status: 'offline',
          fencedAt: now
        }
      })
      emitNodesChanged('update', { id: node.id })

      // Fail over any department gateways hosted on this node (reconcile once).
      let needsOverlayReconcile = false
      for (const dept of node.gatewayForDepartments) {
        const newGwId = await this.failoverDepartmentGateway(dept.id, dept.name, node.id, false)
        if (newGwId) needsOverlayReconcile = true
      }
      if (needsOverlayReconcile) {
        try {
          await this.overlayCoordinator.reconcileAll()
        } catch (err) {
          log.warn(`OverlayCoordinator.reconcileAll after manual gateway failover failed: ${String(err)}`)
        }
      }

      const placement = new NodePlacementService(this.prisma)
      const recoveredMachineIds: string[] = []
      const errors: string[] = []

      for (const vm of node.machines) {
        const res = await this.recoverSingleVm(vm, node.id, node.name, `manual_confirmed:${operatorLabel}`, now, placement)
        if (res.recovered) {
          recoveredMachineIds.push(vm.id)
        } else if (res.error) {
          errors.push(`${vm.name}: ${res.error}`)
        }
      }

      return {
        success: errors.length === 0,
        nodeId: node.id,
        recoveredCount: recoveredMachineIds.length,
        failedCount: errors.length,
        recoveredMachineIds,
        errors
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Fencing verification
  // ---------------------------------------------------------------------------
  private async verifyNodeFenced (
    node: {
      id: string
      name: string
      haFencingMode: string
      lastHeartbeat: Date | null
      leaseExpiresAt: Date | null
      fencedAt: Date | null
      bmcEndpoint: string | null
      bmcUsername: string | null
      bmcSecretEnc: string | null
      bmcSystemId?: string | null
      bmcInsecureSkipVerify?: boolean
    },
    now: Date
  ): Promise<{ fenced: boolean, reason: string }> {
    const mode = (node.haFencingMode || 'manual').toLowerCase()

    // Already confirmed fenced after the last heartbeat.
    if (node.fencedAt && (!node.lastHeartbeat || node.fencedAt.getTime() >= node.lastHeartbeat.getTime())) {
      return { fenced: true, reason: `already fenced at ${node.fencedAt.toISOString()}` }
    }

    if (mode === 'manual') {
      return {
        fenced: false,
        reason: `Node ${node.name} uses manual fencing. Operator confirmation is required before starting VMs on another host to prevent QCOW2 split-brain corruption.`
      }
    }

    if (mode === 'ipmi') {
      if (!node.bmcEndpoint || !node.bmcUsername || !node.bmcSecretEnc) {
        return {
          fenced: false,
          reason: `Node ${node.name} is configured for IPMI/Redfish fencing but BMC credentials are incomplete.`
        }
      }
      const res = await this.redfishClient.powerOff({
        endpoint: node.bmcEndpoint,
        username: node.bmcUsername,
        encryptedSecret: node.bmcSecretEnc,
        systemId: node.bmcSystemId ?? undefined,
        insecureSkipVerify: node.bmcInsecureSkipVerify === true
      })
      if (!res.ok || !res.confirmed) {
        return {
          fenced: false,
          reason: `Redfish STONITH PowerOff failed for node ${node.name}: ${res.error ?? 'unconfirmed'}`
        }
      }
      await this.prisma.node.update({
        where: { id: node.id },
        data: { fencedAt: now }
      })
      return { fenced: true, reason: 'Redfish STONITH PowerOff confirmed' }
    }

    if (mode === 'watchdog' || mode === 'self_fence') {
      const leaseExpiry = node.leaseExpiresAt ?? (
        node.lastHeartbeat ? new Date(node.lastHeartbeat.getTime() + this.staleAfterMs) : null
      )
      if (!leaseExpiry) {
        return {
          fenced: false,
          reason: `Node ${node.name} has no recorded lease expiry; refusing automatic failover.`
        }
      }
      const safeAfterMs = leaseExpiry.getTime() + this.leaseSafetyMarginMs
      if (now.getTime() < safeAfterMs) {
        return {
          fenced: false,
          reason: `Waiting for ${mode} lease safety margin (${safeAfterMs - now.getTime()}ms remaining).`
        }
      }
      await this.prisma.node.update({
        where: { id: node.id },
        data: { fencedAt: now }
      })
      return { fenced: true, reason: `${mode} lease expired + safety margin satisfied` }
    }

    return {
      fenced: false,
      reason: `Unknown haFencingMode "${node.haFencingMode}" on node ${node.name}; failing closed.`
    }
  }

  // ---------------------------------------------------------------------------
  // Single-VM atomic reassignment + cold restart
  // ---------------------------------------------------------------------------
  private async recoverSingleVm (
    vm: {
      id: string
      name: string
      status?: string
      cpuCores: number
      ramGB: number
      diskSizeGB: number
      poolId: string | null
      departmentId: string | null
      gpuPciAddress: string | null
    },
    deadNodeId: string,
    deadNodeName: string,
    fencingReason: string,
    now: Date,
    placement: NodePlacementService = new NodePlacementService(this.prisma)
  ): Promise<{ recovered: boolean, targetNodeId?: string, error?: string }> {
    const targetNodeId = await placement.chooseNodeForMachine(
      {
        cpuCores: vm.cpuCores,
        ramGB: vm.ramGB,
        diskSizeGB: vm.diskSizeGB,
        poolId: vm.poolId ?? undefined,
        strategy: vm.poolId ? 'spread' : 'balanced',
        requiresGpu: Boolean(vm.gpuPciAddress)
      },
      deadNodeId
    )

    if (!targetNodeId) {
      const error = `No healthy target node with sufficient capacity for VM ${vm.name} (${vm.cpuCores} vCPU, ${vm.ramGB} GB RAM)`
      await this.markMachinesStranded(deadNodeId, deadNodeName, [vm], error)
      return { recovered: false, error }
    }

    // Atomic ownership claim & reassignment guarded on expected non-locked status
    // (never steal a VM already 'moving' or 'deleting').
    const recoverableStatuses = ['running', 'error', 'off', 'stopped']
    const claimed = await this.prisma.machine.updateMany({
      where: {
        id: vm.id,
        nodeId: deadNodeId,
        status: { in: recoverableStatuses }
      },
      data: {
        nodeId: targetNodeId,
        status: MOVING_STATUS,
        haStranded: false
      }
    })

    if (claimed.count !== 1) {
      return { recovered: false, error: `VM ${vm.name} ownership or status already changed concurrently` }
    }

    try {
      // Prepare department L2 overlay on target node before booting VM (best-effort).
      if (vm.departmentId) {
        try {
          await this.overlayCoordinator.ensurePlacement(vm.departmentId, targetNodeId)
        } catch (overlayErr) {
          log.warn(`Overlay ensurePlacement failed for VM ${vm.name} on ${targetNodeId}: ${String(overlayErr)}`)
        }
      }

      const executor = await this.dispatcher.executorFor(vm.id)
      await executor.startVM(vm.id)

      await this.prisma.machine.update({
        where: { id: vm.id },
        data: {
          status: 'running',
          haStranded: false,
          haLastFailoverAt: now
        }
      })

      await this.recordSystemEvent(vm.id, {
        eventType: 'ha_failover',
        severity: 'info',
        title: `VM recovered via HA failover`,
        description: `VM ${vm.name} was automatically restarted on node ${targetNodeId} after node ${deadNodeName} went offline (${fencingReason}).`,
        metadata: {
          sourceNodeId: deadNodeId,
          sourceNodeName: deadNodeName,
          targetNodeId,
          fencing: fencingReason
        }
      }, now)

      log.info(`HA failover succeeded: VM ${vm.name} (${vm.id}) moved ${deadNodeName} -> ${targetNodeId}`)
      return { recovered: true, targetNodeId }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`HA failover startVM failed for VM ${vm.name} on target ${targetNodeId}: ${message}`)

      // Revert nodeId back to deadNodeId so retrying recovery on deadNodeId still
      // finds this VM instead of stranding it on the healthy target node.
      await this.prisma.machine.update({
        where: { id: vm.id },
        data: {
          nodeId: deadNodeId,
          status: 'error',
          haStranded: true
        }
      }).catch(() => { /* best effort */ })

      await this.recordSystemEvent(vm.id, {
        eventType: 'ha_failover_failed',
        severity: 'error',
        title: `HA failover failed for VM ${vm.name}`,
        description: `Failed to start VM ${vm.name} on target node ${targetNodeId} after ${deadNodeName} went offline: ${message}`,
        metadata: {
          sourceNodeId: deadNodeId,
          targetNodeId,
          error: message
        }
      }, now)

      return { recovered: false, targetNodeId, error: message }
    }
  }

  // ---------------------------------------------------------------------------
  // Stranded VM marking + operator notification
  // ---------------------------------------------------------------------------
  private async markMachinesStranded (
    nodeId: string,
    nodeName: string,
    machines: Array<{ id: string, name: string }>,
    reason: string
  ): Promise<string[]> {
    if (machines.length === 0) return []
    const now = this.now()
    const ids = machines.map(m => m.id)

    await this.prisma.machine.updateMany({
      where: { id: { in: ids } },
      data: { haStranded: true }
    })

    const eventRows = machines.map(vm => ({
      machineId: vm.id,
      eventType: 'ha_vm_stranded',
      severity: 'warning',
      title: `VM ${vm.name} stranded on offline node ${nodeName}`,
      description: reason,
      metadata: { nodeId, nodeName, reason } as any,
      timestamp: now
    }))
    try {
      if (typeof this.prisma.systemEvent.createMany === 'function') {
        await this.prisma.systemEvent.createMany({ data: eventRows })
      } else {
        for (const row of eventRows) {
          await this.prisma.systemEvent.create({ data: row })
        }
      }
    } catch (err) {
      log.warn(`Failed to batch-write ha_vm_stranded SystemEvents: ${String(err)}`)
    }

    await this.prisma.notification.create({
      data: {
        message: `[HA] Node ${nodeName} is offline with ${machines.length} stranded VM(s). ${reason}`
      }
    }).catch((err) => {
      log.warn(`Failed to create HA stranded notification: ${String(err)}`)
    })

    emitNodesChanged('update', { id: nodeId })
    return ids
  }

  // ---------------------------------------------------------------------------
  // Gateway Failover (ADR-N2)
  // ---------------------------------------------------------------------------
  async failoverDepartmentGateway (
    departmentId: string,
    departmentName: string,
    deadNodeId: string,
    reconcileOverlay = true
  ): Promise<string | null> {
    const now = this.now()
    const candidates = await this.prisma.node.findMany({
      where: {
        id: { not: deadNodeId },
        status: 'online',
        maintenanceMode: false,
        role: { not: 'witness' }
      },
      include: {
        underlay: true,
        machines: {
          select: {
            departmentId: true,
            cpuCores: true,
            ramGB: true,
            diskSizeGB: true
          }
        }
      }
    })

    const healthy = candidates
      .map(n => {
        const cap = calculateNodeCapacity(n, now)
        const deptVmCount = n.machines.filter(m => m.departmentId === departmentId).length
        return { node: n, cap, deptVmCount, hasUnderlay: Boolean(n.underlay) }
      })
      .filter(c => c.cap.health === 'online')
      .sort((a, b) => {
        if (a.hasUnderlay !== b.hasUnderlay) return a.hasUnderlay ? -1 : 1
        if (a.deptVmCount !== b.deptVmCount) return b.deptVmCount - a.deptVmCount
        if (a.cap.availableCores !== b.cap.availableCores) return b.cap.availableCores - a.cap.availableCores
        return b.cap.availableRamGB - a.cap.availableRamGB
      })

    const chosen = healthy[0]?.node ?? null
    if (!chosen) {
      log.error(`Gateway failover failed for department ${departmentName} (${departmentId}): no healthy candidate node`)
      return null
    }

    await this.prisma.department.update({
      where: { id: departmentId },
      data: { gatewayNodeId: chosen.id }
    })

    if (reconcileOverlay) {
      try {
        await this.overlayCoordinator.reconcileAll()
      } catch (err) {
        log.warn(`OverlayCoordinator.reconcileAll after gateway failover for dept ${departmentId} failed: ${String(err)}`)
      }
    }

    await this.prisma.notification.create({
      data: {
        message: `[HA] Department "${departmentName}" gateway failed over to node ${chosen.name}.`
      }
    }).catch(() => { /* best effort */ })

    emitNodesChanged('update', { id: chosen.id })
    log.info(`Gateway failover: department ${departmentName} (${departmentId}) moved ${deadNodeId} -> ${chosen.name} (${chosen.id})`)
    return chosen.id
  }

  private async recordSystemEvent (
    machineId: string,
    ev: {
      eventType: string
      severity: string
      title: string
      description: string
      metadata?: Record<string, unknown>
    },
    timestamp: Date
  ): Promise<void> {
    try {
      await this.prisma.systemEvent.create({
        data: {
          machineId,
          eventType: ev.eventType,
          severity: ev.severity,
          title: ev.title,
          description: ev.description,
          metadata: (ev.metadata ?? {}) as any,
          timestamp
        }
      })
    } catch (err) {
      log.warn(`Failed to write SystemEvent (${ev.eventType}) for machine ${machineId}: ${String(err)}`)
    }
  }
}

let singletonFailoverService: NodeFailoverService | null = null

export function getNodeFailoverService (prisma: PrismaClient): NodeFailoverService {
  if (!singletonFailoverService) {
    singletonFailoverService = new NodeFailoverService(prisma)
  }
  return singletonFailoverService
}
