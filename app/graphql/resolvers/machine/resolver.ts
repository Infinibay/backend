import logger from '@main/logger'
import jwt from 'jsonwebtoken'
import { Arg, Ctx, Int, Mutation, Query, Resolver } from 'type-graphql'
import { ApolloError, UserInputError } from '@utils/errors'
import { getJWTSecret } from '@utils/jwtAuth'
import { sanitizeErrorForUser } from '@utils/sanitizeError'
import { resolveConnectHost, hostFromHeader } from '@utils/resolveConnectHost'
import { getSpiceProxyService } from '../../../services/console/SpiceProxyService'
import {
  checkInfiniGpuHostHealth,
  getInfiniGpuSessionManager,
  InfiniGpuHostUnavailableError,
  notifyHostDaemonAttach,
  notifyHostDaemonVramPolicy
} from '../../../services/console/InfiniGpuSessionManager'
import {
  Machine,
  MachineOrderBy,
  CreateMachineInputType,
  GraphicConfigurationType,
  SuccessType,
  MachineStatus,
  CommandExecutionResponseType,
  UpdateMachineHardwareInput,
  UpdateMachineNameInput,
  UpdateMachineUserInput,
  MachineMigrationResultType,
  DomainJoinResultType,
  JoinDomainInput
} from './type'
import { UserType } from '../user/type'
import { MachineTemplateType } from '../machine_template/type'
import { DepartmentType } from '../department/type'
import { PaginationInputType } from '@utils/pagination'
import { InfinibayContext } from '@main/utils/context'
import { GraphicPortService } from '@utils/VirtManager/graphicPortService'

import { MachineLifecycleService } from '../../../services/machineLifecycleService'
import { getEventManager } from '../../../services/EventManager'
import { VMOperationsService } from '../../../services/VMOperationsService'
import { getVirtioSocketWatcherService } from '../../../services/VirtioSocketWatcherService'
import { isDiskOperationInProgress, GOLDEN_IMAGE_BUILD_BUSY_MESSAGE, MOVING_STATUS } from '../../../constants/machine-status'
import { getSocketService } from '../../../services/SocketService'
import { VMMoveService } from '../../../services/VMMoveService'
import { FirewallOrchestrationService } from '../../../services/firewall/FirewallOrchestrationService'
import { FirewallRuleService } from '../../../services/firewall/FirewallRuleService'
import { FirewallValidationService } from '../../../services/firewall/FirewallValidationService'
import { InfinizationFirewallService } from '../../../services/firewall/InfinizationFirewallService'
import { VMMigrationService } from '../../../services/node/VMMigrationService'
import { AgentStorageMigrationAdapter } from '../../../services/node/AgentStorageMigrationAdapter'
import { NodeDispatcher } from '../../../services/node/NodeDispatcher'
import { getConfiguredStorageProvider } from '../../../services/storage'
import { DomainJoinService } from '../../../services/DomainJoinService'
import { Machine as PrismaMachine, MachineTemplate as PrismaMachineTemplate, Department as PrismaDepartment, MachineConfiguration, Node as PrismaNode, PrismaClient } from '@prisma/client'
import { SafeUser } from '@utils/context'
import { Can } from '@main/permissions'
import { AUDIT_ACTIONS } from '@main/audit'

type MachineWithRelations = PrismaMachine & {
  configuration?: MachineConfiguration | null
  department?: PrismaDepartment | null
  template?: PrismaMachineTemplate | null
  user?: SafeUser | null
  node?: PrismaNode | null
}

async function transformMachine (prismaMachine: MachineWithRelations, prisma?: PrismaClient, requestHost?: string | null): Promise<Machine> {
  // Use included relations from Prisma query instead of individual DB lookups (fixes N+1)
  const user = prismaMachine.user ?? null
  const template = prismaMachine.template ?? null
  const department = prismaMachine.department ?? null
  // Client-facing SPICE/VNC connect host for the .vv file: the reachable IP of
  // the host that RUNS this VM (its Node.address), NOT the QEMU bind address
  // (which is 0.0.0.0/loopback after self-heal and is not dialable). See
  // resolveConnectHost for the full precedence.
  const graphicHost = resolveConnectHost({
    configuredHost: prismaMachine.configuration?.graphicHost,
    nodeAddress: prismaMachine.node?.address,
    envHost: process.env.GRAPHIC_HOST,
    requestHost
  })
  let graphicPort: number | undefined

  // Get graphic port from configuration if valid, regardless of VM status
  // This allows configuration.graphic to be available based on persisted config
  if (prismaMachine.configuration) {
    const storedPort = prismaMachine.configuration.graphicPort
    const storedProtocol = prismaMachine.configuration.graphicProtocol

    // Only use the port if both protocol and port are valid
    if (storedProtocol && storedPort !== null && storedPort > 0 && storedPort <= 65535) {
      graphicPort = storedPort
    } else if (prismaMachine.status === 'running' && prisma) {
      // Fallback: try to get from GraphicPortService if VM is running
      // Only when the stored config is invalid and prisma is available
      try {
        const protocol = storedProtocol || 'vnc'
        const fetchedPort = await new GraphicPortService(prisma).getGraphicPort(prismaMachine.internalName, protocol)
        // If port is invalid (-1), log warning and leave undefined
        if (fetchedPort === -1) {
          logger.warn(`Invalid graphics port (-1) for running VM ${prismaMachine.internalName}. Configuration may be corrupted.`)
        } else {
          graphicPort = fetchedPort
        }
      } catch (e) {
        logger.info(`Could not get graphic port for VM ${prismaMachine.internalName}:`, e)
      }
    }
  }

  // Build the configuration JSON the UI reads. Surface the install/create failure
  // reason (lastError) WHENEVER it is set — not just when the VM is running — so an
  // errored VM shows WHY it failed instead of silently looking broken. The SPICE/VNC
  // `graphic` URL is only added when there is a live display (graphicPort > 0).
  let configurationField: Record<string, unknown> | null = null
  if (prismaMachine.configuration) {
    const cfg: Record<string, unknown> = {}
    if (prismaMachine.configuration.lastError) {
      // Redact host paths / raw command stderr before exposing to the (possibly
      // non-admin) VM owner — the full detail stays in the DB + server logs.
      cfg.lastError = sanitizeErrorForUser(prismaMachine.configuration.lastError)
    }
    if (graphicPort && graphicPort > 0) {
      const protocol = prismaMachine.configuration.graphicProtocol || 'vnc'
      // Never embed graphicPassword in configuration.graphic (exposed by vm:view
      // list/detail queries). Console credentials are served exclusively via the
      // graphicConnection query gated by @Can('vm:console').
      cfg.graphic = `${protocol}://${graphicHost}:${graphicPort}`
    }
    if (prismaMachine.configuration.graphicProtocol) {
      cfg.graphicProtocol = prismaMachine.configuration.graphicProtocol
    }
    if (prismaMachine.configuration.gpuMode) {
      cfg.gpuMode = prismaMachine.configuration.gpuMode
    }
    if (prismaMachine.configuration.gpuRenderNode) {
      cfg.gpuRenderNode = prismaMachine.configuration.gpuRenderNode
    }
    if (prismaMachine.configuration.gpuVramMinMb != null) {
      cfg.gpuVramMinMb = prismaMachine.configuration.gpuVramMinMb
    }
    if (prismaMachine.configuration.gpuVramMaxMb != null) {
      cfg.gpuVramMaxMb = prismaMachine.configuration.gpuVramMaxMb
    }
    if (Object.keys(cfg).length > 0) configurationField = cfg
  }

  return {
    ...prismaMachine,
    userId: prismaMachine.userId || null,
    departmentId: prismaMachine.departmentId || null, // Explicitly include departmentId
    templateId: prismaMachine.templateId || null,
    nodeId: prismaMachine.nodeId || null,
    user: user
      ? {
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        role: user.role,
        createdAt: user.createdAt
      } as UserType
      : undefined,
    template: template
      ? {
        // Return ALL persisted fields so Apollo's normalized cache doesn't
        // overwrite the template entity with nulls when this resolver is
        // reached from createMachine / machine queries — that used to make
        // blueprints "disappear" from the wizard until a hard refresh
        // (categoryId went null → templatesByCategory grouped under null).
        id: template.id,
        name: template.name,
        description: template.description,
        cores: template.cores,
        ram: template.ram,
        storage: template.storage,
        createdAt: template.createdAt,
        categoryId: template.categoryId ?? null,
        osType: template.osType ?? null,
        wallpaperUrl: template.wallpaperUrl ?? null,
        powerPlan: template.powerPlan ?? null,
        encryptDisk: template.encryptDisk ?? null
      } as MachineTemplateType
      : undefined,
    department: department
      ? {
        id: department.id,
        name: department.name,
        createdAt: department.createdAt,
        internetSpeed: department.internetSpeed,
        ipSubnet: department.ipSubnet,
        privateDnsEnabled: department.privateDnsEnabled ?? true,
        privateDnsDomain: department.privateDnsDomain || undefined
      } as DepartmentType
      : undefined,
    configuration: configurationField,
    status: prismaMachine.status as MachineStatus,
    setupComplete: prismaMachine.configuration?.setupComplete ?? false
  }
}

