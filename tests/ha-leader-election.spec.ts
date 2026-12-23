import { describe, it, expect, jest, afterEach } from '@jest/globals'
import { Client as PgClient } from 'pg'
import {
  LeaderElectionService,
  VERIFY_ADVISORY_LOCK_SQL,
  computeLeaderQueryTimeoutMs,
  createDefaultLeaderLockClient,
  type LeaderLockClient,
  type LeaderLockClientOptions
} from '../app/services/ha/LeaderElectionService'

class MockPgClient implements LeaderLockClient {
  connected = false
  ended = false
  queries: Array<{ sql: string, params?: unknown[] }> = []
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  onQuery: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>

  constructor (onQuery: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) {
    this.onQuery = onQuery
  }

  async connect (): Promise<void> {
    this.connected = true
  }

  async query<T = Record<string, unknown>> (sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
    this.queries.push({ sql, params })
    return await this.onQuery(sql, params) as { rows: T[] }
  }

  async end (): Promise<void> {
    this.ended = true
    this.connected = false
  }

  on (event: 'error' | 'end', listener: (...args: unknown[]) => void): void {
    const arr = this.handlers.get(event) ?? []
    arr.push(listener)
    this.handlers.set(event, arr)
  }

  emit (event: 'error' | 'end', ...args: unknown[]): void {
    for (const fn of this.handlers.get(event) ?? []) {
      fn(...args)
    }
  }
}

