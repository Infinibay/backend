import crypto from 'crypto'
import express, { Request, Response } from 'express'
import fs from 'fs'
import { promises as fsp } from 'fs'
import path from 'path'
import logger from '@main/logger'
import { getAgentHmacSecret } from '@main/config/env'
import prisma from '@utils/database'

const router = express.Router()

const SHARED_STORAGE_BASE = process.env.INFINIBAY_SHARED_STORAGE_DIR || '/opt/infinibay/shared'
const CLIENT_SHARE_BASE = process.env.INFINIGPU_CLIENT_SHARE_DIR || '/run/infinigpu-dbus/shares'
const VM_SHARE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const DEFAULT_TOKEN_SECRET = 'infinibay-vm-share-dev'
const MAX_INDEX_DEPTH = 16
const MAX_INDEX_FILES = 5000

export interface VmShareFileEntry {
  path: string
  size: number
  mtimeMs: number
  mtime: string
}

function getVmShareSecret (): string {
  return (
    getAgentHmacSecret() ||
    process.env.TOKENKEY ||
    DEFAULT_TOKEN_SECRET
  )
}

function signVmSharePayload (vmId: string, expiresAtMs: string): string {
  return crypto
    .createHmac('sha256', getVmShareSecret())
    .update(`vm-share:${vmId}:${expiresAtMs}`, 'utf8')
    .digest('hex')
}

/**
 * Mints a time-limited HMAC-SHA256 token scoped to a single VM for authenticated
 * HTTP access to its Department Shared Drive and InfiniGPU Client Share.
 * Format: `<expiresAtMs>.<hmacHex>`.
 */
export function mintVmShareToken (vmId: string, ttlMs: number = VM_SHARE_TOKEN_TTL_MS): string {
  const expiresAtMs = String(Date.now() + ttlMs)
  const signature = signVmSharePayload(vmId, expiresAtMs)
  return `${expiresAtMs}.${signature}`
}

/**
 * Verifies an HMAC-SHA256 VM share token using constant-time comparison and
 * rejects expired or malformed tokens.
 */
export function verifyVmShareToken (vmId: string, token: string): boolean {
  if (!vmId || !token || typeof vmId !== 'string' || typeof token !== 'string') {
    return false
  }

  const parts = token.trim().split('.')
  if (parts.length !== 2) {
    return false
  }

  const [expiresAtStr, providedSigHex] = parts
  if (!/^\d+$/.test(expiresAtStr) || !/^[0-9a-f]+$/i.test(providedSigHex)) {
    return false
  }

  const expiresAtMs = Number(expiresAtStr)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    return false
  }

  const expectedSigHex = signVmSharePayload(vmId, expiresAtStr)
  const providedBuf = Buffer.from(providedSigHex, 'hex')
  const expectedBuf = Buffer.from(expectedSigHex, 'hex')

  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) {
    return false
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf)
}

function extractParam (val: string | string[] | undefined): string {
  return (Array.isArray(val) ? val[0] : val) || ''
}

function extractToken (req: Request): string {
  const headerToken = req.header('x-vm-share-token')
  const queryToken = typeof req.query.token === 'string' ? req.query.token : ''
  return (headerToken || queryToken || '').trim()
}

function isSafeVmId (vmId: string): boolean {
  return vmId.length > 0 && vmId.length <= 128 && /^[a-zA-Z0-9._-]+$/.test(vmId)
}

/**
 * Strictly resolves `relPath` beneath `baseDir`, blocking path traversal (`..`),
 * null bytes, and absolute escape attempts.
 */
function resolveSafePath (baseDir: string, relPath: string): string | null {
  if (!baseDir || !relPath || relPath.includes('\0')) {
    return null
  }
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalizedRel || normalizedRel === '.' || normalizedRel === '..') {
    return null
  }

  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(resolvedBase, normalizedRel)
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null
  }
  return resolvedTarget
}

