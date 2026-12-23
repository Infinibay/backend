import logger from '@main/logger'
import express from 'express'
import path from 'path'
import fs from 'fs/promises'
import { constants } from 'fs'

const router = express.Router()

/**
 * Resolve base directories for Infinibay Agent assets, preferring the canonical
 * `agent/` directory and falling back to legacy `infiniservice/`.
 */
const getAgentCandidateDirs = (): string[] => {
  const baseDir = process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'
  return [
    path.join(baseDir, 'agent'),
    path.join(baseDir, 'infiniservice')
  ]
}

// Platform-specific binary (canonical first, legacy fallback) and script names
const AGENT_FILES = {
  windows: {
    binaries: ['infinibay-agent.exe', 'infiniservice.exe'],
    script: 'install-windows.ps1'
  },
  linux: {
    binaries: ['infinibay-agent', 'infiniservice'],
    script: 'install-linux.sh'
  }
} as const

type AgentPlatform = keyof typeof AGENT_FILES

async function resolveFirstReadable (candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, constants.R_OK)
      return candidate
    } catch {
      // Try next candidate
    }
  }
  return null
}

/**
 * Serve Infinibay Agent binary for the specified platform
 * GET /api/agent/:platform/binary (and legacy /api/infiniservice/:platform/binary, /infiniservice/:platform/binary)
 */
router.get('/:platform/binary', async (req, res) => {
  try {
    const { platform } = req.params

    if (!['windows', 'linux'].includes(platform)) {
      return res.status(400).json({ error: 'Invalid platform. Must be "windows" or "linux"' })
    }

    const dirs = getAgentCandidateDirs()
    const binaryNames = AGENT_FILES[platform as AgentPlatform].binaries
    const candidates: string[] = []
    for (const dir of dirs) {
      for (const name of binaryNames) {
        candidates.push(path.join(dir, 'binaries', platform, name))
      }
    }

    const binaryPath = await resolveFirstReadable(candidates)
    if (!binaryPath) {
      return res.status(404).json({ error: `Binary not found for platform: ${platform}` })
    }

    const binaryName = path.basename(binaryPath)
    const stats = await fs.stat(binaryPath)

    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Length', stats.size.toString())
    res.setHeader('Content-Disposition', `attachment; filename="${binaryName}"`)

    const fileStream = await fs.readFile(binaryPath)
    res.send(fileStream)
  } catch (error) {
    logger.error('Error serving Infinibay Agent binary:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
})

/**
 * Serve Infinibay Agent installation script for the specified platform
 * GET /api/agent/:platform/script (and legacy aliases)
 */
router.get('/:platform/script', async (req, res) => {
  try {
    const { platform } = req.params

    if (!['windows', 'linux'].includes(platform)) {
      return res.status(400).json({ error: 'Invalid platform. Must be "windows" or "linux"' })
    }

    const scriptName = AGENT_FILES[platform as AgentPlatform].script
    const candidates = getAgentCandidateDirs().map((dir) => path.join(dir, 'install', scriptName))
    const scriptPath = await resolveFirstReadable(candidates)

    if (!scriptPath) {
      return res.status(404).json({ error: `Installation script not found for platform: ${platform}` })
    }

    const stats = await fs.stat(scriptPath)
    const contentType = platform === 'windows' ? 'text/plain' : 'application/x-sh'
    res.setHeader('Content-Type', contentType)
    res.setHeader('Content-Length', stats.size.toString())
    res.setHeader('Content-Disposition', `attachment; filename="${scriptName}"`)

    const fileContent = await fs.readFile(scriptPath, 'utf-8')
    res.send(fileContent)
  } catch (error) {
    logger.error('Error serving Infinibay Agent script:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
})

/**
 * Get Infinibay Agent metadata (version, checksums, etc.)
 * GET /api/agent/metadata (and legacy aliases)
 */
router.get('/metadata', async (req, res) => {
  try {
    const candidates = getAgentCandidateDirs().map((dir) => path.join(dir, 'metadata.json'))
    const metadataPath = await resolveFirstReadable(candidates)

    if (metadataPath) {
      const metadata = await fs.readFile(metadataPath, 'utf-8')
      res.json(JSON.parse(metadata))
      return
    }

    res.json({
      version: '1.0.0',
      platforms: ['windows', 'linux'],
      updated: new Date().toISOString()
    })
  } catch (error) {
    logger.error('Error serving Infinibay Agent metadata:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
})

export default router
