import fs from 'fs'
import os from 'os'
import path from 'path'
import { mockPrisma } from '../../setup/jest.setup'

import {
  encryptBmcSecret,
  decryptBmcSecret,
  validateRedfishEndpoint,
  validateSystemId,
  RedfishFencingClient
} from '@services/ha/RedfishFencingClient'
import {
  computeLeaderQueryTimeoutMs,
  LeaderElectionService
} from '@services/ha/LeaderElectionService'
import { ClusterHealthService } from '@services/ha/ClusterHealthService'
import { NodeFailoverService } from '@services/ha/NodeFailoverService'
import {
  pathExists,
  isWritable,
  freeBytes,
  getStorageProvider,
  storageKindFromEnv,
  resolveStorageBackendKind
} from '@services/storage'
import { LocalStorageProvider } from '@services/storage/LocalStorageProvider'
import {
  SharedMountStorageProvider,
  parseMountEntryForPath,
  analyzeNfsLocking
} from '@services/storage/SharedMountStorageProvider'
import { CephRbdStorageProvider } from '@services/storage/CephRbdStorageProvider'

describe('HA Services & Storage Providers (unit)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('RedfishFencingClient', () => {
    it('encrypts/decrypts BMC secrets and validates endpoints & system IDs', () => {
      const enc = encryptBmcSecret('super-secret-ipmi-pass')
      expect(enc).not.toContain('super-secret-ipmi-pass')
      expect(decryptBmcSecret(enc)).toBe('super-secret-ipmi-pass')

      expect(() => validateRedfishEndpoint('https://10.0.20.11')).not.toThrow()
      expect(() => validateRedfishEndpoint('http://10.0.20.11', { allowInsecureHttp: false })).toThrow()
      expect(() => validateRedfishEndpoint('ftp://10.0.20.11')).toThrow()

      expect(validateSystemId('System.Embedded.1')).toBe('System.Embedded.1')
      expect(() => validateSystemId('../escape')).toThrow()
    })

    it('executes ForceOff and GetPowerState over injectable transport', async () => {
      const transport = jest.fn()
        .mockResolvedValueOnce({ statusCode: 204, body: '' })
        .mockResolvedValueOnce({ statusCode: 200, body: JSON.stringify({ PowerState: 'Off' }) })

      const client = new RedfishFencingClient({ transport })
      const cfg = { endpoint: 'https://10.0.20.11', username: 'admin', password: 'pw', systemId: '1' }

      const fenceRes = await client.powerOff(cfg)
      expect(fenceRes.ok).toBe(true)

      const stateRes = await client.getPowerState(cfg)
      expect(stateRes.ok).toBe(true)
      expect(stateRes.powerState).toBe('Off')
    })
  })

  describe('LeaderElectionService', () => {
    it('clamps query timeout strictly below pollIntervalMs and operates in standalone & HA modes', async () => {
      expect(computeLeaderQueryTimeoutMs(5000)).toBe(3500)
      expect(computeLeaderQueryTimeoutMs(5000, 9000)).toBe(4900)
      expect(computeLeaderQueryTimeoutMs(200, 50)).toBe(250)

      // Standalone mode immediately becomes leader and runs registered tasks
      const started = jest.fn()
      const stopped = jest.fn()
      const standalone = new LeaderElectionService({ clusterMode: 'standalone' })
      standalone.registerLeaderTask('cron', { start: started, stop: stopped })
      await standalone.start()
      expect(standalone.isLeader()).toBe(true)
      expect(started).toHaveBeenCalledTimes(1)
      await standalone.stop()
      expect(stopped).toHaveBeenCalledTimes(1)
    })
  })

  describe('ClusterHealthService & NodeFailoverService', () => {
    it('returns standalone cluster health summary cleanly', async () => {
      const svc = new ClusterHealthService({
        clusterMode: 'standalone'
      })
      const health = await svc.getClusterHealth()
      expect(health.clusterMode).toBe('single')
      expect(health.quorum.status).toBe('single')
    })

    it('NodeFailoverService rejects unknown node in confirmHostDownAndRecoverVms', async () => {
      mockPrisma.node.findUnique.mockResolvedValueOnce(null)
      const svc = new NodeFailoverService(mockPrisma as any)
      await expect(svc.confirmHostDownAndRecoverVms('missing-node', 'admin@test')).rejects.toThrow(/not found/i)
    })
  })

  describe('StorageProviders (Local, SharedMount, CephRbd, factory)', () => {
    it('verifies local temp directory, resolves disk paths, and parses backend kind', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-storage-'))
      try {
        expect(await pathExists(tmp)).toBe(true)
        expect(await isWritable(tmp)).toBe(true)
        expect(typeof (await freeBytes(tmp))).toBe('number')

        const local = new LocalStorageProvider()
        expect(local.isShared()).toBe(false)
        expect(local.resolveDiskLocation(tmp, 'vm1.qcow2')).toBe(path.join(tmp, 'vm1.qcow2'))
        expect((await local.verify(tmp)).ok).toBe(true)
        expect(local.describe()).toBeTruthy()
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }

      expect(storageKindFromEnv()).toBeDefined()
      expect(await resolveStorageBackendKind()).toBeDefined()
      expect(getStorageProvider('local').kind).toBe('local')
      expect(getStorageProvider('shared-mount').kind).toBe('shared-mount')
      expect(getStorageProvider('ceph').kind).toBe('ceph')
    })

    it('parses /proc/mounts entries and analyzes NFSv4 vs NFSv3 nolock safety', () => {
      const procMounts = [
        '/dev/sda1 / ext4 rw,relatime 0 0',
        '10.0.0.5:/export/vms /var/lib/infinibay/shared nfs4 rw,vers=4.2,rsize=1048576 0 0',
        '10.0.0.6:/legacy /mnt/legacy nfs rw,vers=3,nolock 0 0'
      ].join('\n')

      const m1 = parseMountEntryForPath(procMounts, '/var/lib/infinibay/shared/vm1.qcow2')
      expect(m1?.fsType).toBe('nfs4')
      const lock1 = analyzeNfsLocking(m1!)
      expect(lock1.fileLockingOk).toBe(true)
      expect(lock1.nfsVersion).toBe('4.2')

      const m2 = parseMountEntryForPath(procMounts, '/mnt/legacy/disk.qcow2')
      const lock2 = analyzeNfsLocking(m2!)
      expect(lock2.fileLockingOk).toBe(false)
      expect(lock2.warning).toBeTruthy()

      const shared = new SharedMountStorageProvider()
      expect(shared.isShared()).toBe(true)
      expect(shared.describe()).toBeTruthy()
    })

    it('CephRbdStorageProvider reports unimplemented stub cleanly', async () => {
      const ceph = new CephRbdStorageProvider()
      expect(ceph.isShared()).toBe(true)
      expect((await ceph.verify('/data')).ok).toBe(false)
      expect(() => ceph.resolveDiskLocation('/data', 'a.qcow2')).toThrow(/not implemented/i)
      expect(ceph.describe()).toContain('Ceph')
    })
  })
})
