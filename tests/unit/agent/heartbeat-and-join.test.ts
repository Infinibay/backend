import fs from 'fs'
import os from 'os'
import path from 'path'

describe('agent/join.ts', () => {
  const origEnv = { ...process.env }
  let tmpDir: string
  let caDir: string
  let exitSpy: jest.SpyInstance
  let origFetch: typeof global.fetch
  let exitCodes: Array<number | undefined>

  beforeEach(() => {
    jest.resetModules()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-join-test-'))
    caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-ca-test-'))
    process.env = { ...origEnv }
    origFetch = global.fetch
    exitCodes = []
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((code?: any) => {
      exitCodes.push(code)
      return undefined as never
    })
  })

  afterEach(() => {
    process.env = { ...origEnv }
    global.fetch = origFetch
    exitSpy.mockRestore()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    fs.rmSync(caDir, { recursive: true, force: true })
  })

  async function runJoin (): Promise<unknown[]> {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', onUnhandled)
    try {
      jest.isolateModules(() => {
        require('../../../agent/join')
      })
      await new Promise((resolve) => setTimeout(resolve, 150))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    return unhandled
  }

  it('exits 1 when INFINIBAY_CLUSTER_TOKEN is missing', async () => {
    delete process.env.INFINIBAY_CLUSTER_TOKEN
    process.env.INFINIBAY_CERT_DIR = tmpDir

    await runJoin()
    expect(exitCodes).toContain(1)
  })

  it('exits 0 immediately when node-cert.pem already exists', async () => {
    process.env.INFINIBAY_CLUSTER_TOKEN = 'bootstrap-tok'
    process.env.INFINIBAY_CERT_DIR = tmpDir
    fs.writeFileSync(path.join(tmpDir, 'node-cert.pem'), 'CERT')

    await runJoin()
    expect(exitCodes).toContain(0)
  })

  it('rejects enrollment on pinned CA fingerprint mismatch (MITM defense)', async () => {
    const { ClusterCA } = require('../../../app/services/node/ClusterCA')
    const ca = new ClusterCA(caDir)
    const caCertPem = ca.getCaCertPem()

    process.env.INFINIBAY_CLUSTER_TOKEN = 'bootstrap-tok'
    process.env.INFINIBAY_CERT_DIR = tmpDir
    process.env.INFINIBAY_NODE_NAME = 'worker-mitm'
    process.env.MASTER_URL = 'http://10.0.0.10:4000'
    process.env.INFINIBAY_EXPECTED_CA_FP = '0'.repeat(64)

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ joinNonce: 'abc123', caCertPem })
    }) as any

    await runJoin()
    expect(exitCodes).toContain(1)
    expect(fs.existsSync(path.join(tmpDir, 'cluster-ca.pem'))).toBe(false)
    expect(fs.existsSync(path.join(tmpDir, 'node-cert.pem'))).toBe(false)
  })

  it('enrolls fresh node, verifies pinned CA, polls issued cert, and writes PEMs to disk', async () => {
    const { ClusterCA } = require('../../../app/services/node/ClusterCA')
    const { certFingerprint } = require('../../../app/services/node/clusterCrypto')
    const ca = new ClusterCA(caDir)
    const caCertPem = ca.getCaCertPem()

    process.env.INFINIBAY_CLUSTER_TOKEN = 'bootstrap-tok'
    process.env.INFINIBAY_CERT_DIR = tmpDir
    process.env.INFINIBAY_NODE_NAME = 'worker-ok'
    process.env.MASTER_URL = 'http://localhost:4000'
    process.env.INFINIBAY_EXPECTED_CA_FP = certFingerprint(caCertPem)
    process.env.JOIN_POLL_INTERVAL_MS = '20'

    let capturedCsr = ''
    global.fetch = jest.fn(async (url: string, init?: any) => {
      const body = JSON.parse(init.body)
      if (url.endsWith('/cluster/enroll')) {
        capturedCsr = body.csrPem
        return {
          ok: true,
          status: 200,
          json: async () => ({ joinNonce: 'nonce-1', caCertPem })
        }
      }
      if (url.endsWith('/cluster/enroll/poll')) {
        const signed = ca.signNodeCsr(capturedCsr, 'worker-ok')
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'issued', certPem: signed.certPem, caCertPem })
        }
      }
      throw new Error(`unexpected fetch ${url}`)
    }) as any

    await runJoin()

    expect(fs.existsSync(path.join(tmpDir, 'node-key.pem'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'node-cert.pem'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'cluster-ca.pem'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'join-state.json'))).toBe(true)
    expect(exitCodes).toContain(0)
  })

  it('resumes in-progress join from join-state.json and exits 0 if already approved', async () => {
    const { ClusterCA } = require('../../../app/services/node/ClusterCA')
    const { generateNodeKeyAndCsr } = require('../../../app/services/node/clusterCrypto')
    const ca = new ClusterCA(caDir)
    const caCertPem = ca.getCaCertPem()
    const { privateKeyPem, csrPem } = generateNodeKeyAndCsr('worker-resume')
    const signed = ca.signNodeCsr(csrPem, 'worker-resume')

    fs.writeFileSync(path.join(tmpDir, 'node-key.pem'), privateKeyPem)
    fs.writeFileSync(path.join(tmpDir, 'join-state.json'), JSON.stringify({ csrPem, joinNonce: 'n1', caCertPem }))

    process.env.INFINIBAY_CLUSTER_TOKEN = 'bootstrap-tok'
    process.env.INFINIBAY_CERT_DIR = tmpDir
    process.env.INFINIBAY_NODE_NAME = 'worker-resume'
    process.env.MASTER_URL = 'http://localhost:4000'

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'issued', certPem: signed.certPem })
    }) as any

    await runJoin()

    expect(global.fetch).toHaveBeenCalledWith(
      'http://localhost:4000/cluster/enroll/poll',
      expect.objectContaining({ method: 'POST' })
    )
    expect(fs.existsSync(path.join(tmpDir, 'node-cert.pem'))).toBe(true)
    expect(exitCodes).toContain(0)
  })
})

