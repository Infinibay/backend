jest.mock('../../../app/logger', () => ({
  __esModule: true,
  default: {
    warn: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  }
}))

import logger from '../../../app/logger'
import {
  getEnvWithFallback,
  resetLegacyEnvWarnings,
  getAgentHmacSecret,
  getCoreDiskDir,
  getCoreSocketDir,
  getCorePidDir,
  isCoreSandboxDisabled
} from '../../../app/config/env'

describe('config/env fallback helper', () => {
  const trackedKeys = [
    'INFINIBAY_AGENT_HMAC_SECRET',
    'INFINISERVICE_HMAC_MASTER_SECRET',
    'INFINIBAY_CORE_DISK_DIR',
    'INFINIZATION_DISK_DIR',
    'INFINIBAY_CORE_SOCKET_DIR',
    'INFINIZATION_SOCKET_DIR',
    'INFINIBAY_CORE_PID_DIR',
    'INFINIZATION_PID_DIR',
    'INFINIBAY_CORE_DISABLE_SANDBOX',
    'INFINIZATION_DISABLE_SANDBOX'
  ] as const

  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of trackedKeys) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
    resetLegacyEnvWarnings()
    jest.clearAllMocks()
  })

  afterEach(() => {
    for (const key of trackedKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('reads canonical env var first without emitting a deprecation warning', () => {
    process.env.INFINIBAY_AGENT_HMAC_SECRET = 'canonical-secret'
    process.env.INFINISERVICE_HMAC_MASTER_SECRET = 'legacy-secret'

    expect(getAgentHmacSecret()).toBe('canonical-secret')
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('falls back to legacy env var and logs a one-time deprecation warning', () => {
    process.env.INFINISERVICE_HMAC_MASTER_SECRET = 'legacy-secret'

    expect(getAgentHmacSecret()).toBe('legacy-secret')
    expect(getAgentHmacSecret()).toBe('legacy-secret')
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('INFINISERVICE_HMAC_MASTER_SECRET')
    )
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('INFINIBAY_AGENT_HMAC_SECRET')
    )
  })

  it('returns default values when neither canonical nor legacy vars are set', () => {
    expect(getAgentHmacSecret()).toBeUndefined()
    expect(getCoreDiskDir()).toBe('/var/lib/infinibay/disks')
    expect(getCoreSocketDir()).toBe('/var/lib/infinibay/sockets')
    expect(getCorePidDir()).toBe('/var/lib/infinibay/pids')
    expect(isCoreSandboxDisabled()).toBe(false)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('supports all core dir and sandbox canonical/legacy pairs', () => {
    process.env.INFINIZATION_DISK_DIR = '/legacy/disks'
    process.env.INFINIZATION_SOCKET_DIR = '/legacy/sockets'
    process.env.INFINIZATION_PID_DIR = '/legacy/pids'
    process.env.INFINIZATION_DISABLE_SANDBOX = '1'

    expect(getCoreDiskDir()).toBe('/legacy/disks')
    expect(getCoreSocketDir()).toBe('/legacy/sockets')
    expect(getCorePidDir()).toBe('/legacy/pids')
    expect(isCoreSandboxDisabled()).toBe(true)

    process.env.INFINIBAY_CORE_DISK_DIR = '/new/disks'
    process.env.INFINIBAY_CORE_SOCKET_DIR = '/new/sockets'
    process.env.INFINIBAY_CORE_PID_DIR = '/new/pids'
    process.env.INFINIBAY_CORE_DISABLE_SANDBOX = 'true'

    expect(getCoreDiskDir()).toBe('/new/disks')
    expect(getCoreSocketDir()).toBe('/new/sockets')
    expect(getCorePidDir()).toBe('/new/pids')
    expect(isCoreSandboxDisabled()).toBe(true)
  })

  it('treats empty string canonical value as unset and falls back to legacy', () => {
    process.env.INFINIBAY_CORE_DISK_DIR = ''
    process.env.INFINIZATION_DISK_DIR = '/legacy/disks'

    expect(getEnvWithFallback('INFINIBAY_CORE_DISK_DIR', 'INFINIZATION_DISK_DIR', '/default')).toBe('/legacy/disks')
  })
})