describe('LeaderElectionService', () => {
  const activeServices: LeaderElectionService[] = []

  afterEach(async () => {
    while (activeServices.length > 0) {
      const svc = activeServices.pop()
      if (svc) await svc.stop()
    }
  })

  it('immediately returns isLeader=true in single-node mode with zero DB connections', async () => {
    const clientFactory = jest.fn(() => {
      throw new Error('should not create PG client in single-node mode')
    })

    const svc = new LeaderElectionService({
      clusterMode: 'single',
      clientFactory
    })
    activeServices.push(svc)

    expect(svc.isHaMode()).toBe(false)
    expect(svc.isLeader()).toBe(true)

    const taskStart = jest.fn<() => void>()
    const taskStop = jest.fn<() => void>()
    svc.registerLeaderTask('crons', { start: taskStart, stop: taskStop })

    await svc.start()
    expect(clientFactory).not.toHaveBeenCalled()
    expect(taskStart).toHaveBeenCalledTimes(1)

    const ran = await svc.runIfLeader(() => 'ok')
    expect(ran).toBe('ok')

    await svc.stop()
    expect(taskStop).toHaveBeenCalledTimes(1)
  })

  it('acquires pg_try_advisory_lock in HA mode, verifies exact lock key via pg_locks with bounded timeouts, and unlocks on stop', async () => {
    let lockHeld = false
    let capturedOpts: LeaderLockClientOptions | undefined
    const client = new MockPgClient(async (sql) => {
      if (sql.includes('pg_try_advisory_lock')) {
        lockHeld = true
        return { rows: [{ acquired: true }] }
      }
      if (sql.includes('pg_locks')) {
        return { rows: [{ held: lockHeld }] }
      }
      if (sql.includes('pg_advisory_unlock')) {
        lockHeld = false
        return { rows: [{ released: true }] }
      }
      return { rows: [] }
    })

    const svc = new LeaderElectionService({
      clusterMode: 'ha',
      lockKey: 'infinibay-leader',
      databaseUrl: 'postgresql://user:pass@localhost:5432/infinibay',
      pollIntervalMs: 5000,
      clientFactory: (_url, opts) => {
        capturedOpts = opts
        return client
      }
    })
    activeServices.push(svc)

    const transitions: boolean[] = []
    svc.onLeaderChange(v => transitions.push(v))

    const taskStart = jest.fn<() => void>()
    const taskStop = jest.fn<() => void>()
    svc.registerLeaderTask('crons', { start: taskStart, stop: taskStop })

    await svc.start()
    expect(svc.isLeader()).toBe(true)
    expect(transitions).toEqual([true])
    expect(taskStart).toHaveBeenCalledTimes(1)

    // Verify bounded timeouts strictly < pollIntervalMs
    expect(capturedOpts).toBeDefined()
    expect(capturedOpts!.queryTimeoutMs).toBeLessThan(5000)
    expect(capturedOpts!.statementTimeoutMs).toBeLessThan(5000)
    expect(capturedOpts!.connectionTimeoutMs).toBeLessThan(5000)

    // Second poll verifies exact lock key in pg_locks, NOT re-calling pg_try_advisory_lock
    await svc.pollOnce()
    const lockCalls = client.queries.filter(q => q.sql.includes('pg_try_advisory_lock'))
    const verifyCalls = client.queries.filter(q => q.sql.includes('pg_locks'))
    expect(lockCalls).toHaveLength(1)
    expect(verifyCalls).toHaveLength(1)
    expect(verifyCalls[0].sql).toBe(VERIFY_ADVISORY_LOCK_SQL)
    expect(verifyCalls[0].sql).toContain('hashtext($1)')
    expect(verifyCalls[0].sql).toContain('classid')
    expect(verifyCalls[0].sql).toContain('objid')
    expect(verifyCalls[0].params).toEqual(['infinibay-leader'])

    await svc.stop()
    expect(svc.isLeader()).toBe(false)
    expect(taskStop).toHaveBeenCalledTimes(1)
    expect(client.queries.some(q => q.sql.includes('pg_advisory_unlock'))).toBe(true)
    expect(client.ended).toBe(true)
  })

  it('stays standby when another control-plane node holds the advisory lock', async () => {
    const client = new MockPgClient(async (sql) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: false }] }
      }
      return { rows: [] }
    })

    const svc = new LeaderElectionService({
      clusterMode: 'ha',
      databaseUrl: 'postgresql://user:pass@localhost:5432/infinibay',
      pollIntervalMs: 60000,
      clientFactory: () => client
    })
    activeServices.push(svc)

    const taskStart = jest.fn<() => void>()
    svc.registerLeaderTask('crons', { start: taskStart, stop: jest.fn<() => void>() })

    await svc.start()
    expect(svc.isLeader()).toBe(false)
    expect(taskStart).not.toHaveBeenCalled()
    await expect(svc.runIfLeader(() => 'nope')).resolves.toBeUndefined()
  })

  it('stops leader tasks on disconnect and automatically reconnects and re-acquires leadership', async () => {
    const clients: MockPgClient[] = []
    const svc = new LeaderElectionService({
      clusterMode: 'ha',
      databaseUrl: 'postgresql://user:pass@localhost:5432/infinibay',
      pollIntervalMs: 60000,
      clientFactory: () => {
        const c = new MockPgClient(async (sql) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] }
          if (sql.includes('pg_locks')) return { rows: [{ held: true }] }
          if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: true }] }
          return { rows: [] }
        })
        clients.push(c)
        return c
      }
    })
    activeServices.push(svc)

    const taskStart = jest.fn<() => void>()
    const taskStop = jest.fn<() => void>()
    svc.registerLeaderTask('failover', { start: taskStart, stop: taskStop })

    await svc.start()
    expect(svc.isLeader()).toBe(true)
    expect(clients).toHaveLength(1)
    expect(taskStart).toHaveBeenCalledTimes(1)

    // Simulate PG connection drop (e.g., Patroni failover)
    clients[0].emit('end')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(svc.isLeader()).toBe(false)
    expect(taskStop).toHaveBeenCalledTimes(1)

    // Next poll reconnects with a fresh dedicated client and re-acquires leadership
    await svc.pollOnce()
    expect(clients).toHaveLength(2)
    expect(svc.isLeader()).toBe(true)
    expect(taskStart).toHaveBeenCalledTimes(2)
  })

  it('clamps queryTimeoutMs strictly below pollIntervalMs and creates a native pg.Client', () => {
    expect(computeLeaderQueryTimeoutMs(5000)).toBe(3500)
    expect(computeLeaderQueryTimeoutMs(5000, 9999)).toBe(4900)
    expect(computeLeaderQueryTimeoutMs(1000, 500)).toBe(500)

    const nativeClient = createDefaultLeaderLockClient('postgresql://u:p@db:5432/infinibay', {
      queryTimeoutMs: 3000,
      statementTimeoutMs: 3000,
      connectionTimeoutMs: 3000
    })
    expect(nativeClient).toBeInstanceOf(PgClient)
  })
})
