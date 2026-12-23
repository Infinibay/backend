import {
  assertFencingTimingInvariant,
  FAILOVER_GRACE_MS,
  HEARTBEAT_INTERVAL_MS,
  NODE_STALE_AFTER_MS,
  SELF_FENCE_TIMEOUT_MS
} from '../app/services/node/NodeCapacity'
import { isVerifiedQemuPid, SelfFencingController } from '../agent/self-fencing'
import { LinuxWatchdog } from '../agent/watchdog'

describe('HA Fencing Timing Invariants', () => {
  it('enforces T_self_fence (30s) < T_stale (35s) < T_failover (40s)', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(10_000)
    expect(SELF_FENCE_TIMEOUT_MS).toBe(30_000)
    expect(NODE_STALE_AFTER_MS).toBe(35_000)
    expect(FAILOVER_GRACE_MS).toBe(40_000)
    expect(SELF_FENCE_TIMEOUT_MS).toBeLessThan(NODE_STALE_AFTER_MS)
    expect(NODE_STALE_AFTER_MS).toBeLessThan(FAILOVER_GRACE_MS)
    expect(() => assertFencingTimingInvariant(30_000, 40_000)).not.toThrow()
  })

  it('throws when T_self_fence >= T_failover', () => {
    expect(() => assertFencingTimingInvariant(40_000, 40_000)).toThrow(/Fencing timing invariant violated/)
    expect(() => assertFencingTimingInvariant(45_000, 40_000)).toThrow(/Fencing timing invariant violated/)
    expect(() => assertFencingTimingInvariant(0, 40_000)).toThrow(/Invalid SELF_FENCE_TIMEOUT_MS/)
  })
})

describe('isVerifiedQemuPid', () => {
  it('accepts direct qemu-system-x86_64 with matching -pidfile', () => {
    const cmdline = '/usr/bin/qemu-system-x86_64\0-name\0vm-1\0-pidfile\0/opt/infinibay/pids/vm-1.pid\0-daemonize'
    expect(isVerifiedQemuPid(cmdline, '/opt/infinibay/pids/vm-1.pid')).toBe(true)
  })

  it('accepts numactl-wrapped qemu-system-x86_64 with matching -pidfile', () => {
    const cmdline = '/usr/bin/numactl\0--cpunodebind=0\0/usr/bin/qemu-system-x86_64\0-pidfile\0/opt/infinibay/pids/vm-2.pid'
    expect(isVerifiedQemuPid(cmdline, '/opt/infinibay/pids/vm-2.pid')).toBe(true)
  })

  it('rejects non-QEMU processes (PID reuse protection)', () => {
    expect(isVerifiedQemuPid('/usr/lib/postgresql/17/bin/postgres\0-D\0/var/lib/pg', '/opt/infinibay/pids/vm-1.pid')).toBe(false)
    expect(isVerifiedQemuPid('/usr/sbin/sshd\0-D', '/opt/infinibay/pids/vm-1.pid')).toBe(false)
    expect(isVerifiedQemuPid(null, '/opt/infinibay/pids/vm-1.pid')).toBe(false)
    expect(isVerifiedQemuPid('', '/opt/infinibay/pids/vm-1.pid')).toBe(false)
  })

  it('rejects a QEMU process whose -pidfile belongs to a different VM', () => {
    const cmdline = '/usr/bin/qemu-system-x86_64\0-pidfile\0/opt/infinibay/pids/other-vm.pid'
    expect(isVerifiedQemuPid(cmdline, '/opt/infinibay/pids/vm-1.pid')).toBe(false)
  })

  it('rejects arbitrary scripts mentioning qemu or pidfile without -pidfile flag', () => {
    const fakeScript = '/bin/bash\0-c\0echo qemu-system-x86_64 -pidfile /opt/infinibay/pids/vm-1.pid'
    expect(isVerifiedQemuPid(fakeScript, '/opt/infinibay/pids/vm-1.pid')).toBe(false)
    const noPidfileFlag = '/usr/bin/qemu-system-x86_64\0-drive\0/opt/infinibay/pids/vm-1.pid'
    expect(isVerifiedQemuPid(noPidfileFlag, '/opt/infinibay/pids/vm-1.pid')).toBe(false)
  })
})

