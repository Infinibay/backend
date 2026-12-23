import fs from 'fs'

export interface WatchdogFs {
  openSync(path: string, flags: number): number
  writeSync(fd: number, data: string): number
  closeSync(fd: number): void
}

export interface WatchdogOptions {
  /** Path to Linux watchdog device (e.g. /dev/watchdog). Empty/null disables it. */
  devicePath?: string | null
  /** Optional logger callback. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
  /** Injectable fs operations for unit testing. */
  fsOps?: WatchdogFs
}

/**
 * Linux kernel watchdog driver wrapper (`/dev/watchdog` or `softdog`).
 *
 * Opening `/dev/watchdog` arms the kernel watchdog timer. As long as the agent
 * calls `kick()` on every successful heartbeat, the timer resets. If the Node.js
 * process hangs (OOM, deadlock) or triggers self-fencing without calling
 * `closeGracefully()`, the kernel automatically reboots the host, guaranteeing
 * NFSv4.2 QCOW2 locks are released even if userspace is wedged.
 *
 * On planned shutdown (`SIGINT`/`SIGTERM`), `closeGracefully()` writes the Linux
 * magic close character `'V'` before closing so the host does NOT reboot.
 */
export class LinuxWatchdog {
  private readonly devicePath: string | null
  private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void
  private readonly fsOps: WatchdogFs
  private fd: number | null = null

  constructor (options: WatchdogOptions = {}) {
    const raw = options.devicePath?.trim()
    this.devicePath = raw && raw.length > 0 ? raw : null
    this.log = options.log ?? ((level, msg) => {
      console[level === 'info' ? 'log' : level](`[watchdog] ${msg}`)
    })
    this.fsOps = options.fsOps ?? {
      openSync: (p, flags) => fs.openSync(p, flags),
      writeSync: (fd, data) => fs.writeSync(fd, data),
      closeSync: (fd) => fs.closeSync(fd)
    }
  }

  get isActive (): boolean {
    return this.fd !== null
  }

  get configuredDevice (): string | null {
    return this.devicePath
  }

  /**
   * Open and arm the watchdog device. Returns true if armed, false if disabled
   * or unavailable (fails gracefully so nodes without `/dev/watchdog` can still
   * run with `self_fence` mode).
   */
  open (): boolean {
    if (!this.devicePath) return false
    if (this.fd !== null) return true

    try {
      this.fd = this.fsOps.openSync(this.devicePath, fs.constants.O_WRONLY)
      this.log('info', `armed Linux watchdog device ${this.devicePath}`)
      return true
    } catch (err) {
      this.fd = null
      this.log('warn', `failed to open watchdog device ${this.devicePath} (${String(err)}); falling back to userspace self-fencing`)
      return false
    }
  }

  /**
   * Kick (pet) the watchdog on a successful heartbeat.
   */
  kick (): boolean {
    if (this.fd === null) return false
    try {
      this.fsOps.writeSync(this.fd, '1')
      return true
    } catch (err) {
      this.log('error', `failed to kick watchdog ${this.devicePath}: ${String(err)}`)
      return false
    }
  }

  /**
   * Disarm the watchdog cleanly using the Linux magic close character `'V'`
   * before closing the file descriptor. ONLY call on intentional graceful
   * shutdown (SIGINT/SIGTERM) — NEVER during self-fencing.
   */
  closeGracefully (): void {
    if (this.fd === null) return
    const fd = this.fd
    this.fd = null
    try {
      this.fsOps.writeSync(fd, 'V')
    } catch (err) {
      this.log('warn', `failed to write magic close to ${this.devicePath}: ${String(err)}`)
    }
    try {
      this.fsOps.closeSync(fd)
      this.log('info', `disarmed Linux watchdog ${this.devicePath}`)
    } catch (err) {
      this.log('warn', `failed to close ${this.devicePath}: ${String(err)}`)
    }
  }
}
