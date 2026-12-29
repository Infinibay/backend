import {
  assertInfiniGpuHostHealthy,
  checkInfiniGpuHostHealth,
  InfiniGpuHostUnavailableError,
  InfiniGpuSessionManager,
  notifyHostDaemonAttach
} from '@services/console/InfiniGpuSessionManager'

describe('InfiniGpuSessionManager', () => {
  let manager: InfiniGpuSessionManager

  beforeEach(() => {
    manager = new InfiniGpuSessionManager('test-secret-key')
  })

  afterEach(() => {
    manager.dispose()
    jest.restoreAllMocks()
  })

  it('defaults session TTL to 60 seconds', () => {
    const fixedNow = 1_700_000_000_000
    jest.spyOn(Date, 'now').mockReturnValue(fixedNow)

    const session = manager.createSession({
      machineId: 'vm-1',
      userId: 'user-1',
      renderNode: '/dev/dri/renderD128'
    })

    expect(session.createdAt.getTime()).toBe(fixedNow)
    expect(session.expiresAt.getTime()).toBe(fixedNow + 60_000)
  })

  it('includes a unique 32-hex jti in the record, signed payload, and verified session', () => {
    const s1 = manager.createSession({ machineId: 'vm-1', userId: 'u-1', renderNode: '/dev/dri/renderD128' })
    const s2 = manager.createSession({ machineId: 'vm-1', userId: 'u-1', renderNode: '/dev/dri/renderD128' })

    expect(s1.jti).toMatch(/^[0-9a-f]{32}$/)
    expect(s2.jti).toMatch(/^[0-9a-f]{32}$/)
    expect(s1.jti).not.toBe(s2.jti)

    const [payloadB64] = s1.ticket.split('.')
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
    expect(payload).toEqual({
      sid: s1.sessionId,
      jti: s1.jti,
      mid: 'vm-1',
      uid: 'u-1',
      rn: '/dev/dri/renderD128',
      exp: s1.expiresAt.getTime()
    })

    const verified = manager.verifyTicket(s1.ticket)
    expect(verified).toEqual({
      sessionId: s1.sessionId,
      jti: s1.jti,
      machineId: 'vm-1',
      userId: 'u-1',
      renderNode: '/dev/dri/renderD128',
      protocol: 'infinigpu',
      expiresAt: s1.expiresAt.toISOString(),
      fallbackSpiceAvailable: false
    })
  })

  it('rejects expired tickets after 60 seconds and tampered or revoked tickets', () => {
    let now = 1_700_000_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)

    const session = manager.createSession({ machineId: 'vm-2' })

    // Tampered signature
    const [payloadB64] = session.ticket.split('.')
    expect(manager.verifyTicket(`${payloadB64}.invalid-sig`)).toBeNull()

    // Valid right before expiry
    now += 59_999
    expect(manager.verifyTicket(session.ticket)).not.toBeNull()

    // Expired at 60s
    now += 1
    expect(manager.verifyTicket(session.ticket)).toBeNull()
    expect(manager.getActiveSessionCount()).toBe(0)

    // Revoked ticket
    const s3 = manager.createSession({ machineId: 'vm-3' })
    expect(manager.revokeSession(s3.ticket)).toBe(true)
    expect(manager.verifyTicket(s3.ticket)).toBeNull()
  })

  it('honors custom positive ttlMs', () => {
    const fixedNow = 1_700_000_000_000
    jest.spyOn(Date, 'now').mockReturnValue(fixedNow)

    const session = manager.createSession({ machineId: 'vm-4', ttlMs: 15_000 })
    expect(session.expiresAt.getTime()).toBe(fixedNow + 15_000)
  })
})

