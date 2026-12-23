import {
  createSafeRedfishLookup,
  decryptBmcSecret,
  encryptBmcSecret,
  isBlockedIp,
  RedfishFencingClient,
  validateRedfishEndpoint,
  validateSystemId
} from '../app/services/ha/RedfishFencingClient'

describe('Redfish BMC credential encryption', () => {
  it('encrypts and decrypts BMC secrets with HKDF v2 AES-256-GCM', () => {
    const encrypted = encryptBmcSecret('SuperSecret-iDRAC-Pass!2026')
    expect(encrypted.startsWith('v2:')).toBe(true)
    expect(encrypted).not.toContain('SuperSecret')
    expect(decryptBmcSecret(encrypted)).toBe('SuperSecret-iDRAC-Pass!2026')
  })

  it('rejects tampered ciphertext or invalid format', () => {
    const encrypted = encryptBmcSecret('my-secret')
    const parts = encrypted.split(':')
    parts[3] = Buffer.from('tampered').toString('base64')
    expect(() => decryptBmcSecret(parts.join(':'))).toThrow()
    expect(() => decryptBmcSecret('plaintext')).toThrow(/Unsupported BMC secret format/)
  })
})

describe('Redfish SSRF URL & systemId validation', () => {
  it('allows private management LAN HTTPS endpoints', () => {
    expect(validateRedfishEndpoint('https://10.0.20.11').hostname).toBe('10.0.20.11')
    expect(validateRedfishEndpoint('https://192.168.100.50:8443').port).toBe('8443')
    expect(validateRedfishEndpoint('https://idrac-node2.mgmt.internal').hostname).toBe('idrac-node2.mgmt.internal')
  })

  it('blocks SSRF targets (loopback, metadata, link-local, non-HTTPS, embedded creds)', () => {
    expect(() => validateRedfishEndpoint('http://10.0.20.11')).toThrow(/HTTPS/)
    expect(() => validateRedfishEndpoint('file:///etc/passwd')).toThrow(/HTTPS/)
    expect(() => validateRedfishEndpoint('https://admin:pass@10.0.20.11')).toThrow(/embedded credentials/)
    expect(() => validateRedfishEndpoint('https://localhost')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://127.0.0.1')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://[::1]')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://169.254.169.254')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://metadata.google.internal')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://0.0.0.0')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://[fe80::1]')).toThrow(/SSRF/)
    expect(() => validateRedfishEndpoint('https://[::ffff:7f00:1]')).toThrow(/SSRF/)
    expect(isBlockedIp('::ffff:7f00:1')).toBe(true)
    expect(isBlockedIp('::ffff:a9fe:a9fe')).toBe(true)
    expect(isBlockedIp('10.0.20.11')).toBe(false)
  })

  it('blocks DNS-rebinding SSRF in createSafeRedfishLookup', async () => {
    const blockedLookup = createSafeRedfishLookup(((
      _host: string,
      _opts: any,
      cb: (err: any, addrs: any) => void
    ) => {
      cb(null, [{ address: '169.254.169.254', family: 4 }])
    }) as any)

    await expect(new Promise((resolve, reject) => {
      blockedLookup('169.254.169.254.nip.io', { all: false }, (err, addr) => {
        if (err) reject(err); else resolve(addr)
      })
    })).rejects.toThrow(/SSRF protection/)

    const allowedLookup = createSafeRedfishLookup(((
      _host: string,
      _opts: any,
      cb: (err: any, addrs: any) => void
    ) => {
      cb(null, [{ address: '10.0.20.15', family: 4 }])
    }) as any)

    const resolved = await new Promise((resolve, reject) => {
      allowedLookup('idrac-node2.mgmt.local', { all: false }, (err, addr) => {
        if (err) reject(err); else resolve(addr)
      })
    })
    expect(resolved).toBe('10.0.20.15')
  })

  it('validates systemId against path traversal', () => {
    expect(validateSystemId('System.Embedded.1')).toBe('System.Embedded.1')
    expect(validateSystemId('1')).toBe('1')
    expect(() => validateSystemId('../Managers/1')).toThrow(/Invalid Redfish systemId/)
    expect(() => validateSystemId('1/Actions')).toThrow(/Invalid Redfish systemId/)
  })
})

describe('RedfishFencingClient', () => {
  it('issues ForceOff with Basic auth decrypted from encryptedSecret and confirms HTTP 204', async () => {
    const calls: Array<{ url: string, method: string, body?: string, auth?: string }> = []
    const client = new RedfishFencingClient({
      timeoutMs: 5000,
      transport: async ({ url, method, headers, body }) => {
        calls.push({ url: url.toString(), method, body, auth: headers.authorization })
        return { statusCode: 204, body: '' }
      }
    })

    const encryptedSecret = encryptBmcSecret('bmc-secret-123')
    const res = await client.powerOff({
      endpoint: 'https://10.0.20.15',
      username: 'root',
      encryptedSecret,
      systemId: 'System.Embedded.1'
    })

    expect(res.ok).toBe(true)
    expect(res.confirmed).toBe(true)
    expect(res.statusCode).toBe(204)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe('https://10.0.20.15/redfish/v1/Systems/System.Embedded.1/Actions/ComputerSystem.Reset')
    expect(JSON.parse(calls[0].body!)).toEqual({ ResetType: 'ForceOff' })
    expect(calls[0].auth).toBe(`Basic ${Buffer.from('root:bmc-secret-123').toString('base64')}`)
  })

  it('returns structured failure on HTTP 401 or transport timeout', async () => {
    const client401 = new RedfishFencingClient({
      transport: async () => ({ statusCode: 401, body: 'Unauthorized' })
    })
    const res401 = await client401.powerOff({
      endpoint: 'https://10.0.20.15',
      username: 'root',
      password: 'wrong'
    })
    expect(res401.ok).toBe(false)
    expect(res401.confirmed).toBe(false)
    expect(res401.statusCode).toBe(401)

    const clientTimeout = new RedfishFencingClient({
      transport: async () => { throw new Error('Redfish request timed out after 5000ms') }
    })
    const resTimeout = await clientTimeout.forceRestart({
      endpoint: 'https://10.0.20.15',
      username: 'root',
      password: 'pw'
    })
    expect(resTimeout.ok).toBe(false)
    expect(resTimeout.confirmed).toBe(false)
    expect(resTimeout.error).toContain('timed out')
  })

  it('reads PowerState via GET /redfish/v1/Systems/{id}', async () => {
    const client = new RedfishFencingClient({
      transport: async () => ({ statusCode: 200, body: JSON.stringify({ PowerState: 'Off' }) })
    })
    const res = await client.getPowerState({
      endpoint: 'https://10.0.20.15',
      username: 'root',
      password: 'pw'
    })
    expect(res.ok).toBe(true)
    expect(res.confirmed).toBe(true)
    expect(res.powerState).toBe('Off')
  })
})