describe('SelfFencingController', () => {
  it('resets failure timer when heartbeat recovers before timeout', () => {
    let clock = 100_000
    const killed: Array<[number, NodeJS.Signals]> = []
    const onFenced = jest.fn()

    const ctrl = new SelfFencingController({
      pidDir: '/opt/infinibay/pids',
      timeoutMs: 30_000,
      failoverGraceMs: 40_000,
      onFenced,
      deps: {
        now: () => clock,
        readdirSync: () => ['vm-1.pid'],
        readFileSync: () => '4242',
        readProcCmdline: () => '/usr/bin/qemu-system-x86_64\0-pidfile\0/opt/infinibay/pids/vm-1.pid',
        killProcess: (pid, sig) => { killed.push([pid, sig]) },
        unlinkSync: () => {},
        log: () => {}
      }
    })

    expect(ctrl.recordHeartbeatFailure('timeout')).toBeNull()
    clock += 20_000
    expect(ctrl.recordHeartbeatFailure('timeout')).toBeNull()
    expect(ctrl.isFenced).toBe(false)

    // Control plane recovers before 30s
    ctrl.recordHeartbeatSuccess()
    expect(ctrl.consecutiveFailureMs).toBe(0)

    clock += 25_000
    expect(ctrl.recordHeartbeatFailure('new failure')).toBeNull()
    expect(ctrl.isFenced).toBe(false)
    expect(killed).toHaveLength(0)
    expect(onFenced).not.toHaveBeenCalled()
    ctrl.stop()
  })

  it('SIGKILLs only verified QEMU PIDs and skips unsafe/reused PIDs after 30s of failures', () => {
    let clock = 500_000
    const killed: Array<[number, NodeJS.Signals]> = []
    const unlinked: string[] = []
    const onFenced = jest.fn()

    const files: Record<string, string> = {
      '/opt/infinibay/pids/vm-good.pid': '1001\n',
      '/opt/infinibay/pids/vm-reused.pid': '1002\n',
      '/opt/infinibay/pids/vm-init.pid': '1\n',
      '/opt/infinibay/pids/vm-self.pid': `${process.pid}\n`,
      '/opt/infinibay/pids/vm-corrupt.pid': 'not-a-pid\n',
      '/opt/infinibay/pids/vm-dead.pid': '1003\n'
    }

    const cmdlines: Record<number, string | null> = {
      1001: '/usr/bin/qemu-system-x86_64\0-pidfile\0/opt/infinibay/pids/vm-good.pid',
      1002: '/usr/bin/node\0/app/server.js', // Recycled PID -> MUST NOT KILL
      1003: '/usr/bin/qemu-system-x86_64\0-pidfile\0/opt/infinibay/pids/vm-dead.pid'
    }

    const ctrl = new SelfFencingController({
      pidDir: '/opt/infinibay/pids',
      timeoutMs: 30_000,
      failoverGraceMs: 40_000,
      onFenced,
      deps: {
        now: () => clock,
        readdirSync: () => Object.keys(files).map(p => p.split('/').pop()!),
        readFileSync: (p) => files[p],
        readProcCmdline: (pid) => cmdlines[pid] ?? null,
        killProcess: (pid, sig) => {
          if (pid === 1003) {
            const err: any = new Error('No such process')
            err.code = 'ESRCH'
            throw err
          }
          killed.push([pid, sig])
        },
        unlinkSync: (p) => { unlinked.push(p) },
        log: () => {}
      }
    })

    // First failure at t=0
    expect(ctrl.recordHeartbeatFailure('ECONNREFUSED')).toBeNull()
    // Second failure at t=20s (still < 30s)
    clock += 20_000
    expect(ctrl.recordHeartbeatFailure('ECONNREFUSED')).toBeNull()
    expect(killed).toHaveLength(0)

    // Third failure at t=30s -> triggers self-fencing!
    clock += 10_000
    const result = ctrl.recordHeartbeatFailure('ECONNREFUSED')
    expect(result).not.toBeNull()
    expect(ctrl.isFenced).toBe(true)
    expect(result!.killedCount).toBe(1)
    expect(killed).toEqual([[1001, 'SIGKILL']])
    expect(unlinked).toEqual(['/opt/infinibay/pids/vm-good.pid'])

    const byFile = Object.fromEntries(result!.records.map(r => [r.pidFile.split('/').pop(), r.status]))
    expect(byFile['vm-good.pid']).toBe('killed')
    expect(byFile['vm-reused.pid']).toBe('skipped_not_qemu')
    expect(byFile['vm-init.pid']).toBe('skipped_invalid_pid')
    expect(byFile['vm-self.pid']).toBe('skipped_invalid_pid')
    expect(byFile['vm-corrupt.pid']).toBe('skipped_invalid_pid')
    expect(byFile['vm-dead.pid']).toBe('already_dead')
    expect(onFenced).toHaveBeenCalledTimes(1)
    ctrl.stop()
  })

  it('anchors 30s deadline to lastSuccessfulHeartbeatAt so hung HTTP timeouts cannot push fencing past 40s', () => {
    let clock = 10_000
    const killed: Array<[number, NodeJS.Signals]> = []
    const onFenced = jest.fn()

    const ctrl = new SelfFencingController({
      pidDir: '/opt/infinibay/pids',
      timeoutMs: 30_000,
      failoverGraceMs: 40_000,
      onFenced,
      deps: {
        now: () => clock,
        readdirSync: () => ['vm-1.pid'],
        readFileSync: () => '2001',
        readProcCmdline: () => '/usr/bin/qemu-system-x86_64\0-pidfile\0/opt/infinibay/pids/vm-1.pid',
        killProcess: (pid, sig) => { killed.push([pid, sig]) },
        unlinkSync: () => {},
        log: () => {}
      }
    })

    // Successful ACK at t=0
    ctrl.recordHeartbeatSuccess()
    // Next heartbeat at t=10s hangs 8s and fails at t=18s (not yet 30s since ACK)
    clock += 18_000
    expect(ctrl.recordHeartbeatFailure('HTTP timeout')).toBeNull()
    expect(ctrl.isFenced).toBe(false)

    // Next attempt fails at t=30s (only 12s after first failure, but 30s since last ACK!)
    // MUST self-fence now (< 40s leader failover grace).
    clock += 12_000
    const result = ctrl.recordHeartbeatFailure('HTTP timeout')
    expect(result).not.toBeNull()
    expect(ctrl.isFenced).toBe(true)
    expect(killed).toEqual([[2001, 'SIGKILL']])
    expect(onFenced).toHaveBeenCalledTimes(1)
    ctrl.stop()
  })
})

describe('LinuxWatchdog', () => {
  it('opens, kicks, and disarms with magic close V on graceful shutdown', () => {
    const writes: string[] = []
    let closed = false
    const wd = new LinuxWatchdog({
      devicePath: '/dev/watchdog',
      log: () => {},
      fsOps: {
        openSync: () => 42,
        writeSync: (_fd, data) => { writes.push(data); return data.length },
        closeSync: () => { closed = true }
      }
    })

    expect(wd.open()).toBe(true)
    expect(wd.isActive).toBe(true)
    expect(wd.kick()).toBe(true)
    expect(wd.kick()).toBe(true)
    wd.closeGracefully()
    expect(wd.isActive).toBe(false)
    expect(closed).toBe(true)
    expect(writes).toEqual(['1', '1', 'V'])
  })

  it('degrades gracefully when watchdog device is unavailable', () => {
    const wd = new LinuxWatchdog({
      devicePath: '/dev/watchdog-missing',
      log: () => {},
      fsOps: {
        openSync: () => { throw new Error('ENOENT') },
        writeSync: () => 0,
        closeSync: () => {}
      }
    })

    expect(wd.open()).toBe(false)
    expect(wd.isActive).toBe(false)
    expect(wd.kick()).toBe(false)
  })
})
