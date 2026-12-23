import express from 'express'
import request from 'supertest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import agentRouter from '../../../app/routes/agent'

describe('Infinibay Agent routes (/api/agent & /api/infiniservice alias)', () => {
  const originalBaseDir = process.env.INFINIBAY_BASE_DIR
  let tmpBaseDir: string
  let app: express.Express

  beforeEach(async () => {
    tmpBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'infinibay-agent-route-'))
    process.env.INFINIBAY_BASE_DIR = tmpBaseDir

    app = express()
    app.use('/api/agent', agentRouter)
    app.use('/api/infiniservice', agentRouter)
  })

  afterEach(async () => {
    if (originalBaseDir === undefined) delete process.env.INFINIBAY_BASE_DIR
    else process.env.INFINIBAY_BASE_DIR = originalBaseDir
    await fs.rm(tmpBaseDir, { recursive: true, force: true })
  })

  it('serves canonical infinibay-agent binary on both /api/agent and /api/infiniservice', async () => {
    const binDir = path.join(tmpBaseDir, 'agent', 'binaries', 'linux')
    await fs.mkdir(binDir, { recursive: true })
    await fs.writeFile(path.join(binDir, 'infinibay-agent'), Buffer.from('canonical-bin'))

    for (const prefix of ['/api/agent', '/api/infiniservice']) {
      const res = await request(app).get(`${prefix}/linux/binary`)
      expect(res.status).toBe(200)
      expect(res.headers['content-disposition']).toContain('infinibay-agent')
      expect(Buffer.from(res.body).toString('utf8')).toBe('canonical-bin')
    }
  })

  it('falls back to legacy infiniservice/ directory and binary when canonical is absent', async () => {
    const legacyDir = path.join(tmpBaseDir, 'infiniservice', 'binaries', 'linux')
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.writeFile(path.join(legacyDir, 'infiniservice'), Buffer.from('legacy-bin'))

    const res = await request(app).get('/api/agent/linux/binary')
    expect(res.status).toBe(200)
    expect(res.headers['content-disposition']).toContain('infiniservice')
    expect(Buffer.from(res.body).toString('utf8')).toBe('legacy-bin')
  })

  it('returns 400 for invalid platform and 404 when binary is missing', async () => {
    const bad = await request(app).get('/api/agent/macos/binary')
    expect(bad.status).toBe(400)

    const missing = await request(app).get('/api/infiniservice/windows/binary')
    expect(missing.status).toBe(404)
  })

  it('serves metadata JSON on both canonical and legacy paths', async () => {
    for (const prefix of ['/api/agent', '/api/infiniservice']) {
      const res = await request(app).get(`${prefix}/metadata`)
      expect(res.status).toBe(200)
      expect(res.body.platforms).toEqual(['windows', 'linux'])
    }
  })
})