describe('notifyHostDaemonAttach (Hyperion vs QEMU)', () => {
  const origEnv = { ...process.env }
  const origFetch = global.fetch

  beforeEach(() => {
    process.env = { ...origEnv }
  })

  afterEach(() => {
    process.env = { ...origEnv }
    global.fetch = origFetch
    jest.restoreAllMocks()
  })

  it('sends hyperion:<ctl_sock> when INFINIBAY_HYPERVISOR=hyperion without dbus', async () => {
    process.env.INFINIBAY_HYPERVISOR = 'hyperion'
    process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:9444'
    process.env.INFINIGPU_SESSION_SECRET = 'sec'

    const mockFetch = jest.fn().mockResolvedValue({ ok: true })
    global.fetch = mockFetch as unknown as typeof fetch

    const ok = await notifyHostDaemonAttach(
      'vm-hyp-1',
      0,
      '/dev/dri/renderD128',
      '/run/hyperion/vm-hyp-1.ctl'
    )

    expect(ok).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('http://127.0.0.1:9444/vm/vm-hyp-1/attach')
    expect(JSON.parse(init.body)).toEqual({
      rfb_addr: 'hyperion:/run/hyperion/vm-hyp-1.ctl',
      gpu_index: 0,
      render_node: '/dev/dri/renderD128'
    })
  })

  it('preserves QEMU loopback RFB default when INFINIBAY_HYPERVISOR is unset', async () => {
    delete process.env.INFINIBAY_HYPERVISOR
    process.env.INFINIGPU_DBUS_DISPLAY = 'false'
    process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:9444'

    const mockFetch = jest.fn().mockResolvedValue({ ok: true })
    global.fetch = mockFetch as unknown as typeof fetch

    const ok = await notifyHostDaemonAttach('vm-qemu-1', 5901, '/dev/dri/renderD128')

    expect(ok).toBe(true)
    const [, init] = mockFetch.mock.calls[0]
    expect(JSON.parse(init.body)).toEqual({
      rfb_addr: '127.0.0.1:6001',
      gpu_index: 0,
      render_node: '/dev/dri/renderD128'
    })
  })
})

describe('checkInfiniGpuHostHealth / assertInfiniGpuHostHealthy', () => {
  const origEnv = { ...process.env }
  const origFetch = global.fetch

  beforeEach(() => {
    process.env = { ...origEnv }
    delete process.env.INFINIGPU_HOST_HTTP_URL
  })

  afterEach(() => {
    process.env = { ...origEnv }
    global.fetch = origFetch
    jest.restoreAllMocks()
  })

  it('defaults to http://127.0.0.1:9444/health and returns healthy on HTTP 200', async () => {
    const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 200 })
    global.fetch = mockFetch as unknown as typeof fetch

    const res = await checkInfiniGpuHostHealth()

    expect(res).toEqual({
      healthy: true,
      url: 'http://127.0.0.1:9444/health',
      statusCode: 200
    })
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:9444/health',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) })
    )
  })

  it('uses INFINIGPU_HOST_HTTP_URL (trimming trailing slashes) and reports non-2xx as unhealthy', async () => {
    process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:19444///'
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 }) as unknown as typeof fetch

    const res = await checkInfiniGpuHostHealth()

    expect(res).toEqual({
      healthy: false,
      url: 'http://127.0.0.1:19444/health',
      statusCode: 503,
      reason: 'HTTP 503'
    })
  })

  it('surfaces underlying network error codes (e.g. ECONNREFUSED) and throws actionable InfiniGpuHostUnavailableError', async () => {
    const netErr = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' }
    })
    global.fetch = jest.fn().mockRejectedValue(netErr) as unknown as typeof fetch

    const res = await checkInfiniGpuHostHealth()
    expect(res).toEqual({
      healthy: false,
      url: 'http://127.0.0.1:9444/health',
      reason: 'fetch failed (ECONNREFUSED)'
    })

    await expect(assertInfiniGpuHostHealthy()).rejects.toThrow(InfiniGpuHostUnavailableError)
    await expect(assertInfiniGpuHostHealthy()).rejects.toThrow(/infinigpu-host/i)
    await expect(assertInfiniGpuHostHealthy()).rejects.toThrow(/helios-host/i)
  })

  it('reports bounded timeout cleanly when fetch aborts', async () => {
    global.fetch = jest.fn().mockImplementation((_url: string, init?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted')
          abortErr.name = 'AbortError'
          reject(abortErr)
        })
      })
    }) as unknown as typeof fetch

    const res = await checkInfiniGpuHostHealth({ timeoutMs: 25 })
    expect(res).toEqual({
      healthy: false,
      url: 'http://127.0.0.1:9444/health',
      reason: 'timed out after 25ms'
    })
  })
})
