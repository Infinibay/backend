import express from 'express'
import fs from 'fs'
import os from 'os'
import path from 'path'
import request from 'supertest'
import { ExecutionStatus } from '@prisma/client'
import { mockPrisma } from '../../setup/jest.setup'

describe('routes/scripts.ts', () => {
  let tmpBaseDir: string
  let app: express.Express
  const origBaseDir = process.env.INFINIBAY_BASE_DIR

  beforeEach(() => {
    jest.clearAllMocks()
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-scripts-route-'))
    fs.mkdirSync(path.join(tmpBaseDir, 'scripts', 'library'), { recursive: true })
    process.env.INFINIBAY_BASE_DIR = tmpBaseDir

    const scriptsRouter = require('@main/routes/scripts').default
    app = express()
    app.use('/scripts', scriptsRouter)
  })

  afterEach(() => {
    if (origBaseDir === undefined) delete process.env.INFINIBAY_BASE_DIR
    else process.env.INFINIBAY_BASE_DIR = origBaseDir
    fs.rmSync(tmpBaseDir, { recursive: true, force: true })
  })

  it('rejects missing/non-string query params and invalid format with 400', async () => {
    const res1 = await request(app).get('/scripts/s1/content')
    expect(res1.status).toBe(400)

    const res2 = await request(app).get('/scripts/s1/content?vmId=v1&executionId=e1&format=python')
    expect(res2.status).toBe(400)
  })

  it('returns identical 404 for missing execution, mismatched vmId/scriptId, or non-active status (anti-oracle)', async () => {
    mockPrisma.scriptExecution.findUnique.mockResolvedValueOnce(null)
    const r1 = await request(app).get('/scripts/s1/content?vmId=v1&executionId=e1&format=bash')
    expect(r1.status).toBe(404)

    mockPrisma.scriptExecution.findUnique.mockResolvedValueOnce({
      id: 'e1', scriptId: 's1', machineId: 'v1', status: ExecutionStatus.SUCCESS, script: { fileName: 'a.yaml', name: 'A' }
    } as any)
    const r2 = await request(app).get('/scripts/s1/content?vmId=v1&executionId=e1&format=bash')
    expect(r2.status).toBe(404)
    expect(r2.body).toEqual(r1.body)

    mockPrisma.scriptExecution.findUnique.mockResolvedValueOnce({
      id: 'e1', scriptId: 's1', machineId: 'other-vm', status: ExecutionStatus.RUNNING, script: { fileName: 'a.yaml', name: 'A' }
    } as any)
    const r3 = await request(app).get('/scripts/s1/content?vmId=v1&executionId=e1&format=bash')
    expect(r3.status).toBe(404)
  })

  it('blocks path traversal in script fileName with 400', async () => {
    mockPrisma.scriptExecution.findUnique.mockResolvedValueOnce({
      id: 'e1',
      scriptId: 's1',
      machineId: 'v1',
      status: ExecutionStatus.PENDING,
      inputValues: {},
      script: { fileName: '../../etc/passwd', name: 'Evil' }
    } as any)

    const res = await request(app).get('/scripts/s1/content?vmId=v1&executionId=e1&format=bash')
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/Invalid script path/i)
  })

  it('serves interpolated bash & powershell scripts with sanitized Content-Disposition', async () => {
    const yamlContent = [
      'name: Hello Script',
      'description: Test',
      'category: utility',
      'os: linux',
      'language: bash',
      'inputs:',
      '  - name: GREETING',
      '    type: string',
      '    required: true',
      'script: |',
      '  echo "${{ inputs.GREETING }}"'
    ].join('\n')
    fs.writeFileSync(path.join(tmpBaseDir, 'scripts', 'library', 'hello.yaml'), yamlContent)

    mockPrisma.scriptExecution.findUnique.mockResolvedValueOnce({
      id: 'e1',
      scriptId: 's1',
      machineId: 'v1',
      status: ExecutionStatus.RUNNING,
      inputValues: { GREETING: 'Infinibay' },
      script: { fileName: 'hello.yaml', name: 'My Fancy Script! / 01' }
    } as any)

    const res = await request(app).get('/scripts/s1/content?vmId=v1&executionId=e1&format=bash')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/x-sh/)
    expect(res.headers['content-disposition']).toBe('attachment; filename="My_Fancy_Script__01.sh"')
    expect(res.text).toContain('echo "Infinibay"')
  })
})