async function listFilesRecursive (baseDir: string | null): Promise<VmShareFileEntry[]> {
  if (!baseDir) return []

  let realBase: string
  try {
    realBase = await fsp.realpath(baseDir)
  } catch {
    return []
  }

  const results: VmShareFileEntry[] = []

  const walk = async (currentDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_INDEX_DEPTH || results.length >= MAX_INDEX_FILES) return

    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (results.length >= MAX_INDEX_FILES) break
      const fullPath = path.join(currentDir, entry.name)
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name

      try {
        const realFull = await fsp.realpath(fullPath)
        if (!realFull.startsWith(realBase + path.sep)) {
          continue
        }
        const st = await fsp.stat(realFull)
        if (st.isDirectory()) {
          await walk(realFull, relPosix, depth + 1)
        } else if (st.isFile()) {
          results.push({
            path: relPosix,
            size: st.size,
            mtimeMs: Math.floor(st.mtimeMs),
            mtime: st.mtime.toISOString()
          })
        }
      } catch {
        // Ignore broken symlinks or unreadable entries
      }
    }
  }

  await walk(realBase, '', 0)
  results.sort((a, b) => a.path.localeCompare(b.path))
  return results
}

async function resolveVmShareRoots (vmId: string): Promise<{
  deptBaseDir: string | null
  clientBaseDir: string
} | null> {
  const machine = await prisma.machine.findUnique({
    where: { id: vmId },
    select: {
      id: true,
      departmentId: true,
      department: {
        select: {
          id: true,
          sharedStorageEnabled: true,
          sharedStoragePath: true
        }
      }
    }
  })

  if (!machine) return null

  let deptBaseDir: string | null = null
  if (machine.department?.sharedStorageEnabled) {
    const customPath = machine.department.sharedStoragePath
    deptBaseDir =
      customPath && customPath.startsWith(SHARED_STORAGE_BASE)
        ? customPath
        : path.join(SHARED_STORAGE_BASE, machine.department.id)
  }

  const clientBaseDir = path.join(CLIENT_SHARE_BASE, vmId)
  return { deptBaseDir, clientBaseDir }
}

