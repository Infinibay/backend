import path from 'path'
import fsp from 'fs/promises'
import {
  StorageProvider,
  StorageVerifyResult,
  verifySharedStorage,
  pathExists,
  isWritable
} from './StorageProvider'

export interface MountEntry {
  source: string
  mountPoint: string
  fsType: string
  options: string[]
}

export interface NfsLockAnalysis {
  nfsVersion?: string
  fileLockingOk: boolean
  warning?: string
}

export interface SharedStorageCapacity {
  healthy: boolean
  path: string
  fsType?: string
  nfsVersion?: string
  fileLockingOk?: boolean
  freeBytes?: number
  totalBytes?: number
  warning?: string
  detail: string
}

export interface SharedMountProviderDeps {
  readMounts?: () => Promise<string>
  statFs?: (dir: string) => Promise<{ bsize: number, bavail: number, blocks: number }>
  verifyBase?: (dir: string) => Promise<StorageVerifyResult>
}

/**
 * Parse Linux `/proc/mounts` and return the longest mountpoint entry matching `dir`.
 */
export function parseMountEntryForPath (procMountsRaw: string, dir: string): MountEntry | undefined {
  const resolved = path.resolve(dir)
  let bestLen = -1
  let best: MountEntry | undefined

  for (const line of procMountsRaw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 4) continue

    const source = parts[0]
    const mountPoint = parts[1].replace(/\\040/g, ' ')
    const fsType = parts[2].toLowerCase()
    const options = parts[3].split(',').map(o => o.trim().toLowerCase()).filter(Boolean)

    const isPrefix = resolved === mountPoint ||
      resolved.startsWith(mountPoint.endsWith('/') ? mountPoint : mountPoint + '/')
    if (isPrefix && mountPoint.length > bestLen) {
      bestLen = mountPoint.length
      best = { source, mountPoint, fsType, options }
    }
  }

  return best
}

/**
 * Inspect mount options for NFS version & QEMU file-locking safety.
 * Spec 01 §1D: NFSv4.2 with locking is recommended; NFSv3 without locking (`nolock`)
 * or without NFSv4 must be surfaced clearly to prevent QCOW2 split-brain corruption.
 */
export function analyzeNfsLocking (mount: MountEntry): NfsLockAnalysis {
  const { fsType, options } = mount
  const hasNoLock = options.includes('nolock')

  const versOpt = options.find(o => o.startsWith('vers=') || o.startsWith('nfsvers='))
  const minorOpt = options.find(o => o.startsWith('minorversion='))
  const rawVers = versOpt ? versOpt.split('=')[1] : undefined
  const rawMinor = minorOpt ? minorOpt.split('=')[1] : undefined

  if (fsType === 'nfs4' || (fsType === 'nfs' && rawVers?.startsWith('4'))) {
    const nfsVersion = rawVers ?? (rawMinor ? `4.${rawMinor}` : '4')
    if (hasNoLock) {
      return {
        nfsVersion,
        fileLockingOk: false,
        warning: `NFSv${nfsVersion} is mounted with 'nolock'; file locking is disabled. Remount without 'nolock' for safe QEMU QCOW2 access.`
      }
    }
    return {
      nfsVersion,
      fileLockingOk: true
    }
  }

  if (fsType === 'nfs') {
    const nfsVersion = rawVers ?? '3'
    if (hasNoLock) {
      return {
        nfsVersion,
        fileLockingOk: false,
        warning: `NFSv${nfsVersion} mounted with 'nolock' (no rpc.statd/NLM locking). Risk of QCOW2 corruption — remount with NFSv4.2 (hard,nfsvers=4.2).`
      }
    }
    return {
      nfsVersion,
      fileLockingOk: false,
      warning: `NFSv${nfsVersion} detected; NFSv4.2 (nfsvers=4.2) is recommended for reliable QEMU file locking without rpc.statd.`
    }
  }

  // Other network filesystems (cephfs, cifs/smb3, ocfs2, gfs2, etc.)
  if (hasNoLock) {
    return {
      fileLockingOk: false,
      warning: `${fsType} mounted with 'nolock'; file locking is disabled.`
    }
  }
  return { fileLockingOk: true }
}

/**
 * Shared filesystem mount (NFSv4/iSCSI/SAN/CephFS mounted at the disk directory).
 * The disk is reachable at the same path from every node, so cross-node migration
 * and HA cold-restart need no disk copy.
 */
export class SharedMountStorageProvider implements StorageProvider {
  readonly kind = 'shared-mount' as const
  private readonly readMounts: () => Promise<string>
  private readonly statFs: (dir: string) => Promise<{ bsize: number, bavail: number, blocks: number } | undefined>
  private readonly verifyBase: (dir: string) => Promise<StorageVerifyResult>