@Resolver()
export class MachineQueries {
  private debug = logger.child({ module: 'machine-queries' })

  @Query(() => Machine, { nullable: true })
  @Can('vm:view', { id: (a) => a.id })
  async machine (
    @Arg('id') id: string,
    @Ctx() { prisma, req }: InfinibayContext
  ): Promise<Machine | null> {
    const prismaMachine = await prisma.machine.findFirst({
      where: { id },
      include: { configuration: true, department: true, template: true, user: true, node: true }
    })
    const requestHost = hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    return prismaMachine ? await transformMachine(prismaMachine, prisma, requestHost) : null
  }

  @Query(() => [Machine])
  @Can('vm:view')
  async machines (
    @Arg('pagination', { nullable: true }) pagination: PaginationInputType,
    @Arg('orderBy', { nullable: true }) orderBy: MachineOrderBy,
    @Ctx() ctx: InfinibayContext
  ): Promise<Machine[]> {
    const { prisma } = ctx
    const whereClause = await ctx.scopedWhere!('vm:view')
    const order = { [(orderBy?.fieldName ?? 'createdAt')]: orderBy?.direction ?? 'desc' }

    // Clamp an explicitly-supplied page size so a single request can't ask Prisma
    // for billions of rows (each pulling 5 relations + a possible libvirt lookup
    // in transformMachine) — DoS via `machines(pagination: { take: 2e9 })`. When
    // pagination is omitted we intentionally keep the prior "return all in-scope"
    // behavior (existing clients depend on it).
    const take = pagination?.take != null ? Math.min(Math.max(pagination.take, 1), 1000) : undefined
    const skip = pagination?.skip != null ? Math.max(pagination.skip, 0) : undefined

    const prismaMachines = await prisma.machine.findMany({
      take,
      skip,
      orderBy: [order],
      where: whereClause,
      include: { configuration: true, department: true, template: true, user: true, node: true }
    })

    const requestHost = hostFromHeader(ctx.req?.headers['x-forwarded-host'] ?? ctx.req?.headers.host)
    return Promise.all(prismaMachines.map(m => transformMachine(m, prisma, requestHost)))
  }

  // Machines currently mid cross-node migration (status-as-lock 'moving'). The migration
  // itself runs on a detached worker and streams progress ONLY over Socket.IO
  // (MigrationEventManager) — nothing durable is written per-event, so a client that
  // reloads mid-move has no live task to show. This query lets the frontend re-seed the
  // header's background-tasks dropdown on load (an indeterminate "Moving…" entry that the
  // next live 'migrations' event refines with the real phase/percent). Scoped to what the
  // caller may view, same as `machines`.
  @Query(() => [Machine])
  @Can('vm:view')
  async activeMigrations (
    @Ctx() ctx: InfinibayContext
  ): Promise<Machine[]> {
    const { prisma } = ctx
    const scopedWhere = await ctx.scopedWhere!('vm:view')
    const prismaMachines = await prisma.machine.findMany({
      where: { AND: [scopedWhere, { status: MOVING_STATUS }] },
      include: { configuration: true, department: true, template: true, user: true, node: true }
    })
    const requestHost = hostFromHeader(ctx.req?.headers['x-forwarded-host'] ?? ctx.req?.headers.host)
    return Promise.all(prismaMachines.map(m => transformMachine(m, prisma, requestHost)))
  }

