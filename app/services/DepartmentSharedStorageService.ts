import { PrismaClient } from '@prisma/client'
import { promises as fs } from 'fs'
import path from 'path'
import { UserInputError } from '@utils/errors'
import { getVirtioSocketWatcherService } from './VirtioSocketWatcherService'

const SHARED_STORAGE_BASE = process.env.INFINIBAY_SHARED_STORAGE_DIR || '/opt/infinibay/shared'
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024 // 25 MB

function safeFolderName (name: string): string {
  const cleaned = name.trim().replace(/[/\\]/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..' || !/^[a-zA-Z0-9._ -]+$/.test(cleaned)) {
    throw new UserInputError('Invalid folder name. Use letters, numbers, spaces, dots, hyphens, or underscores.')
  }
  return cleaned
}

function safeFileName (name: string): string {
  const base = path.basename(name.trim())
  const sanitized = base.replace(/[^a-zA-Z0-9._ -]/g, '_').trim()
  if (!sanitized || sanitized === '.' || sanitized === '..' || sanitized.length > 255) {
    throw new UserInputError('Invalid file name. Use a valid filename up to 255 characters.')
  }
  return sanitized
}

async function computeDirStats (dirPath: string): Promise<{ bytes: number, fileCount: number }> {
  let bytes = 0
  let fileCount = 0
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name)
      if (entry.isDirectory()) {
        const sub = await computeDirStats(full)
        bytes += sub.bytes
        fileCount += sub.fileCount
      } else if (entry.isFile()) {
        const st = await fs.stat(full)
        bytes += st.size
        fileCount += 1
      }
    }
  } catch {
    // Directory may not exist yet
  }
  return { bytes, fileCount }
}

export class DepartmentSharedStorageService {
  private prisma: PrismaClient

  constructor (prisma: PrismaClient) {
    this.prisma = prisma
  }

  getDepartmentSharePath (departmentId: string, customPath?: string | null): string {
    if (customPath && customPath.startsWith(SHARED_STORAGE_BASE)) {
      return customPath
    }
    return path.join(SHARED_STORAGE_BASE, departmentId)
  }