  constructor (deps: SharedMountProviderDeps = {}) {
    this.readMounts = deps.readMounts ?? (async () => await fsp.readFile('/proc/mounts', 'utf8'))
    this.statFs = deps.statFs ?? (async (dir: string) => {
      const fn = (fsp as unknown as { statfs?: (p: string) => Promise<{ bsize: number, bavail: number, blocks: number }> }).statfs
      if (!fn) return undefined
      return await fn(dir)
    })
    this.verifyBase = deps.verifyBase ?? verifySharedStorage
  }

  isShared (): boolean {
    return true
  }

  async verify (diskDir: string): Promise<StorageVerifyResult> {
    const baseResult = await this.verifyBase(diskDir)
    if (!baseResult.ok) {
      return baseResult
    }

    const mount = await this.getMountEntry(diskDir)
    if (!mount) {
      return baseResult
    }

    const lockAnalysis = analyzeNfsLocking(mount)
    // Hard-fail if explicitly mounted with `nolock` (unsafe for QEMU QCOW2).
    if (mount.options.includes('nolock')) {
      return {
        ...baseResult,
        ok: false,
        detail: lockAnalysis.warning ?? `${diskDir} is mounted with 'nolock'; file locking is disabled.`
      }
    }

    if (lockAnalysis.warning) {
      return {
        ...baseResult,
        ok: true,
        detail: `${baseResult.detail} WARNING: ${lockAnalysis.warning}`
      }
    }

    const verLabel = lockAnalysis.nfsVersion ? `NFSv${lockAnalysis.nfsVersion}` : mount.fsType
    return {
      ...baseResult,
      ok: true,
      detail: `Shared storage verified at ${diskDir}: ${verLabel} with file locking enabled, writable.`
    }
  }

  /**
   * Report shared storage capacity, filesystem type, NFS version, locking status, and health.
   */
  async getCapacity (diskDir: string): Promise<SharedStorageCapacity> {
    const verifyRes = await this.verify(diskDir)
    const mount = await this.getMountEntry(diskDir)
    const lockAnalysis = mount ? analyzeNfsLocking(mount) : undefined

    let freeBytes: number | undefined = verifyRes.freeBytes
    let totalBytes: number | undefined
    try {
      const st = await this.statFs(diskDir)
      if (st && typeof st.bsize === 'number') {
        if (typeof st.bavail === 'number') freeBytes = st.bavail * st.bsize
        if (typeof st.blocks === 'number') totalBytes = st.blocks * st.bsize
      }
    } catch {
      // statfs unavailable or path not mounted
    }

    return {
      healthy: verifyRes.ok,
      path: diskDir,
      fsType: mount?.fsType,
      nfsVersion: lockAnalysis?.nfsVersion,
      fileLockingOk: lockAnalysis?.fileLockingOk,
      freeBytes,
      totalBytes,
      warning: lockAnalysis?.warning,
      detail: verifyRes.detail
    }
  }

  /**
   * Lightweight local capacity check used when running in single-node (non-shared) mode.
   */
  async getLocalCapacity (diskDir: string): Promise<SharedStorageCapacity> {
    const exists = await pathExists(diskDir)
    if (!exists) {
      return {
        healthy: false,
        path: diskDir,
        detail: `Disk directory ${diskDir} does not exist.`
      }
    }
    const writable = await isWritable(diskDir)
    const mount = await this.getMountEntry(diskDir)
    let freeBytes: number | undefined
    let totalBytes: number | undefined
    try {
      const st = await this.statFs(diskDir)
      if (st && typeof st.bsize === 'number') {
        if (typeof st.bavail === 'number') freeBytes = st.bavail * st.bsize
        if (typeof st.blocks === 'number') totalBytes = st.blocks * st.bsize
      }
    } catch {
      // ignore
    }
    return {
      healthy: writable,
      path: diskDir,
      fsType: mount?.fsType,
      freeBytes,
      totalBytes,
      detail: writable ? `Local storage at ${diskDir} is writable.` : `Local storage at ${diskDir} is not writable.`
    }
  }

  resolveDiskLocation (diskDir: string, fileName: string): string {
    return path.join(diskDir, fileName)
  }

  describe (): string {
    return 'Shared mount (NFSv4/iSCSI/SAN/CephFS) at the disk directory with file-locking verification. Migration skips the disk copy.'
  }

  private async getMountEntry (diskDir: string): Promise<MountEntry | undefined> {
    try {
      const raw = await this.readMounts()
      return parseMountEntryForPath(raw, diskDir)
    } catch {
      return undefined
    }
  }
}