  @Query(() => GraphicConfigurationType, { nullable: true })
  @Can('vm:console', { id: (a) => a.id })
  async graphicConnection (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<GraphicConfigurationType | null> {
    const { prisma, req, user } = context
    const machine = await prisma.machine.findFirst({
      where: { id },
      include: { configuration: true, department: true, template: true, user: true, node: true }
    })

    if (!machine || !machine.configuration) return null

    // Refuse to hand out a console link while the desktop is frozen for a golden-image
    // build. The capture power-cycles the VM to seal it, so mid-capture its status is
    // legitimately 'running' and the console would otherwise be reachable — letting a
    // user log in and interfere with (or be sanitized away by) the in-guest sealing.
    if (machine.goldenImageBuildId != null) {
      throw new UserInputError(GOLDEN_IMAGE_BUILD_BUSY_MESSAGE)
    }

    const port = await new GraphicPortService(prisma).getGraphicPort(machine.internalName, machine.configuration.graphicProtocol || 'vnc')

    // Validate port - detect corrupted configuration
    if (port === -1) {
      this.debug.error(`Invalid graphics port for VM ${machine.id} (${machine.name}): port=-1. Configuration may be corrupted.
        - internalName: ${machine.internalName}
        - storedProtocol: ${machine.configuration.graphicProtocol}
        - storedPort: ${machine.configuration.graphicPort}
        - storedHost: ${machine.configuration.graphicHost}
        - vmStatus: ${machine.status}`)

      throw new UserInputError(
        'Graphics connection not available. The VM graphics configuration may be corrupted. Try restarting the VM or contact an administrator.'
      )
    }

    const storedProtocol = machine.configuration.graphicProtocol || 'vnc'
    const password = machine.configuration.graphicPassword || ''
    const infiniGpuEnabled = (process.env.INFINIGPU_ENABLED ?? 'false').toLowerCase() === 'true'
    const fallbackProtocol = storedProtocol === 'infinigpu' ? 'spice' : storedProtocol

    // The address the CLIENT dials is always the master (where the relay runs),
    // resolved from the host it reached the API on (never the node — that is the
    // upstream). configuredHost/nodeAddress are intentionally omitted here.
    const ingressHost = resolveConnectHost({
      envHost: process.env.GRAPHIC_HOST,
      requestHost: hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
    })

    // The UPSTREAM is where the VM's SPICE server actually listens. For a VM on
    // the master that is loopback (QEMU binds 0.0.0.0/lo locally); for a VM on a
    // remote compute node it is that node's reachable address. Both are resolved
    // server-side — never from client input — so the relay can only ever forward
    // to this one VM's console (no open relay / SSRF).
    const isLocal = machine.node == null || machine.node.role === 'master'
    const upstreamHost = isLocal ? '127.0.0.1' : (machine.node?.address ?? '')

    // Build SPICE/VNC fallback link first so InfiniGPU sessions can advertise
    // fallbackSpiceAvailable and seamlessly degrade if InfiniGPU is disabled/unavailable.
    let fallbackLink: string
    const proxyEnabled = (process.env.SPICE_PROXY_ENABLED ?? '1') !== '0'
    if (proxyEnabled) {
      if (!isLocal && (upstreamHost === '' || upstreamHost === '0.0.0.0')) {
        throw new UserInputError('Console unavailable: the node hosting this VM has no reachable address yet.')
      }
      try {
        const session = await getSpiceProxyService().ensureSession(id, upstreamHost, port)
        fallbackLink = `${fallbackProtocol}://${ingressHost}:${session.listenPort}`
      } catch (err) {
        // The relay is an enhancement, not a hard dependency: on capacity/bind
        // failure fall back to a direct link so the console still works where the
        // node is directly reachable.
        this.debug.warn(`SPICE proxy session failed for VM ${id}, falling back to direct: ${(err as Error).message}`)
        const directHost = resolveConnectHost({
          configuredHost: machine.configuration.graphicHost,
          nodeAddress: machine.node?.address,
          envHost: process.env.GRAPHIC_HOST,
          requestHost: hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
        })
        fallbackLink = `${fallbackProtocol}://${directHost}:${port}`
      }
    } else {
      // Direct fallback (proxy disabled or unavailable): dial the hosting host.
      const directHost = resolveConnectHost({
        configuredHost: machine.configuration.graphicHost,
        nodeAddress: machine.node?.address,
        envHost: process.env.GRAPHIC_HOST,
        requestHost: hostFromHeader(req?.headers['x-forwarded-host'] ?? req?.headers.host)
      })
      fallbackLink = `${fallbackProtocol}://${directHost}:${port}`
    }

    // InfiniGPU ephemeral signed session ticket when enabled & configured
    if (storedProtocol === 'infinigpu' && infiniGpuEnabled) {
      const hostHealth = await checkInfiniGpuHostHealth()
      if (!hostHealth.healthy) {
        const unavailableErr = new InfiniGpuHostUnavailableError(
          hostHealth.url,
          hostHealth.reason ?? 'unreachable'
        )
        this.debug.warn(
          `Refusing InfiniGPU ticket for VM ${id}: infinigpu-host unreachable at ${hostHealth.url} (${hostHealth.reason ?? 'unreachable'})`
        )
        throw new ApolloError(unavailableErr.message, 'SERVICE_UNAVAILABLE', {
          service: 'infinigpu-host',
          healthUrl: hostHealth.url,
          reason: hostHealth.reason ?? 'unreachable'
        })
      }
      try {
        const session = getInfiniGpuSessionManager().createSession({
          machineId: machine.id,
          userId: user?.id ?? null,
          renderNode: machine.configuration.gpuRenderNode ?? null,
          fallbackSpiceLink: fallbackLink
        })
        await notifyHostDaemonAttach(
          machine.id,
          port,
          machine.configuration.gpuRenderNode ?? null,
          machine.configuration.qmpSocketPath ?? null
        )
        const infiniGpuPort = Number.parseInt(process.env.INFINIGPU_TCP_PORT ?? '9443', 10) || 9443
        await context.audit?.record({
          action: AUDIT_ACTIONS.INFINIGPU_SESSION_STARTED,
          resourceType: 'machine',
          resourceId: machine.id,
          resourceName: machine.name,
          departmentId: machine.departmentId ?? null,
          departmentName: machine.department?.name ?? null,
          summary: `Started InfiniGPU session for VM "${machine.name}"`,
          metadata: { protocol: 'infinigpu' }
        }).catch(() => {})
        const normalizedHost = ingressHost.trim().toLowerCase().replace(/^\[|\]$/g, '')
        const isLoopback = normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1'
        const useTls = isLoopback
          ? Boolean(process.env.INFINIGPU_TLS_CERT?.trim()) || process.env.INFINIGPU_TLS_ENABLED === 'true'
          : true
        let authQuerySuffix = ''
        if (user?.id && user?.role) {
          try {
            const clientAuthToken = jwt.sign(
              { userId: user.id, userRole: user.role, role: user.role },
              getJWTSecret(),
              { expiresIn: '8h' }
            )
            const fwdProtoRaw = req?.headers['x-forwarded-proto']
            const fwdProto = typeof fwdProtoRaw === 'string'
              ? fwdProtoRaw.split(',')[0].trim().toLowerCase()
              : (req?.secure ? 'https' : 'http')
            const apiProto = isLoopback ? (fwdProto === 'https' ? 'https' : 'http') : 'https'
            const reqHostHeader = typeof req?.headers['x-forwarded-host'] === 'string'
              ? req.headers['x-forwarded-host'].split(',')[0].trim()
              : (typeof req?.headers.host === 'string' ? req.headers.host.trim() : '')
            const apiPort = process.env.PORT ?? '4000'
            const apiAuthority = reqHostHeader || `${ingressHost}:${apiPort}`
            const apiOrigin = `${apiProto}://${apiAuthority}`
            authQuerySuffix = `&api=${encodeURIComponent(apiOrigin)}&token=${encodeURIComponent(clientAuthToken)}`
          } catch (tokenErr) {
            this.debug.warn(`Failed to mint client auth token for VM ${id}: ${(tokenErr as Error).message}`)
          }
        }
        return {
          link: `infinibay://connect?host=${encodeURIComponent(ingressHost)}&port=${infiniGpuPort}&vm=${encodeURIComponent(machine.id)}&ticket=${encodeURIComponent(session.ticket)}&name=${encodeURIComponent((machine.name ?? machine.id).slice(0, 64))}${useTls ? '' : '&tls=0'}${authQuerySuffix}`,
          password: '',
          protocol: 'infinigpu'
        }
      } catch (err) {
        this.debug.warn(`InfiniGPU session minting failed for VM ${id}, falling back to SPICE: ${(err as Error).message}`)
      }
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.INFINIGPU_CONSOLE_OPENED,
      resourceType: 'machine',
      resourceId: machine.id,
      resourceName: machine.name,
      departmentId: machine.departmentId ?? null,
      departmentName: machine.department?.name ?? null,
      summary: `Opened ${fallbackProtocol} console for VM "${machine.name}"`,
      metadata: { protocol: fallbackProtocol }
    }).catch(() => {})

    return {
      link: fallbackLink,
      password,
      protocol: fallbackProtocol
    }
  }
}

@Resolver()
export class MachineMutations {
  private debug = logger.child({ module: 'machine-mutations' })

  @Mutation(() => Machine)
  @Can('vm:create')
  async createMachine (
    @Arg('input') input: CreateMachineInputType,
    @Ctx() context: InfinibayContext
  ): Promise<Machine> {
    const { prisma, user } = context
    const lifecycleService = new MachineLifecycleService(prisma, user)
    const newMachine = await lifecycleService.createMachine(input)

    // Trigger real-time event for VM creation
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('vms', 'create', newMachine, user?.id)
      logger.info(`🎯 Triggered real-time event: vms:create for machine ${newMachine.id}`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_CREATED,
      resourceType: 'machine',
      resourceId: newMachine.id,
      resourceName: newMachine.name,
      departmentId: newMachine.departmentId ?? null,
      summary: `Created VM "${newMachine.name}"`,
      metadata: { os: newMachine.os, templateId: newMachine.templateId, cpuCores: newMachine.cpuCores, ramGB: newMachine.ramGB }
    }).catch(() => {})

