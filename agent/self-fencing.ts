import fs from 'fs'
import path from 'path'
import { performance } from 'node:perf_hooks'
import {
  assertFencingTimingInvariant,
  FAILOVER_GRACE_MS,
  SELF_FENCE_TIMEOUT_MS
} from '../app/services/node/NodeCapacity'

export interface SelfFenceKillRecord {
  pid: number
  pidFile: string
  status: 'killed' | 'already_dead' | 'skipped_not_qemu' | 'skipped_invalid_pid' | 'error'
  reason?: string
}

export interface SelfFenceResult {
  triggeredAt: Date
  elapsedFailureMs: number
  records: SelfFenceKillRecord[]
  killedCount: number
}

export interface SelfFencingDeps {
  /** Read directory entries in PID_DIR. */
  readdirSync?: (dir: string) => string[]
  /** Read a pidfile's UTF-8 text. */
  readFileSync?: (filePath: string, encoding: 'utf8') => string
  /** Read `/proc/<pid>/cmdline` (raw Buffer or string). Return null if inaccessible. */
  readProcCmdline?: (pid: number) => string | null
  /** Send a signal to a PID (defaults to `process.kill`). */
  killProcess?: (pid: number, signal: NodeJS.Signals) => void
  /** Best-effort unlink of stale pidfile after SIGKILL. */
  unlinkSync?: (filePath: string) => void
  /** Monotonic/wall clock in ms (defaults to `Date.now`). */
  now?: () => number
  /** Logger callback. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

export interface SelfFencingOptions {
  pidDir: string
  /** Consecutive heartbeat failure window before self-fencing (default 30s). */
  timeoutMs?: number
  /** Leader failover grace window (default 40s). Used to enforce T_self_fence < T_failover. */
  failoverGraceMs?: number
  /** Whether self-fencing is active (default true). */
  enabled?: boolean
  /** Callback invoked after local QEMU processes are SIGKILLed (e.g. halt/exit agent). */
  onFenced?: (result: SelfFenceResult) => void
  /** Injectable OS/FS deps for deterministic testing. */
  deps?: SelfFencingDeps
}

const QEMU_BIN_RE = /^(qemu-system-[a-z0-9_+-]+|qemu-kvm)$/i
const ALLOWED_WRAPPERS = new Set(['numactl', 'taskset', 'nice', 'ionice', 'chrt'])

/**
 * Resolve whether `argv` launches a QEMU binary directly (`argv[0]`) or via an
 * allowlisted CPU-pinning/scheduling wrapper (`numactl`, `taskset`, etc.).
 * Never matches arbitrary scripts that merely pass a QEMU-like string as an arg.
 */
function hasVerifiedQemuExecutable (argv: string[]): boolean {
  if (argv.length === 0) return false
  const firstBin = path.basename(argv[0])
  if (QEMU_BIN_RE.test(firstBin)) return true
  if (!ALLOWED_WRAPPERS.has(firstBin)) return false

  // Walk past wrapper options (`--foo=bar`, `-c 0`, `--cpunodebind 0`, etc.) to find
  // the wrapped executable token.
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      return i + 1 < argv.length && QEMU_BIN_RE.test(path.basename(argv[i + 1]))
    }
    if (token.startsWith('-')) {
      // Short/long flag without `=` may take a separate argument (e.g. `-c 0`).
      if (!token.includes('=') && i + 1 < argv.length && !argv[i + 1].startsWith('-') && !QEMU_BIN_RE.test(path.basename(argv[i + 1]))) {
        i++
      }
      continue
    }
    return QEMU_BIN_RE.test(path.basename(token))
  }
  return false
}

/**
 * Parse `/proc/<pid>/cmdline` (NUL-separated argv) and verify that:
 *  1. The executable is genuinely a QEMU binary (`argv[0]` or wrapped by an
 *     allowlisted CPU-pinning wrapper like `numactl`/`taskset`).
 *  2. The command line explicitly specifies `-pidfile <pidFilePath>` (or
 *     `-pidfile=<pidFilePath>`), preventing a recycled PID or unrelated process
 *     from ever being mistaken for our VM.
 */
export function isVerifiedQemuPid (cmdlineRaw: string | null, pidFilePath: string): boolean {
  if (!cmdlineRaw || cmdlineRaw.length === 0) return false
  const argv = cmdlineRaw.split('\0').filter(Boolean)
  if (!hasVerifiedQemuExecutable(argv)) return false

  const pidFileBase = path.basename(pidFilePath)
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-pidfile' && i + 1 < argv.length) {
      const argPath = argv[i + 1]
      return argPath === pidFilePath || path.basename(argPath) === pidFileBase
    }
    if (arg.startsWith('-pidfile=')) {
      const argPath = arg.slice('-pidfile='.length)
      return argPath === pidFilePath || path.basename(argPath) === pidFileBase
    }
  }

  return false
}

function defaultReadProcCmdline (pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return null
  }
}

