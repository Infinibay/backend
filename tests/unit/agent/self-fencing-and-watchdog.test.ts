import { isVerifiedQemuPid, SelfFencingController } from '../../../agent/self-fencing'
import { LinuxWatchdog } from '../../../agent/watchdog'

describe('agent/self-fencing & watchdog edge cases', () => {
  describe('isVerifiedQemuPid wrapper and flag parsing', () => {
    it('supports taskset/nice/ionice/chrt wrappers and -- separator', () => {
      expect(isVerifiedQemuPid('/usr/bin/taskset\x00-c\x000-3\x00/usr/bin/qemu-system-x86_64\x00-pidfile=/run/vm1.pid\x00', '/run/vm1.pid')).toBe(true)
      expect(isVerifiedQemuPid('nice\x00-n\x00-5\x00--\x00qemu-kvm\x00-pidfile\x00/run/vm2.pid\x00', '/run/vm2.pid')).toBe(true)
      expect(isVerifiedQemuPid('python3\x00-c\x00qemu-system-x86_64\x00-pidfile\x00/run/vm1.pid\x00', '/run/vm1.pid')).toBe(false)
      expect(isVerifiedQemuPid('', '/run/vm1.pid')).toBe(false)
      expect(isVerifiedQemuPid(null, '/run/vm1.pid')).toBe(false)
    })
  })

  describe('SelfFencingController error & disabled branches', () => {
    it('does nothing when disabled', () => {
      const onFenced = jest.fn()
      const ctrl = new SelfFencingController({
        pidDir: '/tmp/pids',
        enabled: false,
        onFenced,
        deps: { now: () => 0 }
      })
      expect(ctrl.recordHeartbeatFailure('down')).toBeNull()
      expect(ctrl.isFenced).toBe(false)
      expect(onFenced).not.toHaveBeenCalled()
      ctrl.stop()
    })

    it('handles ENOENT, unreadable pidfile, invalid pids, ESRCH, and EPERM during killAllLocalQemuProcesses', () => {
      // ENOENT dir -> empty records
      const ctrlEnoent = new SelfFencingController({
        pidDir: '/nonexistent',
        deps: {
          readdirSync: () => { const e: any = new Error('no dir'); e.code = 'ENOENT'; throw e },
          log: jest.fn()
        }
      })
      expect(ctrlEnoent.killAllLocalQemuProcesses()).toEqual([])

      // Mixed pidfiles
      const ctrl = new SelfFencingController({
        pidDir: '/tmp/pids',
        deps: {
          readdirSync: () => ['ignore.txt', 'badread.pid', 'nan.pid', 'init.pid', 'dead.pid', 'eperm.pid', 'ok.pid'],
          readFileSync: (p) => {
            if (p.endsWith('badread.pid')) throw new Error('EACCES')
            if (p.endsWith('nan.pid')) return 'abc'
            if (p.endsWith('init.pid')) return '1'
            if (p.endsWith('dead.pid')) return '2222'
            if (p.endsWith('eperm.pid')) return '3333'
            return '4444'
          },
          readProcCmdline: (pid) => {
            if (pid === 2222) return 'qemu-system-x86_64\0-pidfile\0/tmp/pids/dead.pid\0'
            if (pid === 3333) return 'qemu-system-x86_64\0-pidfile\0/tmp/pids/eperm.pid\0'
            if (pid === 4444) return 'qemu-system-x86_64\0-pidfile\0/tmp/pids/ok.pid\0'
            return null
          },
          killProcess: (pid) => {
            if (pid === 2222) { const e: any = new Error('gone'); e.code = 'ESRCH'; throw e }
            if (pid === 3333) { const e: any = new Error('denied'); e.code = 'EPERM'; throw e }
          },
          unlinkSync: jest.fn(),
          log: jest.fn()
        }
      })

      const records = ctrl.killAllLocalQemuProcesses()
      expect(records.find(r => r.pidFile.endsWith('badread.pid'))?.status).toBe('error')
      expect(records.find(r => r.pidFile.endsWith('nan.pid'))?.status).toBe('skipped_invalid_pid')
      expect(records.find(r => r.pidFile.endsWith('init.pid'))?.status).toBe('skipped_invalid_pid')
      expect(records.find(r => r.pidFile.endsWith('dead.pid'))?.status).toBe('already_dead')
      expect(records.find(r => r.pidFile.endsWith('eperm.pid'))?.status).toBe('error')
      expect(records.find(r => r.pidFile.endsWith('ok.pid'))?.status).toBe('killed')
    })

    it('tracks initial failure sequence before any heartbeat success and triggers fencing at timeout', () => {
      let t = 1000
      const onFenced = jest.fn()
      const ctrl = new SelfFencingController({
        pidDir: '/tmp/pids',
        timeoutMs: 10000,
        failoverGraceMs: 20000,
        onFenced,
        deps: {
          now: () => t,
          readdirSync: () => [],
          log: jest.fn()
        }
      })
      expect(ctrl.consecutiveFailureMs).toBe(0)
      expect(ctrl.recordHeartbeatFailure('net down')).toBeNull()
      t = 5000
      expect(ctrl.consecutiveFailureMs).toBe(4000)
      expect(ctrl.recordHeartbeatFailure('still down')).toBeNull()
      t = 12000
      const res = ctrl.recordHeartbeatFailure('timed out')
      expect(res).not.toBeNull()
      expect(ctrl.isFenced).toBe(true)
      expect(onFenced).toHaveBeenCalledTimes(1)
      ctrl.stop()
    })
  })

  describe('LinuxWatchdog edge cases', () => {
    it('handles kick error, close write/close errors, idempotent open, and empty devicePath', () => {
      const disabled = new LinuxWatchdog({ devicePath: '   ', log: jest.fn() })
      expect(disabled.configuredDevice).toBeNull()
      expect(disabled.open()).toBe(false)
      expect(disabled.kick()).toBe(false)
      expect(() => disabled.closeGracefully()).not.toThrow()

      const fsOps = {
        openSync: jest.fn(() => 7),
        writeSync: jest.fn()
          .mockImplementationOnce(() => { throw new Error('EIO') })
          .mockImplementationOnce(() => { throw new Error('EIO-close') }),
        closeSync: jest.fn(() => { throw new Error('EBADF') })
      }
      const wd = new LinuxWatchdog({ devicePath: '/dev/watchdog', fsOps, log: jest.fn() })
      expect(wd.open()).toBe(true)
      expect(wd.open()).toBe(true) // idempotent
      expect(fsOps.openSync).toHaveBeenCalledTimes(1)
      expect(wd.kick()).toBe(false) // write threw
      expect(() => wd.closeGracefully()).not.toThrow() // handles both write and close errors
      expect(wd.isActive).toBe(false)
    })
  })
})
