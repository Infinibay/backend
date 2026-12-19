import { InfiniGpuSessionManager } from '@services/console/InfiniGpuSessionManager'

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