/**
 * Compute Agent Self-Fencing Controller (Spec 01 §4.1C).
 *
 * Enforces `T_self_fence (30s) < T_failover (40s)`:
 * If this compute node cannot complete a heartbeat to the Control Plane for
 * `timeoutMs` consecutive milliseconds, it IMMEDIATELY sends `SIGKILL` to every
 * verified local QEMU process listed in `PID_DIR` so NFSv4.2 QCOW2 file locks
 * are released strictly before the Control Plane leader cold-restarts those VMs
 * on another host.
 */
export class SelfFencingController {
  readonly timeoutMs: number
  readonly failoverGraceMs: number
  readonly enabled: boolean

  private readonly pidDir: string
  private readonly onFenced?: (result: SelfFenceResult) => void
  private readonly readdirSync: (dir: string) => string[]
  private readonly readFileSync: (filePath: string, encoding: 'utf8') => string
  private readonly readProcCmdline: (pid: number) => string | null
  private readonly killProcess: (pid: number, signal: NodeJS.Signals) => void
  private readonly unlinkSync: (filePath: string) => void
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void

  private lastSuccessAtMs: number | null = null
  private firstFailureAtMs: number | null = null
  private failing = false
  private fenced = false
  private deadlineTimer: NodeJS.Timeout | null = null