  async getSharedStorage (departmentId: string) {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')

    const sharePath = this.getDepartmentSharePath(departmentId, dept.sharedStoragePath)
    let usedBytes = 0
    let fileCount = 0
    const entries: Array<{
      name: string
      isDirectory: boolean
      sizeBytes: number
      modifiedAt: Date
    }> = []

    if (dept.sharedStorageEnabled) {
      await fs.mkdir(sharePath, { recursive: true })
      const stats = await computeDirStats(sharePath)
      usedBytes = stats.bytes
      fileCount = stats.fileCount

      try {
        const dirEntries = await fs.readdir(sharePath, { withFileTypes: true })
        for (const e of dirEntries) {
          const full = path.join(sharePath, e.name)
          const st = await fs.stat(full)
          entries.push({
            name: e.name,
            isDirectory: e.isDirectory(),
            sizeBytes: e.isDirectory() ? 0 : st.size,
            modifiedAt: st.mtime
          })
        }
        entries.sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
          return a.name.localeCompare(b.name)
        })
      } catch {
        // Empty
      }
    }

    return {
      departmentId: dept.id,
      enabled: dept.sharedStorageEnabled,
      quotaGB: dept.sharedStorageQuotaGB,
      usedBytes,
      fileCount,
      hostPath: sharePath,
      mountTag: `infinibay-shared-${dept.id.slice(0, 8)}`,
      entries
    }
  }

  async updateSharedStorage (departmentId: string, input: { enabled?: boolean, quotaGB?: number }) {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')

    if (input.quotaGB !== undefined && (input.quotaGB < 1 || input.quotaGB > 100000)) {
      throw new UserInputError('Quota must be between 1 GB and 100,000 GB')
    }

    const sharePath = this.getDepartmentSharePath(departmentId, dept.sharedStoragePath)
    if (input.enabled) {
      await fs.mkdir(sharePath, { recursive: true })
    }

    await this.prisma.department.update({
      where: { id: departmentId },
      data: {
        ...(input.enabled !== undefined && { sharedStorageEnabled: input.enabled }),
        ...(input.quotaGB !== undefined && { sharedStorageQuotaGB: input.quotaGB }),
        sharedStoragePath: sharePath
      }
    })

    return await this.getSharedStorage(departmentId)
  }

  async createFolder (departmentId: string, folderName: string) {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')
    if (!dept.sharedStorageEnabled) {
      throw new UserInputError('Enable shared storage first before creating folders')
    }

    const safeName = safeFolderName(folderName)
    const sharePath = this.getDepartmentSharePath(departmentId, dept.sharedStoragePath)
    const targetPath = path.join(sharePath, safeName)

    if (!targetPath.startsWith(sharePath + path.sep)) {
      throw new UserInputError('Invalid folder path')
    }

    await fs.mkdir(targetPath, { recursive: true })
    return await this.getSharedStorage(departmentId)
  }

  async uploadFile (departmentId: string, fileName: string, contentBase64: string) {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')
    if (!dept.sharedStorageEnabled) {
      throw new UserInputError('Enable shared storage first before uploading files')
    }

    const safeName = safeFileName(fileName)
    const stripped = contentBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '')
    if (stripped.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped)) {
      throw new UserInputError('Invalid base64 file content')
    }

    const buffer = Buffer.from(stripped, 'base64')
    if (buffer.length > MAX_UPLOAD_BYTES) {
      throw new UserInputError('File exceeds the 25 MB upload limit')
    }

    const sharePath = this.getDepartmentSharePath(departmentId, dept.sharedStoragePath)
    await fs.mkdir(sharePath, { recursive: true })

    if (dept.sharedStorageQuotaGB && dept.sharedStorageQuotaGB > 0) {
      const stats = await computeDirStats(sharePath)
      const quotaBytes = dept.sharedStorageQuotaGB * 1024 * 1024 * 1024
      if (stats.bytes + buffer.length > quotaBytes) {
        throw new UserInputError('Uploading this file would exceed the department shared storage quota')
      }
    }

    const targetPath = path.join(sharePath, safeName)
    if (!targetPath.startsWith(sharePath + path.sep)) {
      throw new UserInputError('Invalid file path')
    }

    await fs.writeFile(targetPath, buffer)
    await fs.chmod(targetPath, 0o666).catch(() => {})
    return await this.getSharedStorage(departmentId)
  }

  async deleteEntry (departmentId: string, entryName: string) {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')

    const safeName = safeFolderName(entryName)
    const sharePath = this.getDepartmentSharePath(departmentId, dept.sharedStoragePath)
    const targetPath = path.join(sharePath, safeName)

    if (!targetPath.startsWith(sharePath + path.sep)) {
      throw new UserInputError('Invalid path')
    }

    await fs.rm(targetPath, { recursive: true, force: true })
    return await this.getSharedStorage(departmentId)
  }

  async mountOnRunningLinuxVMs (departmentId: string): Promise<{
    mountedCount: number
    skippedCount: number
    errors: string[]
  }> {
    const dept = await this.prisma.department.findUnique({ where: { id: departmentId } })
    if (!dept) throw new UserInputError('Department not found')
    if (!dept.sharedStorageEnabled) {
      throw new UserInputError('Enable shared storage first before mounting on desktops')
    }

    const sharePath = this.getDepartmentSharePath(departmentId, dept.sharedStoragePath)
    await fs.mkdir(sharePath, { recursive: true })

    const mountTag = `infinibay-shared-${dept.id.slice(0, 8)}`
    if (!/^[a-zA-Z0-9._-]+$/.test(mountTag)) {
      throw new UserInputError('Invalid shared storage mount tag')
    }

    const runningMachines = await this.prisma.machine.findMany({
      where: {
        departmentId,
        status: 'running'
      },
      select: {
        id: true,
        name: true,
        os: true
      }
    })

    let mountedCount = 0
    let skippedCount = 0
    const errors: string[] = []

    if (runningMachines.length === 0) {
      return { mountedCount, skippedCount, errors }
    }

    let virtioSocketWatcher
    try {
      virtioSocketWatcher = getVirtioSocketWatcherService()
    } catch (err: any) {
      return {
        mountedCount: 0,
        skippedCount: 0,
        errors: [err?.message || 'Guest agent service is not available']
      }
    }

    const mountCmd = `mkdir -p /mnt/shared && (mountpoint -q /mnt/shared || mount -t 9p -o trans=virtio,version=9p2000.L ${mountTag} /mnt/shared) && (chmod 777 /mnt/shared 2>/dev/null || true)`

    for (const machine of runningMachines) {
      const osLower = (machine.os || '').toLowerCase()
      const isLinux = osLower.length > 0 && !osLower.includes('win')

      if (!isLinux) {
        skippedCount += 1
        continue
      }

      try {
        const response = await virtioSocketWatcher.sendUnsafeCommand(
          machine.id,
          mountCmd,
          { shell: 'bash' },
          20000
        )

        if (response.success) {
          mountedCount += 1
        } else {
          const detail = response.stderr || response.error || 'Mount command failed'
          const hint = /no such device|enoent|mount.*9p|unknown filesystem/i.test(detail)
            ? ' (restart desktop once if shared drive was enabled after it booted)'
            : ''
          errors.push(`${machine.name}: ${detail.trim()}${hint}`)
        }
      } catch (err: any) {
        errors.push(`${machine.name}: ${err?.message || 'Failed to reach guest agent'}`)
      }
    }

    return { mountedCount, skippedCount, errors }
  }
}
