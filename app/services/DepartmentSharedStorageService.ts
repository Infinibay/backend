import { PrismaClient } from '@prisma/client'
import { promises as fs } from 'fs'
import path from 'path'
import { UserInputError } from '@utils/errors'
import { getVirtioSocketWatcherService } from './VirtioSocketWatcherService'
import { mintVmShareToken } from '../routes/vmShare'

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

  /**
   * Builds a UTF-16LE Base64 PowerShell command that creates the Public Desktop
   * Shared & Client-Uploads folders on Windows 10/11 and incrementally syncs
   * files from the authenticated `/api/vm-share/:vmId` endpoint.
   */
  private buildWindowsSyncCommand (
    vmId: string,
    token: string,
    gatewayIP: string | null | undefined
  ): string {
    const port = process.env.PORT || '4000'
    const safeGateway = (gatewayIP || '').trim().replace(/'/g, "''")
    const fallbackHost = (process.env.APP_HOST || '127.0.0.1').trim().replace(/'/g, "''")
    const safeVmId = encodeURIComponent(vmId)
    const safeToken = encodeURIComponent(token)

    const psLines = [
      '$ErrorActionPreference = "Stop"',
      `$gw = '${safeGateway}'`,
      'if ([string]::IsNullOrWhiteSpace($gw)) {',
      '  $gw = (Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1 -ExpandProperty NextHop)',
      '}',
      `if ([string]::IsNullOrWhiteSpace($gw)) { $gw = '${fallbackHost}' }`,
      `$baseUrl = "http://$($gw):${port}/api/vm-share/${safeVmId}"`,
      `$token = '${safeToken}'`,
      '$deptDest = "C:\\Users\\Public\\Desktop\\Shared"',
      '$clientDest = "C:\\Users\\Public\\Desktop\\Client-Uploads"',
      'New-Item -ItemType Directory -Force -Path $deptDest | Out-Null',
      'New-Item -ItemType Directory -Force -Path $clientDest | Out-Null',
      '$index = Invoke-RestMethod -Uri "$baseUrl/index?token=$token" -Method Get -TimeoutSec 15',
      'function Sync-VmShareScope {',
      '  param($Items, [string]$Scope, [string]$DestRoot)',
      '  $count = 0',
      '  foreach ($item in @($Items)) {',
      '    if (-not $item -or [string]::IsNullOrWhiteSpace($item.path)) { continue }',
      '    $rel = [string]$item.path',
      '    if ($rel.Contains("..") -or $rel.StartsWith("/") -or $rel.StartsWith("\\")) { continue }',
      '    $relWin = $rel -replace "/", "\\"',
      '    $target = Join-Path $DestRoot $relWin',
      '    $parent = Split-Path -Parent $target',
      '    if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }',
      '    $needDownload = $true',
      '    if (Test-Path $target) {',
      '      $fi = Get-Item $target -ErrorAction SilentlyContinue',
      '      if ($fi -and $fi.Length -eq [long]$item.size -and $item.mtimeMs) {',
      '        $remoteUtc = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$item.mtimeMs).UtcDateTime',
      '        if ($fi.LastWriteTimeUtc -ge $remoteUtc.AddSeconds(-2)) { $needDownload = $false }',
      '      }',
      '    }',
      '    if ($needDownload) {',
      '      $encodedPath = [Uri]::EscapeDataString($rel)',
      '      Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/file?scope=$Scope&path=$encodedPath&token=$token" -OutFile $target -TimeoutSec 30',
      '      if ($item.mtimeMs) {',
      '        try { (Get-Item $target).LastWriteTimeUtc = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$item.mtimeMs).UtcDateTime } catch {}',
      '      }',
      '      $count++',
      '    }',
      '  }',
      '  return $count',
      '}',
      '$deptSynced = Sync-VmShareScope -Items $index.dept -Scope "dept" -DestRoot $deptDest',
      '$clientSynced = Sync-VmShareScope -Items $index.client -Scope "client" -DestRoot $clientDest',
      'Write-Output "Synced $deptSynced department file(s) and $clientSynced client upload(s)"'
    ]

    const encoded = Buffer.from(psLines.join('\r\n'), 'utf16le').toString('base64')
    return `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`
  }

  /**
   * Builds a distro-agnostic bash command that mounts the Department Shared Drive
   * (`/mnt/shared`) and optional InfiniGPU Client Share (`/mnt/client-share`) via
   * VirtIO-9p and creates desktop symlinks for every `/home/*` user.
   */
  private buildLinuxMountCommand (mountTag: string): string {
    return [
      'modprobe 9pnet_virtio 2>/dev/null || true',
      'modprobe 9p 2>/dev/null || true',
      'mkdir -p /mnt/shared',
      `(mountpoint -q /mnt/shared || mount -t 9p -o trans=virtio,version=9p2000.L,rw ${mountTag} /mnt/shared)`,
      '(chmod 777 /mnt/shared 2>/dev/null || true)',
      'if grep -q "infinigpu-client-share" /sys/bus/virtio/drivers/9pnet_virtio/virtio*/mount_tag 2>/dev/null; then mkdir -p /mnt/client-share && (mountpoint -q /mnt/client-share || mount -t 9p -o trans=virtio,version=9p2000.L,rw infinigpu-client-share /mnt/client-share 2>/dev/null || true) && (chmod 777 /mnt/client-share 2>/dev/null || true); fi',
      'for h in /home/*; do [ -d "$h" ] || continue; u=$(stat -c "%U:%G" "$h" 2>/dev/null || true); d="$h/Desktop"; if [ ! -d "$d" ]; then for cand in "$h/Escritorio" "$h/Bureau" "$h/Schreibtisch" "$h/Scrivania"; do [ -d "$cand" ] && d="$cand" && break; done; fi; mkdir -p "$d" 2>/dev/null || true; [ -n "$u" ] && chown "$u" "$d" 2>/dev/null || true; ln -sfn /mnt/shared "$d/Shared" 2>/dev/null || true; [ -n "$u" ] && chown -h "$u" "$d/Shared" 2>/dev/null || true; if mountpoint -q /mnt/client-share 2>/dev/null; then ln -sfn /mnt/client-share "$d/Client-Uploads" 2>/dev/null || true; [ -n "$u" ] && chown -h "$u" "$d/Client-Uploads" 2>/dev/null || true; fi; done'
    ].join(' && ')
  }

  async mountOnRunningLinuxVMs (departmentId: string): Promise<{
    mountedCount: number
    skippedCount: number
    errors: string[]
  }> {
    return await this.mountOnRunningVMs(departmentId)
  }

  async mountOnRunningVMs (departmentId: string): Promise<{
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

    const linuxMountCmd = this.buildLinuxMountCommand(mountTag)

    for (const machine of runningMachines) {
      const osLower = (machine.os || '').toLowerCase()
      if (!osLower) {
        skippedCount += 1
        continue
      }

      const isWindows = osLower.includes('win')

      try {
        if (isWindows) {
          const shareToken = mintVmShareToken(machine.id)
          const psCmd = this.buildWindowsSyncCommand(machine.id, shareToken, dept.gatewayIP)
          const response = await virtioSocketWatcher.sendUnsafeCommand(
            machine.id,
            psCmd,
            { timeout: 60000 },
            60000
          )

          if (response.success) {
            mountedCount += 1
          } else {
            const detail = response.stderr || response.error || 'Windows sync command failed'
            errors.push(`${machine.name}: ${detail.trim()}`)
          }
        } else {
          const response = await virtioSocketWatcher.sendUnsafeCommand(
            machine.id,
            linuxMountCmd,
            { shell: 'bash' },
            25000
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
        }
      } catch (err: any) {
        errors.push(`${machine.name}: ${err?.message || 'Failed to reach guest agent'}`)
      }
    }

    return { mountedCount, skippedCount, errors }
  }
}