  constructor (options: SelfFencingOptions) {
    this.pidDir = options.pidDir
    this.timeoutMs = options.timeoutMs ?? SELF_FENCE_TIMEOUT_MS
    this.failoverGraceMs = options.failoverGraceMs ?? FAILOVER_GRACE_MS
    this.enabled = options.enabled ?? true
    this.onFenced = options.onFenced

    // Always enforce T_self_fence < T_failover even when overridden via env.
    assertFencingTimingInvariant(this.timeoutMs, this.failoverGraceMs)

    const deps = options.deps ?? {}
    this.readdirSync = deps.readdirSync ?? ((dir) => fs.readdirSync(dir))
    this.readFileSync = deps.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc))
    this.readProcCmdline = deps.readProcCmdline ?? defaultReadProcCmdline
    this.killProcess = deps.killProcess ?? ((pid, sig) => process.kill(pid, sig))
    this.unlinkSync = deps.unlinkSync ?? ((p) => fs.unlinkSync(p))
    // Use monotonic performance.now() by default so NTP/wall-clock jumps can
    // never delay or prematurely trigger self-fencing.
    this.now = deps.now ?? (() => performance.now())
    this.log = deps.log ?? ((level, msg) => {
      console[level === 'info' ? 'log' : level](`[self-fence] ${msg}`)
    })
  }

  get isFenced (): boolean {
    return this.fenced
  }

  get consecutiveFailureMs (): number {
    if (!this.failing) return 0
    const anchor = this.lastSuccessAtMs ?? this.firstFailureAtMs
    if (anchor === null) return 0
    return Math.max(0, this.now() - anchor)
  }

  /**
   * Call on every successful heartbeat ACK. Anchors the monotonic self-fence
   * deadline strictly to `lastSuccessAtMs + timeoutMs` (30s) so that even if
   * the network drops immediately after an ACK and the next HTTP attempt hangs
   * for 8s, self-fencing still fires at t=30s (< 40s leader failover grace).
   */
  recordHeartbeatSuccess (): void {
    const nowMs = this.now()
    if (this.failing) {
      const anchor = this.lastSuccessAtMs ?? this.firstFailureAtMs ?? nowMs
      const recoveredAfter = Math.round(nowMs - anchor)
      this.log('info', `control plane reachable again after ${recoveredAfter}ms — self-fence timer reset`)
    }
    this.lastSuccessAtMs = nowMs
    this.firstFailureAtMs = null
    this.failing = false
    if (this.enabled && !this.fenced) {
      this.armDeadlineTimer(this.timeoutMs)
    }
  }

  /**
   * Call when a heartbeat attempt fails (network error, timeout, or non-2xx).
   * Measures elapsed time from `lastSuccessAtMs` (or `firstFailureAtMs` before
   * the first ACK after boot) using the monotonic clock.
   * Returns the SelfFenceResult if fencing was triggered synchronously.
   */
  recordHeartbeatFailure (reason?: string): SelfFenceResult | null {
    if (!this.enabled || this.fenced) return null

    const nowMs = this.now()
    this.failing = true

    if (this.lastSuccessAtMs === null) {
      if (this.firstFailureAtMs === null) {
        this.firstFailureAtMs = nowMs
        this.armDeadlineTimer(this.timeoutMs)
        this.log('warn', `initial heartbeat failure (${reason ?? 'unreachable'}); will self-fence in ${this.timeoutMs}ms`)
        return null
      }
      const elapsed = nowMs - this.firstFailureAtMs
      if (elapsed >= this.timeoutMs) {
        return this.executeSelfFence(elapsed)
      }
      this.log('warn', `heartbeat still failing (${Math.round(elapsed)}ms / ${this.timeoutMs}ms): ${reason ?? 'unreachable'}`)
      return null
    }

    const elapsedSinceSuccess = nowMs - this.lastSuccessAtMs
    if (elapsedSinceSuccess >= this.timeoutMs) {
      return this.executeSelfFence(elapsedSinceSuccess)
    }

    const remaining = Math.max(0, this.timeoutMs - elapsedSinceSuccess)
    if (!this.deadlineTimer) {
      this.armDeadlineTimer(remaining)
    }
    this.log('warn', `heartbeat failure (${Math.round(elapsedSinceSuccess)}ms since last ACK / ${this.timeoutMs}ms): ${reason ?? 'unreachable'}`)
    return null
  }

  /**
   * Immediately execute self-fencing: verify and SIGKILL every local QEMU
   * process in `pidDir`, then invoke `onFenced`. Idempotent.
   */
  executeSelfFence (elapsedFailureMs?: number): SelfFenceResult {
    this.clearDeadlineTimer()
    const elapsed = elapsedFailureMs ?? this.consecutiveFailureMs
    this.fenced = true

    this.log(
      'error',
      `SELF-FENCING TRIGGERED: unable to reach control plane for ${elapsed}ms (>= ${this.timeoutMs}ms). ` +
      `Sending SIGKILL to all verified local QEMU processes in ${this.pidDir}.`
    )

    const records = this.killAllLocalQemuProcesses()
    const killedCount = records.filter(r => r.status === 'killed').length

    const result: SelfFenceResult = {
      triggeredAt: new Date(),
      elapsedFailureMs: elapsed,
      records,
      killedCount
    }

    this.log('error', `self-fencing complete: killed=${killedCount}, totalPidFiles=${records.length}`)
    this.onFenced?.(result)
    return result
  }

  /**
   * Scan `pidDir` for `*.pid` files, verify each PID via `/proc/<pid>/cmdline`,
   * and SIGKILL verified QEMU processes. Never kills PID <= 1, self, or any
   * non-QEMU / recycled PID.
   */
  killAllLocalQemuProcesses (): SelfFenceKillRecord[] {
    let entries: string[]
    try {
      entries = this.readdirSync(this.pidDir)
    } catch (err: any) {
      if (err?.code === 'ENOENT') return []
      this.log('error', `failed to scan PID_DIR ${this.pidDir}: ${String(err)}`)
      return []
    }

    const pidFiles = entries.filter(name => name.endsWith('.pid'))
    const records: SelfFenceKillRecord[] = []

    for (const file of pidFiles) {
      const fullPath = path.join(this.pidDir, file)
      let rawPid: string
      try {
        rawPid = this.readFileSync(fullPath, 'utf8').trim()
      } catch (err) {
        records.push({ pid: -1, pidFile: fullPath, status: 'error', reason: `read failed: ${String(err)}` })
        continue
      }

      if (!/^\d+$/.test(rawPid)) {
        records.push({ pid: -1, pidFile: fullPath, status: 'skipped_invalid_pid', reason: `non-numeric pid: ${rawPid}` })
        continue
      }

      const pid = Number.parseInt(rawPid, 10)
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
        records.push({ pid, pidFile: fullPath, status: 'skipped_invalid_pid', reason: `unsafe pid ${pid}` })
        continue
      }

      const cmdline = this.readProcCmdline(pid)
      if (!isVerifiedQemuPid(cmdline, fullPath)) {
        this.log('warn', `skipping PID ${pid} from ${file}: /proc/${pid}/cmdline does not match a QEMU process for this pidfile`)
        records.push({
          pid,
          pidFile: fullPath,
          status: 'skipped_not_qemu',
          reason: cmdline === null ? 'process not running or /proc unreadable' : 'cmdline mismatch (possible PID reuse)'
        })
        continue
      }

      try {
        this.killProcess(pid, 'SIGKILL')
        this.log('error', `sent SIGKILL to QEMU PID ${pid} (${file})`)
        records.push({ pid, pidFile: fullPath, status: 'killed' })
        try {
          this.unlinkSync(fullPath)
        } catch {
          // Best-effort cleanup of pidfile.
        }
      } catch (err: any) {
        if (err?.code === 'ESRCH') {
          records.push({ pid, pidFile: fullPath, status: 'already_dead' })
        } else {
          this.log('error', `failed to SIGKILL PID ${pid} (${file}): ${String(err)}`)
          records.push({ pid, pidFile: fullPath, status: 'error', reason: String(err) })
        }
      }
    }

    return records
  }

  /** Clean up internal timers on graceful shutdown. */
  stop (): void {
    this.clearDeadlineTimer()
  }

  private armDeadlineTimer (delayMs: number = this.timeoutMs): void {
    this.clearDeadlineTimer()
    this.deadlineTimer = setTimeout(() => {
      if (this.fenced) return
      const anchor = this.lastSuccessAtMs ?? this.firstFailureAtMs
      if (anchor === null) return
      const elapsed = this.now() - anchor
      if (elapsed >= this.timeoutMs) {
        this.executeSelfFence(elapsed)
      } else {
        // Reschedule for any tiny remaining sub-ms delta.
        this.armDeadlineTimer(Math.max(1, this.timeoutMs - elapsed))
      }
    }, Math.max(1, delayMs))
    if (typeof this.deadlineTimer.unref === 'function') {
      this.deadlineTimer.unref()
    }
  }

  private clearDeadlineTimer (): void {
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer)
      this.deadlineTimer = null
    }
  }
}