describe('agent/heartbeat-agent.ts', () => {
  const origEnv = { ...process.env }
  let tmpDir: string
  let exitSpy: jest.SpyInstance
  let origFetch: typeof global.fetch
  let sigHandlers: Map<string, (...args: any[]) => void>
  let processOnSpy: jest.SpyInstance

  beforeEach(() => {
    jest.resetModules()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-hb-test-'))
    process.env = { ...origEnv }
    origFetch = global.fetch
    sigHandlers = new Map()
    processOnSpy = jest.spyOn(process, 'on').mockImplementation(((ev: string, fn: any) => {
      sigHandlers.set(ev, fn)
      return process
    }) as any)
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((code?: any) => {
      throw new Error(`PROCESS_EXIT:${code}`)
    })
  })

  afterEach(() => {
    process.env = { ...origEnv }
    global.fetch = origFetch
    exitSpy.mockRestore()
    processOnSpy.mockRestore()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('fails closed (exit 1) when INFINIBAY_CLUSTER_MTLS=1 but no client cert exists', () => {
    process.env.INFINIBAY_CLUSTER_MTLS = '1'
    process.env.INFINIBAY_CERT_DIR = tmpDir
    process.env.INFINIBAY_CLUSTER_TOKEN = 'tok'

    expect(() => {
      jest.isolateModules(() => {
        require('../../../agent/heartbeat-agent')
      })
    }).toThrow('PROCESS_EXIT:1')
  })

  it('fails closed (exit 1) when neither client cert nor cluster token is set', () => {
    delete process.env.INFINIBAY_CLUSTER_MTLS
    delete process.env.INFINIBAY_CLUSTER_TOKEN
    process.env.INFINIBAY_CERT_DIR = tmpDir

    expect(() => {
      jest.isolateModules(() => {
        require('../../../agent/heartbeat-agent')
      })
    }).toThrow('PROCESS_EXIT:1')
  })

  it('starts in pre-mTLS mode, serves /agent/health, sends heartbeat, and shuts down cleanly on SIGTERM', async () => {
    process.env.INFINIBAY_CLUSTER_TOKEN = 'bootstrap-tok'
    process.env.INFINIBAY_CERT_DIR = tmpDir
    process.env.INFINIBAY_NODE_NAME = 'compute-test'
    process.env.INFINIBAY_AGENT_PORT = '0'
    process.env.INFINIBAY_NODE_TELEMETRY = '0'
    process.env.INFINIBAY_SELF_FENCE_ENABLED = '0'
    process.env.HEARTBEAT_INTERVAL_MS = '60000'
    process.env.MASTER_URL = 'http://localhost:4000'

    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ nodeId: 'node-1', created: true })
    }) as any

    const listenClose = jest.fn()
    jest.isolateModules(() => {
      jest.doMock('express', () => {
        const realExpress = jest.requireActual('express')
        const fn = () => {
          const app = realExpress()
          app.listen = jest.fn((_port: number, cb?: () => void) => {
            cb?.()
            return { on: jest.fn(), close: listenClose }
          })
          return app
        }
        Object.assign(fn, realExpress)
        return fn
      })
      require('../../../agent/heartbeat-agent')
    })

    await new Promise((r) => setTimeout(r, 80))

    expect(global.fetch).toHaveBeenCalledWith(
      'http://localhost:4000/cluster/heartbeat',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ authorization: 'Bearer bootstrap-tok' })
      })
    )

    const sigterm = sigHandlers.get('SIGTERM')
    expect(sigterm).toBeDefined()
    expect(() => sigterm!()).toThrow('PROCESS_EXIT:0')
  })
})
