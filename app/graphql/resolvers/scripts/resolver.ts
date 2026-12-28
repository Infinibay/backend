import logger from '@main/logger'
import { Resolver, Query, Mutation, Arg, Ctx, ID, Int } from 'type-graphql';
import { UserInputError } from '@utils/errors';
import { ScriptManager } from '../../../services/scripts/ScriptManager';
import { ScriptExecutor } from '../../../services/scripts/ScriptExecutor';
import { ScriptScheduler, ScheduleScriptConfig } from '../../../services/scripts/ScriptScheduler';
import { getEventManager } from '../../../services/EventManager';
import {
  ScriptType,
  ScriptResponseType,
  ScriptExecutionType,
  ScriptExecutionResponseType,
  ScriptExecutionsResponseType,
  CreateScriptInput,
  UpdateScriptInput,
  ExecuteScriptInput,
  ScriptFiltersInput,
  ScriptExecutionsFiltersInput,
  ScheduleScriptInput,
  UpdateScheduledScriptInput,
  ScheduledScriptsFiltersInput,
  ScheduleScriptResponseType,
  ScheduledScriptType,
  ScheduleType
} from './type';
import { InfinibayContext, requireUser } from '../../../utils/context';
import { ExecutionStatus, ExecutionType, Prisma, Script, ScriptExecution } from '@prisma/client';
import { ScriptInputDefinition } from '../../../services/scripts/ScriptParser';
import { Can } from '@main/permissions';
import { validateUsernameStrict } from '../../../services/shellEscape';

// OS-level pseudo-accounts that may always be selected as a "Run As" target.
// Anything else must be an account that actually exists on the target VM.
const ALLOWED_RUNAS = new Set(['system', 'administrator', 'root']);

/**
 * Validate/normalize a caller-supplied `runAs` value before it reaches
 * ScriptExecutor / ScriptScheduler.
 *
 * runAs is forwarded to the guest agent as the impersonation user (and, on
 * Windows, `administrator`/`system` force privilege elevation), so an
 * unvalidated value lets a caller with only `script:execute` inject shell
 * metacharacters into the agent's impersonation command or name an arbitrary
 * elevated account. We accept only the OS pseudo-accounts or a user that the
 * VM actually reports (`allowedUsers`); everything else is rejected.
 * validateUsernameStrict additionally restricts the result to [A-Za-z0-9_-],
 * closing agent-side command injection even for allow-listed values.
 */
function normalizeRunAs(runAs?: string | null, allowedUsers: string[] = []): string | undefined {
  if (runAs == null || runAs.trim() === '') {
    return undefined;
  }
  const value = runAs.trim();
  if (ALLOWED_RUNAS.has(value.toLowerCase()) || allowedUsers.includes(value)) {
    return validateUsernameStrict(value);
  }
  throw new UserInputError('Invalid runAs: must be system, administrator, root, or a known machine user');
}

// Helper function to extract request metadata
function extractRequestMetadata(ctx: InfinibayContext): { ipAddress?: string; userAgent?: string } {
  return {
    ipAddress: ctx.req.ip || ctx.req.socket?.remoteAddress || undefined,
    userAgent: ctx.req.headers['user-agent'] || undefined
  }
}

// Interface for scripts returned with optional _count / parsed fields from Prisma or ScriptManager
interface ScriptRecord extends Script {
  content?: string;
  parsedInputs?: ScriptInputDefinition[];
  hasInputs?: boolean;
  inputCount?: number;
  createdBy?: unknown;
  _count?: {
    executions?: number;
    departmentAssignments?: number;
  };
}

// Helper to extract count fields from a script that includes _count
function getScriptCounts(script: Pick<ScriptRecord, '_count'>): { executionCount: number; departmentCount: number } {
  return {
    executionCount: script._count?.executions || 0,
    departmentCount: script._count?.departmentAssignments || 0
  };
}

type ScriptExecutionWithRelations = ScriptExecution & {
  script: ScriptRecord;
  machine: {
    id: string;
    name: string;
    status: string;
    os: string;
    department?: { id: string; name: string } | null;
  };
  triggeredBy?: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  } | null;
};

interface ScheduleTimingFields {
  repeatIntervalMinutes: number | null;
  scheduledFor: Date | string | null;
  lastExecutedAt?: Date | string | null;
}

// Helper function to normalize execution inputValues (ensure never null) and nullable Prisma fields
function normalizeExecution(execution: ScriptExecutionWithRelations): ScriptExecutionType {
  const rawInputValues = execution.inputValues;
  const inputValues =
    rawInputValues !== null && typeof rawInputValues === 'object' && !Array.isArray(rawInputValues)
      ? (rawInputValues as Record<string, unknown>)
      : {};

  return {
    ...execution,
    script: normalizeScript(execution.script),
    machine: execution.machine as unknown as ScriptExecutionType['machine'],
    triggeredBy: (execution.triggeredBy ?? undefined) as unknown as ScriptExecutionType['triggeredBy'],
    inputValues,
    startedAt: execution.startedAt ?? undefined,
    completedAt: execution.completedAt ?? undefined,
    exitCode: execution.exitCode ?? undefined,
    stdout: execution.stdout ?? undefined,
    stderr: execution.stderr ?? undefined,
    error: execution.error ?? undefined,
    executedAs: execution.executedAs ?? undefined,
    scheduledFor: execution.scheduledFor ?? undefined,
    repeatIntervalMinutes: execution.repeatIntervalMinutes ?? undefined,
    lastExecutedAt: execution.lastExecutedAt ?? undefined,
    maxExecutions: execution.maxExecutions ?? undefined
  };
}