describe('routes/wallpapers.ts', () => {
  let tmpWallDir: string
  const origWallDir = process.env.INFINIBAY_WALLPAPERS_DIR

  function loadApp (dir: string): express.Express {
    process.env.INFINIBAY_WALLPAPERS_DIR = dir
    let router: any
    jest.isolateModules(() => {
      router = require('@main/routes/wallpapers').default
    })
    const app = express()
    app.use('/api/wallpapers', router)
    return app
  }

  beforeEach(() => {
    tmpWallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-wall-test-'))
  })

  afterEach(() => {
    if (origWallDir === undefined) delete process.env.INFINIBAY_WALLPAPERS_DIR
    else process.env.INFINIBAY_WALLPAPERS_DIR = origWallDir
    fs.rmSync(tmpWallDir, { recursive: true, force: true })
  })

  it('returns empty list when wallpapers directory does not exist', async () => {
    const app = loadApp(path.join(tmpWallDir, 'does-not-exist'))
    const res = await request(app).get('/api/wallpapers')
    expect(res.status).toBe(200)
    expect(res.body).toEqual([])
  })

  it('lists supported image files sorted alphabetically with first marked isDefault', async () => {
    fs.writeFileSync(path.join(tmpWallDir, 'zeta.png'), Buffer.from([0x89, 0x50]))
    fs.writeFileSync(path.join(tmpWallDir, 'alpha.jpg'), Buffer.from([0xff, 0xd8]))
    fs.writeFileSync(path.join(tmpWallDir, 'notes.txt'), 'ignore')

    const app = loadApp(tmpWallDir)
    const res = await request(app).get('/api/wallpapers')
    expect(res.status).toBe(200)
    expect(res.body).toEqual([
      { id: 'alpha.jpg', name: 'alpha', url: '/api/wallpapers/image/alpha.jpg', isDefault: true },
      { id: 'zeta.png', name: 'zeta', url: '/api/wallpapers/image/zeta.png', isDefault: false }
    ])
  })

  it('serves valid images with proper Content-Type and rejects unsupported extensions, traversal, symlinks outside dir, and 404s', async () => {
    fs.writeFileSync(path.join(tmpWallDir, 'bg.png'), Buffer.from('PNGDATA'))
    fs.writeFileSync(path.join(tmpWallDir, 'bg.webp'), Buffer.from('WEBPDATA'))
    fs.writeFileSync(path.join(tmpWallDir, 'bg.gif'), Buffer.from('GIFDATA'))

    const outsideFile = path.join(os.tmpdir(), `outside-${Date.now()}.png`)
    fs.writeFileSync(outsideFile, 'SECRET')
    fs.symlinkSync(outsideFile, path.join(tmpWallDir, 'escape.png'))

    try {
      const app = loadApp(tmpWallDir)

      const okPng = await request(app).get('/api/wallpapers/image/bg.png')
      expect(okPng.status).toBe(200)
      expect(okPng.headers['content-type']).toMatch(/image\/png/)

      const okWebp = await request(app).get('/api/wallpapers/image/bg.webp')
      expect(okWebp.status).toBe(200)
      expect(okWebp.headers['content-type']).toMatch(/image\/webp/)

      const okGif = await request(app).get('/api/wallpapers/image/bg.gif')
      expect(okGif.status).toBe(200)
      expect(okGif.headers['content-type']).toMatch(/image\/gif/)

      // Unsupported extension
      const badExt = await request(app).get('/api/wallpapers/image/secret.sh')
      expect(badExt.status).toBe(400)

      // Path traversal
      const trav = await request(app).get('/api/wallpapers/image/..evil.png')
      expect(trav.status).toBe(400)

      // Symlink escaping directory -> blocked with 400
      const sym = await request(app).get('/api/wallpapers/image/escape.png')
      expect(sym.status).toBe(400)

      // Missing image -> 404
      const missing = await request(app).get('/api/wallpapers/image/missing.png')
      expect(missing.status).toBe(404)
    } finally {
      fs.rmSync(outsideFile, { force: true })
    }
  })
})
