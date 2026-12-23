import { Client as PgClient } from 'pg'
import logger from '@main/logger'

/**
 * Dedicated, non-pooled PostgreSQL client interface for session-scoped advisory locks.
 *
 * Advisory locks in PostgreSQL are bound to the database SESSION (TCP connection).
 * Pooled Prisma queries MUST NEVER be used for advisory locks because each query
 * can be routed to a different backend session (making unlock fail or leaking locks).
 */
export interface LeaderLockClient {
  connect(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
  end(): Promise<void>
  on?(event: 'error' | 'end', listener: (...args: unknown[]) => void): void
}

export interface LeaderTask {
  start: () => void | Promise<void>
  stop: () => void | Promise<void>
}

export interface LeaderLockClientOptions {
  queryTimeoutMs: number
  statementTimeoutMs: number
  connectionTimeoutMs: number
}

export interface LeaderElectionOptions {
  /** Cluster mode override (defaults to process.env.INFINIBAY_CLUSTER_MODE). */
  clusterMode?: string
  /** Advisory lock key passed to hashtext($1) (default: 'infinibay-leader'). */
  lockKey?: string
  /** Poll / liveness check interval in milliseconds (default: 5000). */
  pollIntervalMs?: number
  /** Query/statement timeout in ms; strictly clamped below pollIntervalMs (default: 70% of pollIntervalMs). */
  queryTimeoutMs?: number
  /** PostgreSQL connection string (defaults to process.env.DATABASE_URL). */
  databaseUrl?: string
  /** Optional custom dedicated PG client factory (used in tests). */
  clientFactory?: (databaseUrl: string, clientOpts: LeaderLockClientOptions) => LeaderLockClient
}

const DEFAULT_LOCK_KEY = 'infinibay-leader'
const DEFAULT_POLL_INTERVAL_MS = 5000

/**
 * Compute a safe query/statement/connect timeout strictly smaller than `pollIntervalMs`,
 * so a wedged Patroni/HAProxy TCP socket cannot stall leader liveness checks past a poll window.
 */
export function computeLeaderQueryTimeoutMs (pollIntervalMs: number, requestedTimeoutMs?: number): number {
  const maxAllowed = Math.max(250, pollIntervalMs - 100)
  const desired = requestedTimeoutMs ?? Math.floor(pollIntervalMs * 0.7)
  return Math.max(250, Math.min(desired, maxAllowed))
}

/**
 * Exact PostgreSQL query to verify this dedicated session holds the specific
 * single-key advisory lock (`pg_try_advisory_lock(hashtext($1))`).
 *
 * `hashtext($1)` returns signed int4 promoted to bigint; PostgreSQL stores the
 * upper 32 bits in `classid` (oid) and lower 32 bits in `objid` (oid) with `objsubid = 1`.
 */
export const VERIFY_ADVISORY_LOCK_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_locks
  WHERE locktype = 'advisory'
    AND pid = pg_backend_pid()
    AND objsubid = 1
    AND classid = ((hashtext($1)::bigint >> 32) & x'ffffffff'::bigint)::oid
    AND objid = (hashtext($1)::bigint & x'ffffffff'::bigint)::oid
) AS held`

/**
 * Create a dedicated, non-pooled native `pg.Client` for session-scoped advisory locking
 * with strict query, statement, and connect timeouts.
 */
export function createDefaultLeaderLockClient (
  databaseUrl: string,
  clientOpts: LeaderLockClientOptions
): LeaderLockClient {
  const client = new PgClient({
    connectionString: databaseUrl,
    query_timeout: clientOpts.queryTimeoutMs,
    statement_timeout: clientOpts.statementTimeoutMs,
    connectionTimeoutMillis: clientOpts.connectionTimeoutMs,
    application_name: 'infinibay-leader-election'
  })
  return client as unknown as LeaderLockClient
}

/**
 * Control Plane Leader Election backed by PostgreSQL session-scoped advisory locks
 * (`pg_try_advisory_lock(hashtext('infinibay-leader'))`).
 *
 * - In single-node mode (`INFINIBAY_CLUSTER_MODE !== 'ha'`): immediately returns
 *   `isLeader() === true` with zero database connections or timers.
 * - In HA mode (`INFINIBAY_CLUSTER_MODE === 'ha'`): maintains a dedicated non-pooled
 *   native `pg.Client` session with bounded `query_timeout`/`statement_timeout`,
 *   acquires the advisory lock without re-entrant stacking, verifies exact key
 *   ownership on each tick via `pg_locks`, reconnects automatically after network
 *   or Patroni failover, and releases the lock cleanly on shutdown.
 */
export class LeaderElectionService {
  private readonly clusterMode: string
  private readonly lockKey: string
  private readonly pollIntervalMs: number
  private readonly queryTimeoutMs: number
  private readonly databaseUrl: string
  private readonly clientFactory: (databaseUrl: string, clientOpts: LeaderLockClientOptions) => LeaderLockClient

  private client: LeaderLockClient | null = null
  private leader = false
  private started = false
  private stopped = false
  private pollTimer: NodeJS.Timeout | null = null
  private tickInFlight = false

  private readonly listeners = new Set<(isLeader: boolean) => void>()
  private readonly tasks = new Map<string, { task: LeaderTask, running: boolean }>()

  constructor (opts: LeaderElectionOptions = {}) {
    this.clusterMode = (opts.clusterMode ?? process.env.INFINIBAY_CLUSTER_MODE ?? 'single').toLowerCase()
    this.lockKey = opts.lockKey ?? DEFAULT_LOCK_KEY
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.queryTimeoutMs = computeLeaderQueryTimeoutMs(this.pollIntervalMs, opts.queryTimeoutMs)
    this.databaseUrl = opts.databaseUrl ?? process.env.DATABASE_URL ?? ''
    this.clientFactory = opts.clientFactory ?? createDefaultLeaderLockClient

    // In single-node mode, this instance is unconditionally the leader.
    if (!this.isHaMode()) {
      this.leader = true
    }
  }

  isHaMode (): boolean {
    return this.clusterMode === 'ha'
  }

  isLeader (): boolean {
    if (!this.isHaMode()) return true
    return this.leader
  }

  /**
   * Subscribe to leadership transitions. Returns an unsubscribe function.
   */
  onLeaderChange (listener: (isLeader: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Register a leader-only background task (e.g. cron jobs, NodeFailoverService,
   * startup reconcilers, BackupScheduleService).
   * If this node is already started and holds leadership, the task starts immediately.
   * When leadership is lost or the service stops, `task.stop()` is invoked.
   */
  registerLeaderTask (name: string, task: LeaderTask): () => void {
    const entry = { task, running: false }
    this.tasks.set(name, entry)

    if (this.started && this.isLeader()) {
      void this.startTask(name, entry)
    }

    return () => {
      const existing = this.tasks.get(name)
      if (existing) {
        this.tasks.delete(name)
        if (existing.running) {
          void this.stopTask(name, existing)
        }
      }
    }
  }

  /**
   * Execute `fn` only if this instance currently holds leadership.
   */
  async runIfLeader<T> (fn: () => Promise<T> | T): Promise<T | undefined> {
    if (!this.isLeader()) {
      return undefined
    }
    return await fn()
  }

  /**
   * Start leader election. Idempotent.
   */
  async start (): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false

    if (!this.isHaMode()) {
      this.leader = true
      await this.startAllTasks()
      return
    }

    logger.info(
      `👑 LeaderElectionService starting in HA mode (lockKey=${this.lockKey}, poll=${this.pollIntervalMs}ms, timeout=${this.queryTimeoutMs}ms)`
    )
    await this.pollOnce()

    this.pollTimer = setInterval(() => {
      void this.pollOnce()
    }, this.pollIntervalMs)
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref()
    }
  }

  /**
   * Stop leader election, stop all leader-only tasks, unlock the advisory lock,
   * and close the dedicated PostgreSQL session.
   */
  async stop (): Promise<void> {
    if (this.stopped && !this.started) return
    this.stopped = true
    this.started = false

    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }

    const wasLeader = this.leader
    await this.stopAllTasks()

    if (this.isHaMode()) {
      this.leader = false
      if (wasLeader) {
        this.notifyListeners(false)
      }
      await this.releaseAndCloseClient(wasLeader)
    }
  }

  /**
   * Execute one acquisition/verification cycle (also callable directly in tests).
   */
  async pollOnce (): Promise<boolean> {
    if (!this.isHaMode()) {
      return true
    }
    if (this.stopped || this.tickInFlight) {
      return this.leader
    }

    this.tickInFlight = true
    try {
      await this.ensureConnected()
      const client = this.client
      if (!client) {
        await this.handleLeadershipLost('dedicated PG client unavailable')
        return false
      }

      if (this.leader) {
        // Verify the dedicated session is still alive AND still holds our exact advisory lock.
        // We intentionally do NOT call pg_try_advisory_lock again here because PG
        // advisory locks are re-entrant within the same session.
        const check = await client.query<{ held: boolean }>(
          VERIFY_ADVISORY_LOCK_SQL,
          [this.lockKey]
        )
        const stillHeld = Boolean(check.rows[0]?.held)
        if (!stillHeld) {
          await this.handleLeadershipLost('advisory lock no longer held by session')
          // Immediately attempt to re-acquire in the same tick.
          return await this.tryAcquire(client)
        }
        return true
      }

      return await this.tryAcquire(client)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn(`👑 LeaderElectionService poll failed (${msg}); resetting dedicated connection`)
      await this.handleLeadershipLost(msg)
      await this.safeCloseClient()
      return false
    } finally {
      this.tickInFlight = false
    }
  }

  private async tryAcquire (client: LeaderLockClient): Promise<boolean> {
    const res = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
      [this.lockKey]
    )
    const acquired = Boolean(res.rows[0]?.acquired)
    if (acquired && !this.leader) {
      this.leader = true
      logger.info(`👑 Control plane leadership ACQUIRED (lockKey=${this.lockKey})`)
      this.notifyListeners(true)
      await this.startAllTasks()
    }
    return this.leader
  }

  private async ensureConnected (): Promise<void> {
    if (this.client) return
    if (!this.databaseUrl) {
      throw new Error('DATABASE_URL is not configured for HA leader election')
    }

    const client = this.clientFactory(this.databaseUrl, {
      queryTimeoutMs: this.queryTimeoutMs,
      statementTimeoutMs: this.queryTimeoutMs,
      connectionTimeoutMs: this.queryTimeoutMs
    })
    if (typeof client.on === 'function') {
      client.on('error', (err) => {
        logger.warn('👑 LeaderElectionService dedicated PG client error:', err)
        void this.handleDisconnect(client)
      })
      client.on('end', () => {
        if (!this.stopped) {
          logger.warn('👑 LeaderElectionService dedicated PG client disconnected')
          void this.handleDisconnect(client)
        }
      })
    }

    await client.connect()
    this.client = client
  }

  private async handleDisconnect (disconnectedClient: LeaderLockClient): Promise<void> {
    if (this.client === disconnectedClient) {
      this.client = null
    }
    await this.handleLeadershipLost('dedicated PG connection closed')
  }

  private async handleLeadershipLost (reason: string): Promise<void> {
    if (!this.leader) return
    this.leader = false
    logger.warn(`👑 Control plane leadership LOST (${reason})`)
    await this.stopAllTasks()
    this.notifyListeners(false)
  }

  private async releaseAndCloseClient (unlockFirst: boolean): Promise<void> {
    const client = this.client
    this.client = null
    if (!client) return

    if (unlockFirst) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1)) AS released', [this.lockKey])
        logger.info(`👑 Released leader advisory lock (lockKey=${this.lockKey})`)
      } catch (err) {
        logger.warn('👑 Failed to explicitly unlock advisory lock on shutdown (session close will release it):', err)
      }
    }

    try {
      await client.end()
    } catch (err) {
      logger.warn('👑 Error closing leader election PG client:', err)
    }
  }

  private async safeCloseClient (): Promise<void> {
    const client = this.client
    this.client = null
    if (!client) return
    try {
      await client.end()
    } catch {
      // ignore close errors on already-broken socket
    }
  }

  private notifyListeners (isLeader: boolean): void {
    for (const listener of this.listeners) {
      try {
        listener(isLeader)
      } catch (err) {
        logger.error('👑 LeaderElectionService listener threw:', err)
      }
    }
  }

  private async startAllTasks (): Promise<void> {
    for (const [name, entry] of this.tasks.entries()) {
      await this.startTask(name, entry)
    }
  }

  private async stopAllTasks (): Promise<void> {
    for (const [name, entry] of this.tasks.entries()) {
      await this.stopTask(name, entry)
    }
  }

  private async startTask (name: string, entry: { task: LeaderTask, running: boolean }): Promise<void> {
    if (entry.running) return
    entry.running = true
    try {
      await entry.task.start()
    } catch (err) {
      entry.running = false
      logger.error(`👑 Failed to start leader task '${name}':`, err)
    }
  }

  private async stopTask (name: string, entry: { task: LeaderTask, running: boolean }): Promise<void> {
    if (!entry.running) return
    entry.running = false
    try {
      await entry.task.stop()
    } catch (err) {
      logger.error(`👑 Failed to stop leader task '${name}':`, err)
    }
  }
}

let singleton: LeaderElectionService | null = null
let disconnectHookRegistered = false

export function getLeaderElectionService (): LeaderElectionService {
  if (!singleton) {
    singleton = new LeaderElectionService()
    if (!disconnectHookRegistered && process.env.NODE_ENV !== 'test') {
      disconnectHookRegistered = true
      try {
        // Lazy require avoids pulling @utils/database -> modelsCallbacks -> type-graphql
        // into lightweight callers and unit tests.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const dbMod = require('@utils/database') as { registerBeforeDisconnect?: (fn: () => Promise<void> | void) => void }
        if (typeof dbMod?.registerBeforeDisconnect === 'function') {
          dbMod.registerBeforeDisconnect(async () => {
            if (singleton) {
              await singleton.stop()
            }
          })
        }
      } catch {
        // Best-effort hook registration; explicit stop() still unlocks cleanly.
      }
    }
  }
  return singleton
}

export function resetLeaderElectionServiceForTests (): void {
  if (singleton) {
    void singleton.stop()
    singleton = null
  }
}