// Helper function to normalize array of executions
function normalizeExecutions(executions: ScriptExecutionWithRelations[]): ScriptExecutionType[] {
  return executions.map(normalizeExecution);
}

// Helper function to normalize script (convert null to undefined for optional fields)
function normalizeScript(script: ScriptRecord): ScriptType {
  const { executionCount, departmentCount } = getScriptCounts(script);
  return {
    ...script,
    description: script.description ?? undefined,
    category: script.category ?? undefined,
    createdBy: (script.createdBy ?? undefined) as unknown as ScriptType['createdBy'],
    hasInputs: script.hasInputs ?? false,
    inputCount: script.inputCount ?? 0,
    parsedInputs: (script.parsedInputs ?? []).map(input => ({
      ...input,
      required: input.required ?? false
    })),
    isSystem: script.createdById == null,
    executionCount,
    departmentCount
  };
}

@Resolver()
export class ScriptResolver {
  /**
   * Query: Get all scripts with optional filters
   */
  @Query(() => [ScriptType])
  @Can('script:view')
  async scripts(
    @Arg('filters', () => ScriptFiltersInput, { nullable: true }) filters: ScriptFiltersInput | null,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptType[]> {
    const scriptManager = new ScriptManager(ctx.prisma);
    const scripts = await scriptManager.listScripts(filters || undefined);

    // Map scripts to include computed fields
    return scripts.map(script => normalizeScript(script));
  }

  /**
   * Query: Get a single script by ID with full details
   */
  @Query(() => ScriptType, { nullable: true })
  @Can('script:view', { id: (a) => a.id })
  async script(
    @Arg('id', () => ID) id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptType | null> {
    try {
      const scriptManager = new ScriptManager(ctx.prisma);
      const script = await scriptManager.getScript(id);

      return normalizeScript(script);
    } catch (error) {
      if ((error as Error).message.includes('not found')) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Query: Get scripts assigned to a department
   */
  @Query(() => [ScriptType])
  @Can('script:view')
  async departmentScripts(
    @Arg('departmentId', () => ID) departmentId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptType[]> {
    const scriptManager = new ScriptManager(ctx.prisma);
    const scripts = await scriptManager.getDepartmentScripts(departmentId);

    return scripts.map(script => normalizeScript(script));
  }

  /**
   * Query: Get script executions for a machine
   */
  @Query(() => [ScriptExecutionType])
  @Can('script:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async scriptExecutions(
    @Arg('machineId', () => ID) machineId: string,
    @Arg('status', () => ExecutionStatus, { nullable: true }) status: ExecutionStatus | null,
    @Arg('limit', () => Int, { nullable: true, defaultValue: 50 }) limit: number,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptExecutionType[]> {
    // Bound the page size (mirrors scriptExecutionsFiltered) to prevent a single
    // request from forcing an arbitrarily large joined fetch.
    if (limit > 100) {
      throw new UserInputError('Limit cannot exceed 100');
    }
    if (limit < 1) {
      throw new UserInputError('Limit must be positive');
    }

    const where: Prisma.ScriptExecutionWhereInput = { machineId };
    if (status) {
      where.status = status;
    }

    const executions = await ctx.prisma.scriptExecution.findMany({
      where,
      include: {
        script: {
          include: {
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            }
          }
        },
        machine: {
          select: {
            id: true,
            name: true,
            status: true,
            os: true
          }
        },
        triggeredBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        }
      },
      orderBy: {
        createdAt: 'desc'
      },
      take: limit
    });

    return normalizeExecutions(executions);
  }

  /**
   * Query: Get script executions with advanced filtering and pagination
   */
  @Query(() => ScriptExecutionsResponseType)
  @Can('script:view')
  async scriptExecutionsFiltered(
    @Arg('filters', () => ScriptExecutionsFiltersInput) filters: ScriptExecutionsFiltersInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptExecutionsResponseType> {
    // Validate inputs
    if (filters.limit && filters.limit > 100) {
      throw new UserInputError('Limit cannot exceed 100');
    }
    if (filters.offset && filters.offset < 0) {
      throw new UserInputError('Offset must be non-negative');
    }
    if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
      throw new UserInputError('Start date must be before end date');
    }

    // Require at least one identifier for efficient querying
    if (!filters.scriptId && !filters.machineId && !filters.departmentId) {
      throw new UserInputError('At least one of scriptId, machineId, or departmentId must be provided');
    }

    // Build Prisma where clause
    const where: Prisma.ScriptExecutionWhereInput = {};

    // Filter by script ID
    if (filters.scriptId) {
      where.scriptId = filters.scriptId;
    }

    // Filter by machine ID (prefer specific machine over department)
    if (filters.machineId) {
      where.machineId = filters.machineId;
    }
    // NOTE: departmentId is expanded to the caller's *accessible* machines in the
    // scope gate below (after the ctx.user check, since scopedWhere needs a user).
    // Expanding to ALL department machines here would leak other users' executions
    // (owning one VM in the dept must not expose the whole department — IDOR).

    // Filter by status
    if (filters.status) {
      where.status = filters.status;
    }

    // Filter by execution type
    if (filters.executionType) {
      where.executionType = filters.executionType;
    }

    // Filter by date range
    if (filters.startDate || filters.endDate) {
      const createdAtFilter: Prisma.DateTimeFilter = {};
      if (filters.startDate) {
        createdAtFilter.gte = filters.startDate;
      }
      if (filters.endDate) {
        createdAtFilter.lte = filters.endDate;
      }
      where.createdAt = createdAtFilter;
    }

    // Authorization check
    if (!ctx.user) {
      return {
        executions: [],
        total: 0,
        hasMore: false,
        offset: filters.offset,
        limit: filters.limit
      };
    }

    // Verify the caller's scope covers the requested filter target(s).
    // (`@Can('script:view')` gates the operation; here we narrow to the
    //  specific scriptId/machineId/departmentId the caller asked for.)
    const emptyResult = {
      executions: [],
      total: 0,
      hasMore: false,
      offset: filters.offset,
      limit: filters.limit
    };

    if (filters.scriptId) {
      const script = await ctx.prisma.script.findUnique({
        where: { id: filters.scriptId },
        select: { createdById: true }
      });
      if (!script || !(await ctx.can!('script:view', { ownerId: script.createdById, departmentId: null }))) {
        return emptyResult;
      }
    }

    if (filters.machineId) {
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: filters.machineId },
        select: { userId: true, departmentId: true }
      });
      if (!machine || !(await ctx.can!('script:view', { ownerId: machine.userId, departmentId: machine.departmentId }))) {
        return emptyResult;
      }
    }

    if (filters.departmentId && !filters.machineId) {
      // Restrict the result set to the caller's accessible machines in the
      // department, and constrain the query to exactly those machine ids.
      // (Counting alone was insufficient: it let a caller who owns a single VM
      //  in the department read every VM's executions in that department.)
      const accessibleWhere = await ctx.scopedWhere!('script:view', { departmentId: filters.departmentId });
      const accessibleMachines = await ctx.prisma.machine.findMany({
        where: accessibleWhere,
        select: { id: true }
      });
      if (accessibleMachines.length === 0) {
        return emptyResult;
      }
      where.machineId = { in: accessibleMachines.map(m => m.id) };
    }

    // Get total count
    const total = await ctx.prisma.scriptExecution.count({ where });

    // Get paginated executions
    const limit = filters.limit;
    const offset = filters.offset;

    const executions = await ctx.prisma.scriptExecution.findMany({
      where,
      include: {
        script: {
          include: {
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            }
          }
        },
        machine: {
          select: {
            id: true,
            name: true,
            status: true,
            os: true,
            department: {
              select: {
                id: true,
                name: true
              }
            }
          }
        },
        triggeredBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        }
      },
      orderBy: {
        createdAt: 'desc'
      },
      skip: offset,
      take: limit
    });