async function streamSafeFile (res: Response, baseDir: string | null, relPath: string): Promise<void> {
  if (!baseDir) {
    res.status(404).json({ error: 'Requested share is not enabled for this VM' })
    return
  }

  const candidatePath = resolveSafePath(baseDir, relPath)
  if (!candidatePath) {
    res.status(403).json({ error: 'Invalid file path' })
    return
  }

  let realBase: string
  let realTarget: string
  try {
    realBase = await fsp.realpath(baseDir)
    realTarget = await fsp.realpath(candidatePath)
  } catch {
    res.status(404).json({ error: 'File not found' })
    return
  }

  if (!realTarget.startsWith(realBase + path.sep)) {
    res.status(403).json({ error: 'Access denied' })
    return
  }

  let stats: fs.Stats
  try {
    stats = await fsp.stat(realTarget)
  } catch {
    res.status(404).json({ error: 'File not found' })
    return
  }

  if (!stats.isFile()) {
    res.status(400).json({ error: 'Requested path is not a file' })
    return
  }

  const downloadName = path.basename(realTarget).replace(/["\r\n\\]/g, '_')
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Length', String(stats.size))
  res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`)
  res.setHeader('X-Content-Type-Options', 'nosniff')

  const stream = fs.createReadStream(realTarget)
  stream.on('error', (err) => {
    logger.error(`[vmShare] Stream error for ${realTarget}:`, err)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to read file' })
    } else {
      res.end()
    }
  })
  stream.pipe(res)
}

async function authenticateAndResolve (
  req: Request,
  res: Response
): Promise<{ vmId: string, deptBaseDir: string | null, clientBaseDir: string } | null> {
  const vmId = extractParam(req.params.vmId)
  if (!isSafeVmId(vmId)) {
    res.status(400).json({ error: 'Invalid VM ID' })
    return null
  }

  const token = extractToken(req)
  if (!verifyVmShareToken(vmId, token)) {
    res.status(401).json({ error: 'Invalid or expired VM share token' })
    return null
  }

  const roots = await resolveVmShareRoots(vmId)
  if (!roots) {
    res.status(404).json({ error: 'VM not found' })
    return null
  }

  return { vmId, ...roots }
}

/**
 * GET /api/vm-share/:vmId/index[?scope=dept|client|all]&token=<hmac>
 * Returns JSON list of relative file paths + sizes + mtime for dept and/or client shares.
 */
router.get('/:vmId/index', async (req: Request, res: Response) => {
  try {
    const auth = await authenticateAndResolve(req, res)
    if (!auth) return

    const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope.toLowerCase() : 'all'
    const includeDept = scopeRaw === 'all' || scopeRaw === 'dept'
    const includeClient = scopeRaw === 'all' || scopeRaw === 'client'

    const [dept, client] = await Promise.all([
      includeDept ? listFilesRecursive(auth.deptBaseDir) : Promise.resolve([]),
      includeClient ? listFilesRecursive(auth.clientBaseDir) : Promise.resolve([])
    ])

    res.status(200).json({
      vmId: auth.vmId,
      dept,
      client
    })
  } catch (error) {
    logger.error('[vmShare] Failed to build share index:', error)
    res.status(500).json({ error: 'Failed to list shared files' })
  }
})

/**
 * GET /api/vm-share/:vmId/file?scope=dept|client&path=<rel>&token=<hmac>
 * Streams a single file from the requested share scope.
 */
router.get('/:vmId/file', async (req: Request, res: Response) => {
  try {
    const auth = await authenticateAndResolve(req, res)
    if (!auth) return

    const scope = typeof req.query.scope === 'string' ? req.query.scope.toLowerCase() : ''
    const relPath = typeof req.query.path === 'string' ? req.query.path : ''

    if (scope !== 'dept' && scope !== 'client') {
      res.status(400).json({ error: 'Query parameter "scope" must be "dept" or "client"' })
      return
    }

    const baseDir = scope === 'dept' ? auth.deptBaseDir : auth.clientBaseDir
    await streamSafeFile(res, baseDir, relPath)
  } catch (error) {
    logger.error('[vmShare] Failed to stream file:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to download file' })
    }
  }
})

/**
 * GET /api/vm-share/:vmId/dept/*?token=<hmac>
 * Streams a file from the Department Shared Drive (/opt/infinibay/shared/<deptId>).
 * If no subpath is given, returns the JSON index for the department share.
 */
router.use('/:vmId/dept', async (req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }

  try {
    const auth = await authenticateAndResolve(req, res)
    if (!auth) return

    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(req.path || '')
    } catch {
      res.status(400).json({ error: 'Malformed file path' })
      return
    }

    const trimmed = decodedPath.replace(/^\/+/, '')
    if (!trimmed) {
      const files = await listFilesRecursive(auth.deptBaseDir)
      res.status(200).json({ vmId: auth.vmId, scope: 'dept', files })
      return
    }

    await streamSafeFile(res, auth.deptBaseDir, trimmed)
  } catch (error) {
    logger.error('[vmShare] Failed to serve dept share:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to serve department shared file' })
    }
  }
})

/**
 * GET /api/vm-share/:vmId/client/*?token=<hmac>
 * Streams a file from the InfiniGPU Client Share (/run/infinigpu-dbus/shares/<vmId>).
 * If no subpath is given, returns the JSON index for the client share.
 */
router.use('/:vmId/client', async (req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }

  try {
    const auth = await authenticateAndResolve(req, res)
    if (!auth) return

    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(req.path || '')
    } catch {
      res.status(400).json({ error: 'Malformed file path' })
      return
    }

    const trimmed = decodedPath.replace(/^\/+/, '')
    if (!trimmed) {
      const files = await listFilesRecursive(auth.clientBaseDir)
      res.status(200).json({ vmId: auth.vmId, scope: 'client', files })
      return
    }

    await streamSafeFile(res, auth.clientBaseDir, trimmed)
  } catch (error) {
    logger.error('[vmShare] Failed to serve client share:', error)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to serve client shared file' })
    }
  }
})

export default router
