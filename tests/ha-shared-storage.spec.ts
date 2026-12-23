import { describe, it, expect } from '@jest/globals'
import {
  SharedMountStorageProvider,
  parseMountEntryForPath,
  analyzeNfsLocking
} from '../app/services/storage/SharedMountStorageProvider'

const SAMPLE_MOUNTS = [
  'overlay / overlay rw,relatime 0 0',
  '10.0.10.5:/export/v4 /mnt/nfs4 nfs4 rw,relatime,vers=4.2,rsize=1048576,hard 0 0',
  '10.0.10.5:/export/v3 /mnt/nfs3 nfs rw,vers=3,hard 0 0',
  '10.0.10.5:/export/v3nolock /mnt/nfs3-nolock nfs rw,vers=3,nolock 0 0'
].join('\n')

describe('SharedMountStorageProvider HA verification & capacity', () => {
  it('parses the longest matching mount entry from /proc/mounts', () => {
    const entry = parseMountEntryForPath(SAMPLE_MOUNTS, '/mnt/nfs4/disks/vm1.qcow2')
    expect(entry?.mountPoint).toBe('/mnt/nfs4')
    expect(entry?.fsType).toBe('nfs4')
    expect(entry?.options).toContain('vers=4.2')
  })

  it('verifies NFSv4.2 mount with file locking enabled and reports capacity', async () => {
    const provider = new SharedMountStorageProvider({
      readMounts: async () => SAMPLE_MOUNTS,
      statFs: async () => ({ bsize: 4096, bavail: 250_000, blocks: 1_000_000 }),
      verifyBase: async (diskDir) => ({
        ok: true,
        backend: 'shared-mount',
        diskDir,
        isMountpoint: true,
        isNetworkFs: true,
        writable: true,
        detail: 'base ok'
      })
    })

    const verify = await provider.verify('/mnt/nfs4/disks')
    expect(verify.ok).toBe(true)
    expect(verify.detail).toContain('NFSv4.2')

    const cap = await provider.getCapacity('/mnt/nfs4/disks')
    expect(cap.healthy).toBe(true)
    expect(cap.fsType).toBe('nfs4')
    expect(cap.nfsVersion).toBe('4.2')
    expect(cap.fileLockingOk).toBe(true)
    expect(cap.warning).toBeUndefined()
    expect(cap.freeBytes).toBe(250_000 * 4096)
    expect(cap.totalBytes).toBe(1_000_000 * 4096)
  })

  it('hard-fails verification on NFSv3 mounted with nolock', async () => {
    const provider = new SharedMountStorageProvider({
      readMounts: async () => SAMPLE_MOUNTS,
      statFs: async () => ({ bsize: 4096, bavail: 100, blocks: 200 }),
      verifyBase: async (diskDir) => ({
        ok: true,
        backend: 'shared-mount',
        diskDir,
        isMountpoint: true,
        isNetworkFs: true,
        writable: true,
        detail: 'base ok'
      })
    })

    const verify = await provider.verify('/mnt/nfs3-nolock/disks')
    expect(verify.ok).toBe(false)
    expect(verify.detail).toContain('nolock')

    const cap = await provider.getCapacity('/mnt/nfs3-nolock/disks')
    expect(cap.healthy).toBe(false)
    expect(cap.fileLockingOk).toBe(false)
    expect(cap.warning).toContain('nolock')
  })

  it('warns on NFSv3 without nolock (recommends NFSv4.2)', () => {
    const entry = parseMountEntryForPath(SAMPLE_MOUNTS, '/mnt/nfs3/disks')!
    const analysis = analyzeNfsLocking(entry)
    expect(analysis.nfsVersion).toBe('3')
    expect(analysis.fileLockingOk).toBe(false)
    expect(analysis.warning).toContain('NFSv4.2')
  })

  it('fails gracefully when path is unmounted', async () => {
    const provider = new SharedMountStorageProvider({
      readMounts: async () => SAMPLE_MOUNTS,
      verifyBase: async (diskDir) => ({
        ok: false,
        backend: 'shared-mount',
        diskDir,
        isMountpoint: false,
        detail: `${diskDir} is not a mountpoint`
      })
    })

    const cap = await provider.getCapacity('/var/lib/infinization/disks')
    expect(cap.healthy).toBe(false)
    expect(cap.detail).toContain('not a mountpoint')
  })
})