    // Transform the machine to include all necessary fields
    return transformMachine(newMachine, prisma)
  }

  @Mutation(() => Machine)
  @Can('vm:edit', { id: (a) => a.input.id, scopeVia: 'vm' })
  async updateMachineHardware (
    @Arg('input') input: UpdateMachineHardwareInput,
    @Ctx() context: InfinibayContext
  ): Promise<Machine> {
    const { prisma, user } = context
    const beforeMachine = await prisma.machine.findUnique({
      where: { id: input.id },
      select: { cpuCores: true, ramGB: true, configuration: { select: { assignedGpuBus: true } } }
    }).catch(() => null)
    const lifecycleService = new MachineLifecycleService(prisma, user)
    const updatedMachine = await lifecycleService.updateMachineHardware(input)

    // Trigger real-time event for VM hardware update
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('vms', 'update', updatedMachine, user?.id)
      logger.info(`🎯 Triggered real-time event: vms:update for machine ${input.id}`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_UPDATED,
      resourceType: 'machine',
      resourceId: updatedMachine.id,
      resourceName: updatedMachine.name,
      departmentId: updatedMachine.departmentId ?? null,
      summary: `Updated hardware for VM "${updatedMachine.name}"`,
      changes: beforeMachine
        ? {
          before: {
            cpuCores: beforeMachine.cpuCores,
            ramGB: beforeMachine.ramGB,
            assignedGpuBus: beforeMachine.configuration?.assignedGpuBus ?? null
          },
          after: {
            cpuCores: updatedMachine.cpuCores,
            ramGB: updatedMachine.ramGB,
            assignedGpuBus: (updatedMachine as MachineWithRelations).configuration?.assignedGpuBus ?? null
          }
        }
        : undefined
    }).catch(() => {})

    return transformMachine(updatedMachine, prisma)
  }

  @Mutation(() => Machine)
  @Can('vm:edit', { id: (a) => a.machineId, scopeVia: 'vm' })
  async updateMachineGpuVram (
    @Arg('machineId') machineId: string,
    @Arg('gpuVramMinMb', () => Int) gpuVramMinMb: number,
    @Arg('gpuVramMaxMb', () => Int) gpuVramMaxMb: number,
    @Ctx() context: InfinibayContext
  ): Promise<Machine> {
    const { prisma, user } = context
    if (
      !Number.isInteger(gpuVramMinMb) ||
      !Number.isInteger(gpuVramMaxMb) ||
      gpuVramMinMb < 512 ||
      gpuVramMaxMb < gpuVramMinMb ||
      gpuVramMaxMb > 262144
    ) {
      throw new UserInputError(
        'Invalid GPU VRAM bounds: require integers with 512 <= gpuVramMinMb <= gpuVramMaxMb'
      )
    }

    const existing = await prisma.machine.findUnique({
      where: { id: machineId },
      include: { configuration: true }
    })
    if (!existing) {
      throw new UserInputError(`Machine ${machineId} not found`)
    }

    await prisma.machineConfiguration.upsert({
      where: { machineId },
      update: {
        gpuVramMinMb,
        gpuVramMaxMb,
        ...(existing.configuration?.gpuMode ? {} : { gpuMode: 'shared' })
      },
      create: {
        machineId,
        gpuMode: 'shared',
        gpuVramMinMb,
        gpuVramMaxMb
      }
    })

    // Notify infinigpu-host daemon live (best-effort) so active elastic leases update immediately.
    await notifyHostDaemonVramPolicy(machineId, gpuVramMinMb, gpuVramMaxMb)

    const updatedMachine = await prisma.machine.findUniqueOrThrow({
      where: { id: machineId },
      include: {
        configuration: true,
        department: true,
        template: true,
        user: true,
        node: true
      }
    })

    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('vms', 'update', updatedMachine, user?.id)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event for GPU VRAM update:', eventError)
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.INFINIGPU_GPU_ASSIGNED,
      resourceType: 'machine',
      resourceId: updatedMachine.id,
      resourceName: updatedMachine.name,
      departmentId: updatedMachine.departmentId ?? null,
      departmentName: updatedMachine.department?.name ?? null,
      summary: `Updated GPU VRAM policy for VM "${updatedMachine.name}" (${gpuVramMinMb}-${gpuVramMaxMb} MB)`,
      changes: {
        before: {
          gpuVramMinMb: existing.configuration?.gpuVramMinMb ?? null,
          gpuVramMaxMb: existing.configuration?.gpuVramMaxMb ?? null
        },
        after: {
          gpuVramMinMb,
          gpuVramMaxMb
        }
      }
    }).catch(() => {})

    return transformMachine(updatedMachine, prisma)
  }

  @Mutation(() => Machine)
  @Can('vm:edit', { id: (a) => a.input.id, scopeVia: 'vm' })
  async updateMachineName (
    @Arg('input') input: UpdateMachineNameInput,
    @Ctx() context: InfinibayContext
  ): Promise<Machine> {
    const { prisma, user } = context
    const beforeName = await prisma.machine.findUnique({ where: { id: input.id }, select: { name: true } }).catch(() => null)
    const lifecycleService = new MachineLifecycleService(prisma, user)
    const updatedMachine = await lifecycleService.updateMachineName(input)

    // Trigger real-time event for VM name update
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('vms', 'update', updatedMachine, user?.id)
      logger.info(`🎯 Triggered real-time event: vms:update for machine ${input.id} (name update)`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_UPDATED,
      resourceType: 'machine',
      resourceId: updatedMachine.id,
      resourceName: updatedMachine.name,
      departmentId: updatedMachine.departmentId ?? null,
      summary: beforeName ? `Renamed VM "${beforeName.name}" to "${updatedMachine.name}"` : `Renamed VM to "${updatedMachine.name}"`,
      changes: beforeName ? { before: { name: beforeName.name }, after: { name: updatedMachine.name } } : undefined
    }).catch(() => {})

    return transformMachine(updatedMachine, prisma)
  }

  @Mutation(() => Machine)
  @Can('vm:assign', { id: (a) => a.input.id, scopeVia: 'vm' })
  async updateMachineUser (
    @Arg('input') input: UpdateMachineUserInput,
    @Ctx() context: InfinibayContext
  ): Promise<Machine> {
    const { prisma, user } = context
    const beforeUser = await prisma.machine.findUnique({ where: { id: input.id }, select: { userId: true } }).catch(() => null)
    const lifecycleService = new MachineLifecycleService(prisma, user)
    const updatedMachine = await lifecycleService.updateMachineUser(input)

    // Trigger real-time event for VM user assignment update
    try {
      const eventManager = getEventManager()
      await eventManager.dispatchEvent('vms', 'update', updatedMachine, user?.id)
      logger.info(`🎯 Triggered real-time event: vms:update for machine ${input.id} (user assignment update)`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_ASSIGNED,
      resourceType: 'machine',
      resourceId: updatedMachine.id,
      resourceName: updatedMachine.name,
      departmentId: updatedMachine.departmentId ?? null,
      summary: `Updated user assignment for VM "${updatedMachine.name}"`,
      changes: {
        before: { userId: beforeUser?.userId ?? null },
        after: { userId: updatedMachine.userId ?? null }
      }
    }).catch(() => {})

    return transformMachine(updatedMachine, prisma)
  }

  @Mutation(() => MachineMigrationResultType)
  @Can('vm:migrate', { id: (a) => a.id, scopeVia: 'vm' })
  async migrateMachineToNode (
    @Arg('id') id: string,
    @Arg('targetNodeId') targetNodeId: string,
    @Ctx() context: InfinibayContext
  ): Promise<MachineMigrationResultType> {
    const { prisma, user } = context
    // Local (non-shared) storage: physically copy the disk to the target node over
    // the mTLS disk channel (Phase 3). Shared storage needs no copy — the disk is
    // already reachable from the target — so we skip the adapter entirely.
    // Source shared-ness through the StorageProvider abstraction (DB config first,
    // then env) rather than reading INFINIBAY_SHARED_STORAGE inline. The decision
    // is passed to VMMigrationService as an explicit storageMode override below.
    const triggeredBy = user?.id
    const sharedStorage = (await getConfiguredStorageProvider(prisma)).isShared()
    // The dispatcher doubles as the liveness probe (executorFor → getVMStatus on the
    // owning node) so migration refuses to move a disk out from under a live qemu.
    const livenessProbe = new NodeDispatcher(prisma)
    const migrationService = sharedStorage
      ? new VMMigrationService(prisma, { storageMode: 'shared', livenessProbe })
      : new VMMigrationService(prisma, { storageAdapter: new AgentStorageMigrationAdapter(prisma), livenessProbe })

    // ── Synchronous begin: validate + atomically claim the VM as 'moving' ─────────
    // Validation failures (VM not stopped, node in maintenance, insufficient capacity,
    // busy) throw here and surface as a GraphQL error, exactly as before — fast
    // pre-flight, no work done. But a multi-GB disk copy blows past any HTTP/client
    // timeout, so the ACTUAL relocation runs on a detached worker and the outcome is
    // delivered over Socket.IO ('migrations' resource: started → progress → completed|failed).
    const begin = await migrationService.beginStoppedMachineMigration(id, targetNodeId)

    const emitVmUpdate = async (): Promise<void> => {
      try {
        const updatedMachine = await prisma.machine.findUnique({
          where: { id },
          include: { configuration: true, department: true, template: true, user: true }
        })
        if (updatedMachine) {
          await getEventManager().dispatchEvent('vms', 'update', updatedMachine, triggeredBy)
        }
      } catch (eventError) {
        logger.error('Failed to trigger vms:update after migration:', eventError)
      }
    }

    if (begin.alreadyOnTarget) {
      // Nothing to move — the VM already lives on the requested node.
      return { accepted: true, success: true, machineId: id, sourceNodeId: begin.sourceNodeId, targetNodeId }
    }

    // The row is now claimed as 'moving'. Announce the start and run the long copy on a
    // detached worker. completeStartedMigration commits+releases the claim on success or
    // releases it and throws on failure — either way we emit a terminal event and refresh
    // the VM row. The startup reconcile (reconcileOrphanedMoveMarkers) is the backstop if
    // this process dies mid-copy, resetting the stranded 'moving' row back to its status.
    getEventManager().dispatchEvent('migrations', 'started', {
      id, vmId: id, sourceNodeId: begin.sourceNodeId, targetNodeId
    }, triggeredBy).catch((e) => logger.warn(`migrations:started dispatch failed: ${String(e)}`))

    const migratingMachine = await prisma.machine.findUnique({
      where: { id },
      select: { name: true, departmentId: true }
    }).catch(() => null)
    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_MIGRATED,
      resourceType: 'machine',
      resourceId: id,
      resourceName: migratingMachine?.name ?? null,
      departmentId: migratingMachine?.departmentId ?? null,
      summary: `Started migration of VM "${migratingMachine?.name ?? id}" to node ${targetNodeId}`,
      metadata: { sourceNodeId: begin.sourceNodeId, targetNodeId }
    }).catch(() => {})

    // Coarse operator-visible progress log (every ~10%), so a migration's real byte
    // movement is legible in the backend logs — not just the coarse phase transitions.
    let lastLoggedDecile = -1
    void (async () => {
      try {
        await migrationService.completeStartedMigration({
          machineId: id,
          sourceNodeId: begin.sourceNodeId,
          targetNodeId,
          priorStatus: begin.priorStatus,
          diskPaths: begin.diskPaths,
          onPhase: (phase) => {
            getEventManager().dispatchEvent('migrations', 'progress', {
              id, vmId: id, phase, sourceNodeId: begin.sourceNodeId, targetNodeId
            }, triggeredBy).catch(() => {})
          },
          onProgress: ({ transferred, total }) => {
            // Byte-level 'copying' progress (throttled by the adapter) — carries the
            // real X/Y so the UI shows an actual filling bar, not a frozen phase label.
            getEventManager().dispatchEvent('migrations', 'progress', {
              id, vmId: id, phase: 'copying', transferred, total, sourceNodeId: begin.sourceNodeId, targetNodeId
            }, triggeredBy).catch(() => {})
            if (total > 0) {
              const decile = Math.floor((transferred / total) * 10)
              if (decile > lastLoggedDecile) {
                lastLoggedDecile = decile
                logger.info(`Migration ${id}: copy ${Math.round((transferred / total) * 100)}% (${transferred}/${total} bytes)`)
              }
            }
          }
        })
        getEventManager().dispatchEvent('migrations', 'completed', {
          id, vmId: id, success: true, sourceNodeId: begin.sourceNodeId, targetNodeId
        }, triggeredBy).catch(() => {})
        logger.info(`Migration ${id}: completed → node ${targetNodeId}`)
        await emitVmUpdate()
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logger.error(`Migration ${id} failed (background): ${message}`)
        getEventManager().dispatchEvent('migrations', 'failed', {
          id, vmId: id, success: false, sourceNodeId: begin.sourceNodeId, targetNodeId, error: message
        }, triggeredBy).catch(() => {})
        // completeStartedMigration already released the 'moving' claim; refresh the row so
        // the UI sees the VM back at its prior status on the source node.
        await emitVmUpdate()
      }
    })()

    return { accepted: true, success: true, machineId: id, sourceNodeId: begin.sourceNodeId, targetNodeId }
  }

  @Mutation(() => SuccessType)
  @Can('vm:power', { id: (a) => a.id, scopeVia: 'vm' })
  async powerOn (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    return this.changeMachineState(id, context.prisma, context.user, 'powerOn', 'running', context)
  }

  @Mutation(() => SuccessType)
  @Can('vm:power', { id: (a) => a.id, scopeVia: 'vm' })
  async powerOff (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    return this.changeMachineState(id, context.prisma, context.user, 'shutdown', 'off', context)
  }

  @Mutation(() => SuccessType)
  @Can('vm:power', { id: (a) => a.id, scopeVia: 'vm' })
  async suspend (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    return this.changeMachineState(id, context.prisma, context.user, 'suspend', 'suspended', context)
  }

  /**
   * Join a running VM to the Active Directory / LDAP domain configured on an
   * IdentityProvider. Admin-only: it changes machine identity and uses the
   * provider's bind credentials. The actual join runs inside the guest via
   * the infiniservice JoinDomain command; state is persisted on the VM's
   * configuration and surfaced over the 'vms' event channel.
   */
  @Mutation(() => DomainJoinResultType)
  @Can('vm:joinDomain', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async joinVmToDomain (
    @Arg('input') input: JoinDomainInput,
    @Ctx() context: InfinibayContext
  ): Promise<DomainJoinResultType> {
    // When the caller doesn't supply BOTH username and password, the join falls
    // back to the IdentityProvider's stored bind secret — gate that on 'use'.
    const usesStoredBindSecret = !(input.username && input.password)
    if (usesStoredBindSecret) {
      await context.assertCan!('identityProvider:use')
    }

    // Refuse while the desktop is frozen for a golden-image build: a domain join can
    // restart the guest, which would interrupt the capture's seal-boot on the same disk.
    const target = await context.prisma.machine.findUnique({
      where: { id: input.machineId },
      select: { goldenImageBuildId: true, name: true, departmentId: true }
    })
    if (target?.goldenImageBuildId != null) {
      throw new UserInputError(GOLDEN_IMAGE_BUILD_BUSY_MESSAGE)
    }

    const service = new DomainJoinService(context.prisma)
    const result = await service.joinMachineToDomain({
      machineId: input.machineId,
      identityProviderId: input.identityProviderId,
      username: input.username,
      password: input.password,
      ou: input.ou,
      computerName: input.computerName,
      restartAfter: input.restartAfter ?? false,
      triggeredBy: context.user?.id
    })
    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_DOMAIN_JOINED,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      errorMessage: result.success ? null : result.message,
      resourceType: 'machine',
      resourceId: input.machineId,
      resourceName: target?.name ?? null,
      departmentId: target?.departmentId ?? null,
      summary: `Joined VM "${target?.name ?? input.machineId}" to domain`,
      metadata: { identityProviderId: input.identityProviderId, ou: input.ou, computerName: input.computerName }
    }).catch(() => {})
    return result
  }

  /**
   * Destroys a virtual machine and cleans up associated resources.
   *
   * @param id - The ID of the machine to destroy.
   * @param prisma - The Prisma client for database operations.
   * @param user - The current user context.
   * @returns A SuccessType indicating the result of the operation.
   */
  @Mutation(() => SuccessType)
  @Can('vm:delete', { id: (a) => a.id, scopeVia: 'vm' })
  async destroyMachine (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    const { prisma, user } = context
    const snapshotBeforeDelete = await prisma.machine.findUnique({
      where: { id },
      select: { name: true, departmentId: true, department: { select: { name: true } } }
    }).catch(() => null)
    const lifecycleService = new MachineLifecycleService(prisma, user)
    const result = await lifecycleService.destroyMachine(id, {
      background: true,
      onDeleted: async () => {
        try {
          const eventManager = getEventManager()
          await eventManager.dispatchEvent('vms', 'delete', { id }, user?.id)
          logger.info(`🎯 Triggered real-time event: vms:delete for machine ${id}`)
        } catch (eventError) {
          logger.error('Failed to trigger real-time event:', eventError)
        }
      },
      onFailed: async (errMsg: string) => {
        logger.error(`Background destroyMachine failed for ${id}: ${errMsg}`)
        try {
          const failedMachine = await prisma.machine.findUnique({ where: { id } })
          if (failedMachine) {
            const eventManager = getEventManager()
            await eventManager.dispatchEvent('vms', 'update', failedMachine, user?.id)
          }
        } catch (eventError) {
          logger.error('Failed to trigger real-time event on destroy failure:', eventError)
        }
      }
    })

    // Notify clients immediately that the VM transitioned to DELETING so the UI
    // closes the modal and updates the row without waiting for disk/ISO removal.
    if (result.success) {
      try {
        const eventManager = getEventManager()
        await eventManager.dispatchEvent('vms', 'update', { id, status: 'deleting' }, user?.id)
      } catch (eventError) {
        logger.error('Failed to trigger real-time deleting event:', eventError)
      }
      await context.audit?.record({
        action: AUDIT_ACTIONS.DESKTOP_DELETED,
        resourceType: 'machine',
        resourceId: id,
        resourceName: snapshotBeforeDelete?.name ?? null,
        departmentId: snapshotBeforeDelete?.departmentId ?? null,
        departmentName: snapshotBeforeDelete?.department?.name ?? null,
        summary: `Deleted VM "${snapshotBeforeDelete?.name ?? id}"`,
        mode: 'sync'
      }).catch(() => {})
    }

    return result
  }

  /**
   * Executes a command inside a virtual machine.
   *
   * @param id - The ID of the machine to execute the command.
   * @param command - The command to execute inside the VM.
   * @param prisma - The Prisma client for database operations.
   * @param user - The current user context.
   * @returns A CommandExecutionResponseType indicating the result of the operation along with the command response.
   */
  @Mutation(() => CommandExecutionResponseType)
  @Can('vm:execute', { id: (a) => a.id, scopeVia: 'vm' })
  async executeCommand (
    @Arg('id') id: string,
    @Arg('command') command: string,
    @Ctx() context: InfinibayContext,
    @Arg('shell', () => String, { nullable: true }) shell?: string | null,
    @Arg('runAs', () => String, { nullable: true }) runAs?: string | null,
    @Arg('timeoutMs', () => Int, { nullable: true }) timeoutMs?: number | null
  ): Promise<CommandExecutionResponseType> {
    const { prisma } = context
    try {
      // Retrieve the machine from the database
      const machine = await prisma.machine.findFirst({ where: { id } })
      if (!machine) {
        return { success: false, message: 'Machine not found' }
      }
      // Frozen for a golden-image build: the in-guest agent is being driven by the
      // capture (sealing/sysprep). A concurrent user command would race it.
      if (machine.goldenImageBuildId != null) {
        return { success: false, message: GOLDEN_IMAGE_BUILD_BUSY_MESSAGE }
      }

      const isWindows = (machine.os || '').toLowerCase().includes('win')
      const normalizedShell = (() => {
        const s = (shell || '').trim().toLowerCase()
        if (s === 'powershell' || s === 'pwsh') return 'powershell'
        if (s === 'cmd') return 'cmd'
        if (s === 'bash') return 'bash'
        if (s === 'sh') return 'sh'
        return isWindows ? 'powershell' : 'bash'
      })()
      const effectiveTimeoutMs = Math.min(Math.max(timeoutMs ?? 45000, 3000), 120000)
      const startedAt = Date.now()
      this.debug.info(`executeCommand start machine=${id} shell=${normalizedShell} timeoutMs=${effectiveTimeoutMs}`)

      // 1. Prefer the VirtIO-Serial Infinibay Agent (InfiniService), which works on
      // BOTH local and node-hosted Hyperion/QEMU desktops and natively handles shell
      // selection (powershell/cmd/bash/sh), auto-reconnect, and process timeouts.
      const virtioService = getVirtioSocketWatcherService()
      try {
        // On Windows, UnsafeCommandExecutor runs as SYSTEM and does not have `su`,
        // so only pass non-root runAs on Linux guests.
        const effectiveRunAs = !isWindows && runAs && runAs !== 'root' && runAs !== 'system'
          ? runAs
          : undefined

        const agentResult = await virtioService.sendUnsafeCommand(
          id,
          command,
          {
            shell: normalizedShell,
            runAs: effectiveRunAs
          },
          effectiveTimeoutMs
        )

        const stdout = agentResult.stdout ?? ''
        const stderr = agentResult.stderr ?? agentResult.error ?? ''
        const combinedFailure = [stderr, stdout].filter((s) => s.trim().length > 0).join('\n')

        this.debug.info(
          `executeCommand done via Infinibay Agent machine=${id} shell=${normalizedShell} success=${Boolean(agentResult.success)} exitCode=${agentResult.exit_code ?? 'null'} elapsedMs=${Date.now() - startedAt}`
        )

        return {
          success: Boolean(agentResult.success),
          message: agentResult.success ? stdout : (combinedFailure || 'Command exited with a non-zero status'),
          response: stdout
        }
      } catch (agentError: any) {
        const errMsg = String(agentError?.message || '')
        const lower = errMsg.toLowerCase()
        if (lower.includes('timeout')) {
          this.debug.warn(`Infinibay Agent executeCommand timed out for machine ${id}: ${errMsg}`)
          return {
            success: false,
            message: `Command timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`
          }
        }
        // Only fall back to legacy QEMU Guest Agent when Infinibay Agent is genuinely not
        // connected for this VM. Never fall back when Infinibay Agent was connected and
        // dropped mid-command (that would otherwise hang 30s in QGA on Hyperion VMs).
        const agentDisconnectedNotAvailable =
          lower.includes('no connection to vm') ||
          lower.includes('socket file not found') ||
          lower.includes('not connected and reconnection failed') ||
          lower.includes('not initialized')
        if (!agentDisconnectedNotAvailable) {
          this.debug.warn(`Infinibay Agent executeCommand interrupted for machine ${id}: ${errMsg}`)
          return {
            success: false,
            message: 'Infinibay Agent connection was interrupted while running the command. Wait a moment and retry.'
          }
        }
        this.debug.warn(`Infinibay Agent unavailable for machine ${id}, trying fallback: ${errMsg}`)
      }

      // 2. Fallback: execute via QEMU Guest Agent when Infinibay Agent is not connected.
      // QGA `guest-exec` takes an executable path + argv (not a raw shell pipeline),
      // so wrap the user's command in the selected shell binary.
      const vmOpsService = new VMOperationsService(prisma)
      const [qgaPath, qgaArgs]: [string, string[]] = (() => {
        if (normalizedShell === 'powershell') {
          return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]
        }
        if (normalizedShell === 'cmd') {
          return ['cmd.exe', ['/c', command]]
        }
        if (normalizedShell === 'sh') {
          return ['/bin/sh', ['-c', command]]
        }
        return ['/bin/bash', ['-c', command]]
      })()
      const result = await vmOpsService.executeGuestCommand(id, qgaPath, qgaArgs)

      // The guest command actually ran iff we got an exitCode back. In that case
      // stdout/stderr are the user's OWN command output and are safe to return.
      const commandRan = typeof result.exitCode === 'number'
      if (commandRan) {
        return {
          success: result.success,
          message: result.success ? (result.stdout ?? '') : (result.stderr ?? ''),
          response: result.stdout
        }
      }

      // The command did not run: result.error is an infinization/QGA/internal
      // string (e.g. 'QGA socket error: connect ENOENT /var/lib/.../qga.sock') that
      // discloses host paths/sockets. Log the detail server-side, return generic.
      this.debug.error(`executeCommand infra failure for machine ${id}: ${result.error}`)
      return { success: false, message: 'Failed to execute command on the virtual machine' }
    } catch (error) {
      // Unexpected exception (infinization throw, attach failure, etc.). Never
      // surface raw error text to the client — log it, return a generic message.
      this.debug.error(`Error executing command on machine ${id}:`, error)
      return { success: false, message: 'Failed to execute command on the virtual machine' }
    }
  }

  /**
   * Changes the state of a virtual machine using VMOperationsService (infinization).
   *
   * For the 'shutdown' action, this method performs additional post-operation verification
   * to confirm that the QEMU process has actually terminated. This provides a defense-in-depth
   * layer to detect edge cases where infinization reports success but the process remains alive.
   *
   * @param id - The ID of the machine to change state.
   * @param prisma - The Prisma client for database operations.
   * @param user - The user requesting the state change.
   * @param action - The action to perform: 'powerOn', 'destroy', 'shutdown', or 'suspend'.
   * @param newStatus - The new status to set: 'running', 'off', or 'suspended'.
   * @returns A SuccessType object indicating the result of the operation.
   */
  private async changeMachineState (
    id: string,
    prisma: PrismaClient,
    user: SafeUser | null,
    action: 'powerOn' | 'destroy' | 'shutdown' | 'suspend',
    newStatus: 'running' | 'off' | 'suspended',
    context?: InfinibayContext
  ): Promise<SuccessType> {
    const operationStartTime = Date.now()

    try {
      // Retrieve the machine from the database
      const machine = await prisma.machine.findFirst({ where: { id } })
      if (!machine) {
        return { success: false, message: 'Machine not found' }
      }

      // Refuse to power on a VM whose row is claimed by an in-progress disk
      // operation (backing_up / restoring / snapshotting). Starting qemu while
      // qemu-img holds the qcow2 open corrupts the image. The DB status claim set
      // by BackupService / SnapshotServiceV2 is the authoritative cross-service
      // gate (audit H1). VMOperationsService.startMachine re-checks this too;
      // this is the outer fail-closed guard at the API boundary.
      if (action === 'powerOn' && isDiskOperationInProgress(machine.status)) {
        this.debug.warn(`[changeMachineState] Refusing powerOn for ${id}: disk operation in progress (status=${machine.status})`)
        return {
          success: false,
          message: `VM has a disk operation in progress (${machine.status}). Wait for the backup/restore/snapshot to finish before powering on.`
        }
      }

      // Pre-operation logging
      this.debug.debug(`[changeMachineState] Starting operation:
        - Machine ID: ${id}
        - Machine Name: ${machine.name}
        - Current DB Status: ${machine.status}
        - Action: ${action}
        - Target Status: ${newStatus}
        - Requested by: ${user?.email || 'unknown'} (${user?.role || 'unknown'})
        - Timestamp: ${new Date().toISOString()}`)

      // Use VMOperationsService for VM operations via infinization
      const vmOpsService = new VMOperationsService(prisma)

      // Perform the requested action
      let result
      switch (action) {
      case 'powerOn':
        if (machine.status === 'suspended' || machine.status === 'paused') {
          result = await vmOpsService.resumeMachine(id)
        } else {
          result = await vmOpsService.startMachine(id)
        }
        break
      case 'destroy':
        result = await vmOpsService.forcePowerOff(id)
        break
      case 'shutdown':
        result = await vmOpsService.gracefulPowerOff(id)
        break
      case 'suspend':
        result = await vmOpsService.suspendMachine(id)
        break
      default:
        throw new UserInputError(`Invalid action: ${action}`)
      }

      // Check if the action was successful
      if (!result.success) {
        const elapsedMs = Date.now() - operationStartTime
        this.debug.debug(`[changeMachineState] Operation failed after ${elapsedMs}ms:
          - Machine ID: ${id}
          - Action: ${action}
          - Error: ${result.error || 'Unknown error'}`)
        // Sanitize before returning: this message is now surfaced verbatim in the
        // UI toast (the frontend used to swallow it), and result.error can carry
        // raw host paths / command stderr from infinization. Redact for the
        // (possibly non-admin) VM owner; full detail stays in the server logs.
        return { success: false, message: sanitizeErrorForUser(result.error) || `Error performing ${action} on machine` }
      }

      // Post-shutdown verification: Confirm QEMU process is actually dead
      // This is a defense-in-depth layer to detect edge cases where infinization
      // reports success but the process remains alive due to race conditions or partial errors
      if (action === 'shutdown' && result.success) {
        const VERIFICATION_TIMEOUT_MS = 5000

        try {
          // Use Promise.race to implement timeout for verification
          const verificationPromise = vmOpsService.getStatus(id)
          const timeoutPromise = new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), VERIFICATION_TIMEOUT_MS)
          })

          const vmStatus = await Promise.race([verificationPromise, timeoutPromise])

          if (vmStatus === null) {
            // Timeout expired or getStatus returned null
            this.debug.debug(`[changeMachineState] Warning: Post-shutdown verification timed out or failed
              - Machine ID: ${id}
              - Timeout: ${VERIFICATION_TIMEOUT_MS}ms
              - Proceeding with assumed success based on infinization result`)
          } else if (vmStatus.processAlive) {
            // Process is still alive - this is an error condition
            const elapsedMs = Date.now() - operationStartTime
            this.debug.debug(`[changeMachineState] ERROR: VM process still alive after shutdown:
              - Machine ID: ${id}
              - DB Status: ${vmStatus.status}
              - Process Alive: ${vmStatus.processAlive}
              - Consistent: ${vmStatus.consistent}
              - Elapsed Time: ${elapsedMs}ms
              - Note: ACPI shutdown may not have been acknowledged by guest OS`)
            return {
              success: false,
              message: 'VM process is still running after shutdown attempt. Process may not have responded to ACPI shutdown.'
            }
          } else {
            // Process is dead - shutdown was successful
            const elapsedMs = Date.now() - operationStartTime

            // Log a stronger warning if state is inconsistent (e.g., DB says running but process is dead)
            if (vmStatus.consistent === false) {
              this.debug.warn(`[changeMachineState] Post-shutdown verification: Inconsistent state detected:
              - Machine ID: ${id}
              - DB Status: ${vmStatus.status}
              - Process Alive: ${vmStatus.processAlive}
              - Consistent: false
              - Elapsed Time: ${elapsedMs}ms
              - Note: Database status may not reflect actual VM state. This could indicate a sync issue.`)
            }

            this.debug.debug(`[changeMachineState] Post-shutdown verification successful:
              - Machine ID: ${id}
              - DB Status: ${vmStatus.status}
              - Process Alive: ${vmStatus.processAlive}
              - Consistent: ${vmStatus.consistent}
              - Elapsed Time: ${elapsedMs}ms`)
          }
        } catch (verificationError) {
          // Log verification error but don't fail the operation
          // The infinization operation already reported success
          this.debug.debug(`[changeMachineState] Warning: Post-shutdown verification threw error:
            - Machine ID: ${id}
            - Error: ${(verificationError as Error).message}
            - Proceeding with assumed success based on infinization result`)
        }
      }

      // Fetch updated machine for event
      const updatedMachine = await prisma.machine.findUnique({
        where: { id },
        include: {
          user: true,
          template: true,
          department: true,
          configuration: true
        }
      })

      // Trigger real-time event for VM state change
      if (updatedMachine) {
        try {
          const eventManager = getEventManager()
          const eventAction = action === 'powerOn'
            ? 'power_on'
            : action === 'shutdown'
              ? 'power_off'
              : action === 'destroy'
                ? 'power_off'
                : action === 'suspend' ? 'suspend' : 'update'

          await eventManager.dispatchEvent('vms', eventAction, updatedMachine, user?.id)
          logger.info(`🎯 Triggered real-time event: vms:${eventAction} for machine ${id}`)
        } catch (eventError) {
          logger.error('Failed to trigger real-time event:', eventError)
          // Don't fail the main operation if event triggering fails
        }
      }

      // Final success logging
      const totalElapsedMs = Date.now() - operationStartTime
      this.debug.debug(`[changeMachineState] Operation completed successfully:
        - Machine ID: ${id}
        - Action: ${action}
        - New Status: ${newStatus}
        - Total Elapsed Time: ${totalElapsedMs}ms`)

      const auditAction = action === 'powerOn'
        ? AUDIT_ACTIONS.DESKTOP_POWER_ON
        : action === 'shutdown'
          ? AUDIT_ACTIONS.DESKTOP_POWER_OFF
          : action === 'destroy'
            ? AUDIT_ACTIONS.DESKTOP_FORCE_OFF
            : AUDIT_ACTIONS.DESKTOP_SUSPENDED
      await context?.audit?.record({
        action: auditAction,
        resourceType: 'machine',
        resourceId: id,
        resourceName: machine.name,
        departmentId: machine.departmentId ?? null,
        summary: `Changed VM "${machine.name}" state to ${newStatus} (${action})`
      }).catch(() => {})

      return { success: true, message: `Machine ${newStatus}` }
    } catch (error) {
      // Log the error and return a failure response
      const totalElapsedMs = Date.now() - operationStartTime
      this.debug.debug(`[changeMachineState] Operation failed with exception after ${totalElapsedMs}ms:
        - Machine ID: ${id}
        - Action: ${action}
        - Error: ${(error as Error).message || error}
        - Stack: ${(error as Error).stack || 'N/A'}`)
      // Sanitize: surfaced in the UI toast; may carry host paths / raw stderr.
      return { success: false, message: sanitizeErrorForUser((error as Error).message) || 'Error changing machine state' }
    }
  }

  @Mutation(() => Machine)
  @Can('vm:move', { id: (a) => a.id, scopeVia: 'vm' })
  async moveMachine (
    @Arg('id') id: string,
    @Arg('departmentId') departmentId: string,
    @Ctx() context: InfinibayContext
  ): Promise<Machine> {
    const { prisma, user } = context
    // Check if machine exists
    const machine = await prisma.machine.findUnique({
      where: { id }
    })

    if (!machine) {
      throw new UserInputError('Machine not found')
    }

    // Check if department exists
    const department = await prisma.department.findUnique({
      where: { id: departmentId }
    })

    if (!department) {
      throw new UserInputError('Department not found')
    }

    // If same department, just return the machine without changes
    if (machine.departmentId === departmentId) {
      const existingMachine = await prisma.machine.findUnique({
        where: { id },
        include: { configuration: true, department: true, template: true, user: true }
      })
      if (!existingMachine) {
        throw new UserInputError('Machine not found')
      }
      return transformMachine(existingMachine, prisma)
    }

    // Authorize the caller for the TARGET department, not just the source VM.
    // @Can('vm:move', { scopeVia: 'vm' }) above only proves the caller's scope
    // covers the SOURCE VM; without this a scoped mover could relocate their VM
    // onto another tenant's isolated bridge/firewall (cross-tenant IDOR). ANY
    // passes; DEPARTMENT requires the target dept be in the caller's accessible
    // departments; otherwise assertCan throws ForbiddenError. The same-department
    // no-op is short-circuited above so it stays permitted for all scopes.
    await context.assertCan!('vm:move', { departmentId })

    // Initialize firewall services for VMMoveService
    const ruleService = new FirewallRuleService(prisma)
    const validationService = new FirewallValidationService()
    const infinizationFirewall = new InfinizationFirewallService(prisma)
    await infinizationFirewall.initialize()
    const firewallOrchestration = new FirewallOrchestrationService(
      prisma,
      ruleService,
      validationService,
      infinizationFirewall
    )

    // Use VMMoveService to handle the move with network/firewall hot-swap
    const moveService = new VMMoveService(prisma, firewallOrchestration)
    const result = await moveService.moveVMToDepartment(id, departmentId)

    if (!result.success) {
      throw new UserInputError(`Failed to move machine: ${result.error}`)
    }

    // Fetch updated machine
    const updatedMachine = await prisma.machine.findUnique({
      where: { id },
      include: { configuration: true, department: true, template: true, user: true }
    })

    if (!updatedMachine) {
      throw new UserInputError('Machine not found after move')
    }

    // Trigger real-time event for VM department move
    try {
      const eventManager = getEventManager()
      // Send the full updated machine so clients receive fresh department info without refetch
      await eventManager.dispatchEvent('vms', 'update', updatedMachine, user?.id)
      logger.info(`Triggered real-time event: vms:update for machine move ${id} ` +
        `(hotSwap=${result.hotSwapPerformed}, network=${result.networkChanged}, firewall=${result.firewallChanged})`)
    } catch (eventError) {
      logger.error('Failed to trigger real-time event:', eventError)
      // Don't fail the main operation if event triggering fails
    }

    await context.audit?.record({
      action: AUDIT_ACTIONS.DESKTOP_MOVED,
      resourceType: 'machine',
      resourceId: updatedMachine.id,
      resourceName: updatedMachine.name,
      departmentId: updatedMachine.departmentId ?? null,
      departmentName: department.name,
      summary: `Moved VM "${updatedMachine.name}" to department "${department.name}"`,
      changes: {
        before: { departmentId: machine.departmentId ?? null },
        after: { departmentId: updatedMachine.departmentId ?? null }
      }
    }).catch(() => {})

    return transformMachine(updatedMachine, prisma)
  }

  @Mutation(() => SuccessType)
  @Can('vm:power', { id: (a) => a.id, scopeVia: 'vm' })
  async restartMachine (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    const { prisma, user } = context
    // Retrieve the machine from the database
    const machine = await prisma.machine.findFirst({ where: { id } })
    if (!machine) {
      return { success: false, message: 'Machine not found or access denied' }
    }

    // Use VMOperationsService for robust restart
    const vmOpsService = new VMOperationsService(prisma)
    try {
      const result = await vmOpsService.restartMachine(id)

      if (result.success) {
        // Emit WebSocket events
        try {
          const socketService = getSocketService()
          const userId = machine.userId || user?.id
          if (userId) {
            // Emit restarting event
            socketService.sendToUser(userId, 'vm', 'restarting', {
              data: { machineId: id }
            })

            // Emit restarted event (since the operation is complete)
            socketService.sendToUser(userId, 'vm', 'restarted', {
              data: { machineId: id, status: 'running' }
            })

            logger.info(`📡 Emitted vm:restarting and vm:restarted events for machine ${id}`)
          }
        } catch (eventError) {
          logger.error('Failed to emit WebSocket event:', eventError)
        }
      }

      await context.audit?.record({
        action: AUDIT_ACTIONS.DESKTOP_REBOOTED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : (result.error ?? null),
        resourceType: 'machine',
        resourceId: id,
        resourceName: machine.name,
        departmentId: machine.departmentId ?? null,
        summary: `Restarted VM "${machine.name}"`
      }).catch(() => {})

      return {
        success: result.success,
        message: result.message || result.error || 'Machine restart initiated'
      }
    } finally {
      await vmOpsService.close()
    }
  }

  @Mutation(() => SuccessType)
  @Can('vm:power', { id: (a) => a.id, scopeVia: 'vm' })
  async forcePowerOff (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    const { prisma, user } = context
    // Retrieve the machine from the database
    const machine = await prisma.machine.findFirst({ where: { id } })
    if (!machine) {
      return { success: false, message: 'Machine not found or access denied' }
    }

    // Use VMOperationsService for immediate force power off
    const vmOpsService = new VMOperationsService(prisma)
    try {
      const result = await vmOpsService.forcePowerOff(id)

      // Emit WebSocket event if successful
      if (result.success) {
        try {
          const socketService = getSocketService()
          const userId = machine.userId || user?.id
          if (userId) {
            socketService.sendToUser(userId, 'vm', 'forced:poweroff', {
              data: { machineId: id, status: 'shutoff' }
            })

            logger.info(`📡 Emitted vm:forced:poweroff event for machine ${id}`)
          }
        } catch (eventError) {
          logger.error('Failed to emit WebSocket event:', eventError)
        }
      }

      await context.audit?.record({
        action: AUDIT_ACTIONS.DESKTOP_FORCE_OFF,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : (result.error ?? null),
        resourceType: 'machine',
        resourceId: id,
        resourceName: machine.name,
        departmentId: machine.departmentId ?? null,
        summary: `Forcefully powered off VM "${machine.name}"`
      }).catch(() => {})

      return {
        success: result.success,
        message: result.message || result.error || 'Machine forcefully powered off'
      }
    } finally {
      await vmOpsService.close()
    }
  }

  @Mutation(() => SuccessType)
  @Can('vm:power', { id: (a) => a.id, scopeVia: 'vm' })
  async resetMachine (
    @Arg('id') id: string,
    @Ctx() context: InfinibayContext
  ): Promise<SuccessType> {
    const { prisma, user } = context
    // Retrieve the machine from the database
    const machine = await prisma.machine.findFirst({ where: { id } })
    if (!machine) {
      return { success: false, message: 'Machine not found or access denied' }
    }

    // Use VMOperationsService for hardware reset
    const vmOpsService = new VMOperationsService(prisma)
    try {
      const result = await vmOpsService.resetMachine(id)

      if (result.success) {
        // Emit WebSocket event
        try {
          const socketService = getSocketService()
          const userId = machine.userId || user?.id
          if (userId) {
            socketService.sendToUser(userId, 'vm', 'reset', {
              data: { machineId: id, status: 'running' }
            })

            logger.info(`📡 Emitted vm:reset event for machine ${id}`)
          }
        } catch (eventError) {
          logger.error('Failed to emit WebSocket event:', eventError)
        }
      }

      await context.audit?.record({
        action: AUDIT_ACTIONS.DESKTOP_REBOOTED,
        status: result.success ? 'SUCCESS' : 'FAILURE',
        errorMessage: result.success ? null : (result.error ?? null),
        resourceType: 'machine',
        resourceId: id,
        resourceName: machine.name,
        departmentId: machine.departmentId ?? null,
        summary: `Hardware-reset VM "${machine.name}"`,
        metadata: { reset: true }
      }).catch(() => {})

      return {
        success: result.success,
        message: result.message || result.error || 'Machine reset completed'
      }
    } finally {
      await vmOpsService.close()
    }
  }
}