    const hasMore = total > offset + executions.length;

    return {
      executions: normalizeExecutions(executions),
      total,
      hasMore,
      offset,
      limit
    };
  }

  /**
   * Query: Get a single script execution by ID
   */
  @Query(() => ScriptExecutionType, { nullable: true })
  @Can('script:view', { id: (a) => a.id, scopeVia: 'scriptExecution' })
  async scriptExecution(
    @Arg('id', () => ID) id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptExecutionType | null> {
    const execution = await ctx.prisma.scriptExecution.findUnique({
      where: { id },
      include: {
        script: {
          include: {
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            }
          }
        },
        machine: {
          select: {
            id: true,
            name: true,
            status: true,
            os: true
          }
        },
        triggeredBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        }
      }
    });

    return execution ? normalizeExecution(execution) : null;
  }

  /**
   * Query: Get list of users on a VM for "Run As" selection
   */
  @Query(() => [String])
  @Can('vm:view', { id: (a) => a.machineId, scopeVia: 'vm' })
  async vmUsers(
    @Arg('machineId', () => ID) machineId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<string[]> {
    return this.resolveVmUsers(ctx, machineId)
  }

  /**
   * Helper: Resolve the list of valid "Run As" users for a VM (OS-aware
   * defaults plus any live accounts reported by infiniservice). This is the
   * authoritative allowlist for `runAs`: the same set the client offers in the
   * "Run As" dropdown, so validating against it never rejects a legitimate
   * selection. Falls back to OS-aware defaults on any error.
   */
  private async resolveVmUsers(ctx: InfinibayContext, machineId: string): Promise<string[]> {
    // Initialize with Windows defaults (fallback)
    let defaultUsers: string[] = ['administrator', 'system']

    try {
      // Check user access to machine
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: machineId },
        select: {
          userId: true,
          status: true,
          os: true,
          configuration: { select: { setupComplete: true } }
        }
      })

      if (!machine) {
        throw new Error('Machine not found')
      }

      // Determine OS-aware defaults
      const isLinux = machine.os.toLowerCase().includes('linux')
      defaultUsers = isLinux
        ? ['root', 'system']
        : ['administrator', 'system']

      // Check if VM is running and OS is ready
      if (machine.status !== 'running' || !machine.configuration?.setupComplete) {
        return defaultUsers // Return OS-aware defaults if VM is not ready
      }

      // Get user list from infiniservice
      if (!ctx.virtioSocketWatcher) {
        return defaultUsers // Return OS-aware defaults if service not available
      }

      const response = await ctx.virtioSocketWatcher.getUserList(machineId, 10000)

      if (!response.success || !response.data) {
        return defaultUsers // Return OS-aware defaults on error
      }

      // Extract usernames from response
      // Infiniservice returns { users: [...], count: N } where each user has "name" field
      const userData = response.data as { users?: Array<{ name?: string }>, count?: number }
      const userList = userData.users || []
      const users = userList
        .map(user => user.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0)

      // Always include OS-aware defaults
      const userSet = new Set([...defaultUsers, ...users])
      return Array.from(userSet)
    } catch (error) {
      logger.error('Error fetching VM users:', error)
      // Return OS-aware defaults on error
      return defaultUsers
    }
  }

  /**
   * Helper: Validate a caller-supplied `runAs` for a single machine. Cheap for
   * the common cases (unset or an OS pseudo-account); only performs the live
   * VM user lookup when a custom account name is supplied.
   */
  private async normalizeRunAsForMachine(
    ctx: InfinibayContext,
    machineId: string,
    runAs?: string | null
  ): Promise<string | undefined> {
    if (runAs == null || runAs.trim() === '') {
      return undefined
    }
    if (ALLOWED_RUNAS.has(runAs.trim().toLowerCase())) {
      return normalizeRunAs(runAs)
    }
    // Custom account: validate against the machine's actual user list.
    const allowedUsers = await this.resolveVmUsers(ctx, machineId)
    return normalizeRunAs(runAs, allowedUsers)
  }

  /**
   * Mutation: Create a new script
   */
  @Mutation(() => ScriptResponseType)
  @Can('script:create')
  async createScript(
    @Arg('input', () => CreateScriptInput) input: CreateScriptInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptResponseType> {
    try {
      const { ipAddress, userAgent } = extractRequestMetadata(ctx)
      const user = requireUser(ctx)
      const scriptManager = new ScriptManager(ctx.prisma);
      const script = await scriptManager.createScript(input, user.id, ipAddress, userAgent);

      // Dispatch event for real-time updates
      getEventManager().dispatchEvent('scripts', 'create', { id: script.id }, user.id);

      return {
        success: true,
        message: 'Script created successfully',
        script: normalizeScript(script)
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Mutation: Update an existing script
   */
  @Mutation(() => ScriptResponseType)
  @Can('script:edit', { id: (a) => a.input.id })
  async updateScript(
    @Arg('input', () => UpdateScriptInput) input: UpdateScriptInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptResponseType> {
    try {
      const { ipAddress, userAgent } = extractRequestMetadata(ctx)
      const user = requireUser(ctx)
      const scriptManager = new ScriptManager(ctx.prisma);
      const { id, ...updateData } = input;
      await scriptManager.updateScript(id, updateData, user.id, ipAddress, userAgent);

      // Fetch the complete updated script with parsed inputs
      const updatedScript = await scriptManager.getScript(id);

      // Dispatch event for real-time updates
      getEventManager().dispatchEvent('scripts', 'update', { id: updatedScript.id }, user.id);

      return {
        success: true,
        message: 'Script updated successfully',
        script: normalizeScript(updatedScript)
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Mutation: Delete a script
   */
  @Mutation(() => ScriptResponseType)
  @Can('script:delete', { id: (a) => a.id })
  async deleteScript(
    @Arg('id', () => ID) id: string,
    @Arg('force', { nullable: true, defaultValue: false }) force: boolean,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptResponseType> {
    try {
      // Check for active schedules before deletion
      const user = requireUser(ctx)
      const scheduler = new ScriptScheduler(ctx.prisma);
      const activeSchedules = await scheduler.hasActiveSchedules(id);

      if (activeSchedules.count > 0 && !force) {
        const vmNames = activeSchedules.affectedVMs.map(vm => vm.name).slice(0, 5).join(', ');
        const moreText = activeSchedules.affectedVMs.length > 5 ? ` and ${activeSchedules.affectedVMs.length - 5} more` : '';

        return {
          success: false,
          error: `Cannot delete script with ${activeSchedules.count} active schedule${activeSchedules.count > 1 ? 's' : ''}. Affected VMs: ${vmNames}${moreText}. Set force=true to cancel schedules and delete.`
        };
      }

      // If force=true and there are active schedules, cancel them first
      if (activeSchedules.count > 0 && force) {
        const executions = await ctx.prisma.scriptExecution.findMany({
          where: {
            scriptId: id,
            status: {
              in: [ExecutionStatus.PENDING, ExecutionStatus.RUNNING]
            }
          },
          select: { id: true }
        });

        // Cancel all active schedules
        for (const exec of executions) {
          await scheduler.cancelScheduledScript(exec.id, user.id);
        }
      }

      const { ipAddress, userAgent } = extractRequestMetadata(ctx)
      const scriptManager = new ScriptManager(ctx.prisma);
      await scriptManager.deleteScript(id, ipAddress, userAgent);

      // Dispatch event for real-time updates
      getEventManager().dispatchEvent('scripts', 'delete', { id }, user.id);

      return {
        success: true,
        message: force && activeSchedules.count > 0
          ? `Script deleted successfully. Cancelled ${activeSchedules.count} active schedule${activeSchedules.count > 1 ? 's' : ''}.`
          : 'Script deleted successfully'
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Mutation: Assign a script to a department
   */
  @Mutation(() => Boolean)
  @Can('script:assign', { id: (a) => a.scriptId, scopeVia: 'script' })
  async assignScriptToDepartment(
    @Arg('scriptId', () => ID) scriptId: string,
    @Arg('departmentId', () => ID) departmentId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<boolean> {
    const scriptManager = new ScriptManager(ctx.prisma);
    const user = requireUser(ctx)
    await scriptManager.assignScriptToDepartment(scriptId, departmentId, user.id);
    return true;
  }

  /**
   * Mutation: Unassign a script from a department
   */
  @Mutation(() => Boolean)
  @Can('script:assign', { id: (a) => a.scriptId, scopeVia: 'script' })
  async unassignScriptFromDepartment(
    @Arg('scriptId', () => ID) scriptId: string,
    @Arg('departmentId', () => ID) departmentId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<boolean> {
    const scriptManager = new ScriptManager(ctx.prisma);
    await scriptManager.unassignScriptFromDepartment(scriptId, departmentId);
    return true;
  }

  /**
   * Mutation: Execute a script on a machine
   */
  @Mutation(() => ScriptExecutionResponseType)
  @Can('script:execute', { id: (a) => a.input.machineId, scopeVia: 'vm' })
  async executeScript(
    @Arg('input', () => ExecuteScriptInput) input: ExecuteScriptInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptExecutionResponseType> {
    try {
      const user = requireUser(ctx)
      const machine = await ctx.prisma.machine.findUnique({
        where: { id: input.machineId },
        select: { userId: true, departmentId: true }
      });

      if (!machine) {
        return {
          success: false,
          error: 'Machine not found'
        };
      }

      // Built-in system scripts (createdById == null) are available to all VMs out of the box.
      // Custom scripts still verify department assignment when the machine belongs to a department.
      const targetScript = await ctx.prisma.script.findUnique({
        where: { id: input.scriptId },
        select: { createdById: true }
      });

      if (!targetScript) {
        return {
          success: false,
          error: 'Script not found'
        };
      }

      if (machine.departmentId && targetScript.createdById !== null) {
        const scriptAssignment = await ctx.prisma.departmentScript.findUnique({
          where: {
            departmentId_scriptId: {
              departmentId: machine.departmentId,
              scriptId: input.scriptId
            }
          }
        });

        if (!scriptAssignment) {
          return {
            success: false,
            error: 'This script is not assigned to the machine\'s department'
          };
        }
      }

      // Validate runAs against the OS pseudo-accounts + this VM's real users
      // before it reaches the executor / guest agent (impersonation + elevation).
      const runAs = await this.normalizeRunAsForMachine(ctx, input.machineId, input.runAs)

      // Extract request metadata
      const { ipAddress, userAgent } = extractRequestMetadata(ctx)

      // Create ScriptExecutor instance
      const scriptExecutor = new ScriptExecutor(ctx.prisma);

      // Execute the script
      const result = await scriptExecutor.executeScript({
        scriptId: input.scriptId,
        machineId: input.machineId,
        inputValues: input.inputValues || {},
        executionType: ExecutionType.ON_DEMAND,
        triggeredById: user.id,
        runAs,
        ipAddress,
        userAgent
      });

      if (!result.success) {
        return {
          success: false,
          error: result.error
        };
      }

      // Query the created execution with relations
      const execution = await ctx.prisma.scriptExecution.findUnique({
        where: { id: result.executionId },
        include: {
          script: {
            include: {
              createdBy: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          },
          machine: {
            select: {
              id: true,
              name: true,
              status: true,
              os: true
            }
          },
          triggeredBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          }
        }
      });

      return {
        success: true,
        message: 'Script execution started',
        execution: execution ? normalizeExecution(execution) : undefined
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Mutation: Cancel a running or pending script execution
   */
  @Mutation(() => ScriptExecutionResponseType)
  @Can('script:manageExecutions', { id: (a) => a.id, scopeVia: 'scriptExecution' })
  async cancelScriptExecution(
    @Arg('id', () => ID) id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScriptExecutionResponseType> {
    try {
      // Query execution to verify it exists
      const execution = await ctx.prisma.scriptExecution.findUnique({
        where: { id },
        include: {
          machine: {
            select: { userId: true }
          }
        }
      });

      if (!execution) {
        return {
          success: false,
          error: 'Execution not found'
        };
      }

      // Create ScriptExecutor instance
      const scriptExecutor = new ScriptExecutor(ctx.prisma);

      // Cancel the execution
      await scriptExecutor.cancelScriptExecution(id);

      // Query updated execution with relations
      const updatedExecution = await ctx.prisma.scriptExecution.findUnique({
        where: { id },
        include: {
          script: {
            include: {
              createdBy: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          },
          machine: {
            select: {
              id: true,
              name: true,
              status: true,
              os: true
            }
          },
          triggeredBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          }
        }
      });

      return {
        success: true,
        message: 'Script execution cancelled',
        execution: updatedExecution ? normalizeExecution(updatedExecution) : undefined
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  // ========================================
  // Scheduling Queries and Mutations
  // ========================================

  /**
   * Helper: Compute schedule type from execution record
   */
  private computeScheduleType(execution: ScheduleTimingFields): ScheduleType {
    if (execution.repeatIntervalMinutes !== null) {
      return ScheduleType.PERIODIC;
    }

    if (!execution.scheduledFor) {
      return ScheduleType.IMMEDIATE;
    }

    const now = new Date();
    const scheduledFor = new Date(execution.scheduledFor);

    if (Math.abs(scheduledFor.getTime() - now.getTime()) < 60000) {
      return ScheduleType.IMMEDIATE;
    }

    return ScheduleType.ONE_TIME;
  }

  /**
   * Helper: Compute next execution time for periodic schedules
   */
  private computeNextExecutionAt(execution: ScheduleTimingFields): Date | undefined {
    if (!execution.repeatIntervalMinutes) {
      return undefined;
    }

    const lastExecuted = execution.lastExecutedAt ? new Date(execution.lastExecutedAt) : new Date();
    const nextExecution = new Date(lastExecuted);
    nextExecution.setMinutes(nextExecution.getMinutes() + execution.repeatIntervalMinutes);

    return nextExecution;
  }

  /**
   * Query: Get scheduled scripts with filters
   */
  @Query(() => [ScheduledScriptType])
  @Can('script:view')
  async scheduledScripts(
    @Arg('filters', () => ScheduledScriptsFiltersInput, { nullable: true }) filters: ScheduledScriptsFiltersInput | null,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScheduledScriptType[]> {
    // scopedWhere requires an authenticated user; bail closed otherwise.
    if (!ctx.user) {
      return [];
    }

    // Bound the page size (this filter is otherwise uncapped).
    if (filters?.limit != null && filters.limit > 100) {
      throw new UserInputError('Limit cannot exceed 100');
    }
    if (filters?.limit != null && filters.limit < 1) {
      throw new UserInputError('Limit must be positive');
    }

    const scheduler = new ScriptScheduler(ctx.prisma);

    // Convert ScheduleType enum to query filters
    type ScheduledScriptsQueryFilters = Parameters<ScriptScheduler['getScheduledScripts']>[0];
    const queryFilters: ScheduledScriptsQueryFilters = {
      machineId: filters?.machineId,
      departmentId: filters?.departmentId,
      scriptId: filters?.scriptId,
      status: filters?.status,
      limit: filters?.limit,
      scheduleType: filters?.scheduleType
        ? (filters.scheduleType === ScheduleType.PERIODIC ? 'periodic' : 'one-time')
        : undefined,
      // Row-level scope narrowing: constrain results to the machines the caller may
      // view (own/department/any). Without this the list leaked every tenant's
      // scheduled executions (including their inputValues). Any machineId/departmentId
      // filter is intersected with this scope inside getScheduledScripts, so an
      // out-of-scope target simply yields no rows.
      machineWhere: (await ctx.scopedWhere!('script:view', {})) as Prisma.MachineWhereInput
    };

    const executions = await scheduler.getScheduledScripts(queryFilters) as ScriptExecutionWithRelations[];

    // Map to ScheduledScriptType with computed fields
    return executions.map(execution => ({
      ...normalizeExecution(execution),
      scheduleType: this.computeScheduleType(execution),
      nextExecutionAt: this.computeNextExecutionAt(execution),
      isActive: execution.status === ExecutionStatus.PENDING || execution.status === ExecutionStatus.RUNNING
    }));
  }

  /**
   * Query: Get a single scheduled script by execution ID
   */
  @Query(() => ScheduledScriptType, { nullable: true })
  @Can('script:view', { id: (a) => a.id, scopeVia: 'scriptExecution' })
  async scheduledScript(
    @Arg('id', () => ID) id: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScheduledScriptType | null> {
    const execution = await ctx.prisma.scriptExecution.findUnique({
      where: { id },
      include: {
        script: {
          include: {
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            }
          }
        },
        machine: {
          select: {
            id: true,
            name: true,
            status: true,
            os: true,
            userId: true
          }
        },
        triggeredBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        }
      }
    });

    if (!execution || execution.executionType !== ExecutionType.SCHEDULED) {
      return null;
    }

    return {
      ...normalizeExecution(execution),
      scheduleType: this.computeScheduleType(execution),
      nextExecutionAt: this.computeNextExecutionAt(execution),
      isActive: execution.status === ExecutionStatus.PENDING || execution.status === ExecutionStatus.RUNNING
    };
  }

  /**
   * Mutation: Schedule a script for execution
   */
  @Mutation(() => ScheduleScriptResponseType)
  @Can('script:schedule', { id: (a) => a.input.scriptId, scopeVia: 'script' })
  async scheduleScript(
    @Arg('input', () => ScheduleScriptInput) input: ScheduleScriptInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScheduleScriptResponseType> {
    try {
      // Validate input
      const user = requireUser(ctx)
      if (!input.machineIds && !input.departmentId) {
        return {
          success: false,
          error: 'Either machineIds or departmentId must be provided'
        };
      }

      if (input.scheduleType === ScheduleType.ONE_TIME && !input.scheduledFor) {
        return {
          success: false,
          error: 'scheduledFor is required for ONE_TIME schedules'
        };
      }

      if (input.scheduleType === ScheduleType.ONE_TIME && input.scheduledFor && input.scheduledFor <= new Date()) {
        return {
          success: false,
          error: 'scheduledFor must be in the future for ONE_TIME schedules'
        };
      }

      if (input.scheduleType === ScheduleType.PERIODIC && (!input.repeatIntervalMinutes || input.repeatIntervalMinutes <= 0)) {
        return {
          success: false,
          error: 'repeatIntervalMinutes must be greater than 0 for PERIODIC schedules'
        };
      }

      // Verify script exists
      const script = await ctx.prisma.script.findUnique({
        where: { id: input.scriptId },
        select: { createdById: true }
      });

      if (!script) {
        return {
          success: false,
          error: 'Script not found'
        };
      }

      // If departmentId provided, verify user has access to schedule for the department.
      if (input.departmentId) {
        const department = await ctx.prisma.department.findUnique({
          where: { id: input.departmentId }
        });

        if (!department) {
          return {
            success: false,
            error: 'Department not found'
          };
        }

        // The caller's script:schedule scope must cover the target department
        // (DEPARTMENT scope over this department, or ANY).
        if (!(await ctx.can!('script:schedule', { departmentId: input.departmentId }))) {
          return {
            success: false,
            error: 'You do not have permission to schedule scripts for this department'
          };
        }
      }

      // If machineIds provided, verify user has access to all machines (batch query to avoid N+1)
      if (input.machineIds && input.machineIds.length > 0) {
        const machines = await ctx.prisma.machine.findMany({
          where: { id: { in: input.machineIds } },
          select: { id: true, userId: true, departmentId: true }
        });

        // Verify all requested machines exist
        if (machines.length !== input.machineIds.length) {
          const foundIds = new Set(machines.map(m => m.id));
          const missingId = input.machineIds.find(id => !foundIds.has(id));
          return {
            success: false,
            error: `Machine ${missingId} not found`
          };
        }

        // Verify the caller's script:schedule scope covers every target machine.
        for (const m of machines) {
          if (!(await ctx.can!('script:schedule', { ownerId: m.userId, departmentId: m.departmentId }))) {
            return {
              success: false,
              error: 'You do not have permission to schedule scripts on one or more of the specified machines'
            };
          }
        }
      }

      // Create scheduler instance
      const scheduler = new ScriptScheduler(ctx.prisma);

      // Validate runAs before it is persisted / forwarded to the guest agent.
      // Scheduling may target many (possibly offline) machines, so we accept
      // only the OS pseudo-accounts here and reject arbitrary values.
      const runAs = normalizeRunAs(input.runAs)

      // Build config (scheduleType set below based on input)
      const config: ScheduleScriptConfig = {
        scriptId: input.scriptId,
        scheduleType: 'immediate', // default, overridden below
        inputValues: input.inputValues || {},
        userId: user.id,
        runAs
      };
      // Map ScheduleType enum to scheduleType string
      if (input.scheduleType === ScheduleType.IMMEDIATE) {
        config.scheduleType = 'immediate';
      } else if (input.scheduleType === ScheduleType.ONE_TIME) {
        config.scheduleType = 'one-time';
        config.scheduledFor = input.scheduledFor;
      } else if (input.scheduleType === ScheduleType.PERIODIC) {
        config.scheduleType = 'periodic';
        config.scheduledFor = input.scheduledFor;
        config.repeatIntervalMinutes = input.repeatIntervalMinutes;
        config.maxExecutions = input.maxExecutions;
      }

      if (input.machineIds) {
        config.machineIds = input.machineIds;
      }

      if (input.departmentId) {
        config.departmentId = input.departmentId;
      }

      // Schedule the script
      const result = await scheduler.scheduleScript(config);

      if (!result.success) {
        return {
          success: false,
          error: result.error
        };
      }

      // Query created executions with full relations
      const executions = await ctx.prisma.scriptExecution.findMany({
        where: {
          id: { in: result.executionIds }
        },
        include: {
          script: {
            include: {
              createdBy: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          },
          machine: {
            select: {
              id: true,
              name: true,
              status: true,
              os: true
            }
          },
          triggeredBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          }
        }
      });

      // Map to ScheduledScriptType
      const scheduledScripts = executions.map(execution => ({
        ...normalizeExecution(execution),
        scheduleType: this.computeScheduleType(execution),
        nextExecutionAt: this.computeNextExecutionAt(execution),
        isActive: execution.status === ExecutionStatus.PENDING || execution.status === ExecutionStatus.RUNNING
      }));

      return {
        success: true,
        message: 'Script scheduled successfully',
        executionIds: result.executionIds,
        executions: scheduledScripts,
        warnings: result.warnings
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Mutation: Update a scheduled script
   */
  @Mutation(() => ScheduleScriptResponseType)
  @Can('script:schedule', { id: (a) => a.input.executionId, scopeVia: 'scriptExecution' })
  async updateScheduledScript(
    @Arg('input', () => UpdateScheduledScriptInput) input: UpdateScheduledScriptInput,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScheduleScriptResponseType> {
    try {
      // Query existing execution to verify it exists and is PENDING
      const user = requireUser(ctx)
      const execution = await ctx.prisma.scriptExecution.findUnique({
        where: { id: input.executionId },
        include: {
          machine: {
            select: { userId: true }
          }
        }
      });

      if (!execution) {
        return {
          success: false,
          error: 'Scheduled script execution not found'
        };
      }

      if (execution.status !== ExecutionStatus.PENDING) {
        return {
          success: false,
          error: `Cannot update execution with status ${execution.status}. Only PENDING executions can be updated.`
        };
      }

      // Validate runAs before it is persisted / forwarded to the guest agent.
      // (undefined stays undefined = "leave unchanged"; invalid values throw.)
      input.runAs = normalizeRunAs(input.runAs);

      // Create scheduler instance
      const scheduler = new ScriptScheduler(ctx.prisma);

      // Update the schedule
      const result = await scheduler.updateScheduledScript(input.executionId, input, user.id);

      if (!result.success) {
        return {
          success: false,
          error: result.error
        };
      }

      // Query updated execution with relations
      const updatedExecution = await ctx.prisma.scriptExecution.findUnique({
        where: { id: input.executionId },
        include: {
          script: {
            include: {
              createdBy: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          },
          machine: {
            select: {
              id: true,
              name: true,
              status: true,
              os: true
            }
          },
          triggeredBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          }
        }
      });

      const scheduledScript = updatedExecution ? {
        ...normalizeExecution(updatedExecution),
        scheduleType: this.computeScheduleType(updatedExecution),
        nextExecutionAt: this.computeNextExecutionAt(updatedExecution),
        isActive: updatedExecution.status === ExecutionStatus.PENDING || updatedExecution.status === ExecutionStatus.RUNNING
      } : null;

      return {
        success: true,
        message: 'Schedule updated successfully',
        executionIds: [input.executionId],
        executions: scheduledScript ? [scheduledScript] : []
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Mutation: Cancel a scheduled script
   */
  @Mutation(() => ScheduleScriptResponseType)
  @Can('script:schedule', { id: (a) => a.executionId, scopeVia: 'scriptExecution' })
  async cancelScheduledScript(
    @Arg('executionId', () => ID) executionId: string,
    @Ctx() ctx: InfinibayContext
  ): Promise<ScheduleScriptResponseType> {
    try {
      // Query execution to verify it exists and is cancellable
      const user = requireUser(ctx)
      const execution = await ctx.prisma.scriptExecution.findUnique({
        where: { id: executionId },
        include: {
          machine: {
            select: { userId: true }
          }
        }
      });

      if (!execution) {
        return {
          success: false,
          error: 'Scheduled script execution not found'
        };
      }

      if (execution.status !== ExecutionStatus.PENDING && execution.status !== ExecutionStatus.RUNNING) {
        return {
          success: false,
          error: `Cannot cancel execution with status ${execution.status}`
        };
      }

      // Create scheduler instance
      const scheduler = new ScriptScheduler(ctx.prisma);

      // Cancel the schedule
      await scheduler.cancelScheduledScript(executionId, user.id);

      return {
        success: true,
        message: 'Schedule cancelled successfully',
        executionIds: [executionId]
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message
      };
    }
  }
}
