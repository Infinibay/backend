import { describe, it, expect, jest } from '@jest/globals'
import { ClusterHealthService, type HealthFetchFn } from '../app/services/ha/ClusterHealthService'
import { SharedMountStorageProvider } from '../app/services/storage/SharedMountStorageProvider'

describe('ClusterHealthService', () => {
  it('returns single-node status gracefully without external HTTP calls when clusterMode !== ha', async () => {
    const fetchFn = jest.fn<HealthFetchFn>()
    const storageProvider = new SharedMountStorageProvider({
      readMounts: async () => '/dev/sda1 / ext4 rw 0 0\n',
      statFs: async () => ({ bsize: 4096, bavail: 1000, blocks: 2000 })
    })

    const svc = new ClusterHealthService({
      clusterMode: 'single',
      nodeName: 'solo-node',
      diskDir: '/tmp',
      fetchFn,
      storageProvider
    })

    const status = await svc.getClusterHealth()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(status.clusterMode).toBe('single')
    expect(status.isLeader).toBe(true)
    expect(status.quorum.status).toBe('single')
    expect(status.quorum.healthy).toBe(true)
    expect(status.vip.state).toBe('DISABLED')
    expect(status.database.primaryNode).toBe('solo-node')
    expect(status.database.healthy).toBe(true)
  })

  it('aggregates Patroni primary/replicas, 3/3 etcd quorum, local VIP ownership, and NFSv4 storage in HA mode', async () => {
    const fetchFn: HealthFetchFn = async (url) => {
      if (url.endsWith('/health')) {
        return { ok: true, status: 200, json: async () => ({ health: 'true' }) }
      }
      if (url.endsWith('/cluster')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            members: [
              { name: 'node-1', role: 'leader', state: 'running', host: '10.0.10.11', lag: 0 },
              { name: 'node-2', role: 'replica', state: 'streaming', host: '10.0.10.12', lag: 128 }
            ]
          })
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const storageProvider = new SharedMountStorageProvider({
      verifyBase: async (diskDir) => ({
        ok: true,
        backend: 'shared-mount',
        diskDir,
        isMountpoint: true,
        isNetworkFs: true,
        writable: true,
        detail: 'verified'
      }),
      readMounts: async () => '10.0.10.5:/export/infinibay /mnt/shared nfs4 rw,vers=4.2,hard 0 0\n',
      statFs: async () => ({ bsize: 1024, bavail: 500_000, blocks: 1_000_000 })
    })

    const svc = new ClusterHealthService({
      clusterMode: 'ha',
      nodeName: 'node-1',
      vipAddress: '10.0.10.50',
      patroniUrls: ['http://patroni-1:8008'],
      etcdEndpoints: ['http://etcd1:2379', 'http://etcd2:2379', 'http://etcd3:2379'],
      storageProviderKind: 'shared-mount',
      diskDir: '/mnt/shared/disks',
      leaderElection: { isLeader: () => true },
      storageProvider,
      fetchFn,
      getNetworkInterfaces: () => ({
        eth0: [{
          address: '10.0.10.50',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '10.0.10.50/24'
        }]
      })
    })

    const status = await svc.getClusterHealth()
    expect(status.clusterMode).toBe('ha')
    expect(status.isLeader).toBe(true)
    expect(status.vip).toEqual({ address: '10.0.10.50', ownerNode: 'node-1', state: 'MASTER' })
    expect(status.quorum.status).toBe('healthy')
    expect(status.quorum.activeMembers).toBe(3)
    expect(status.quorum.totalMembers).toBe(3)
    expect(status.database.healthy).toBe(true)
    expect(status.database.primaryNode).toBe('node-1')
    expect(status.database.replicas).toHaveLength(1)
    expect(status.database.replicas[0].lagBytes).toBe(128)
    expect(status.storage.healthy).toBe(true)
    expect(status.storage.nfsVersion).toBe('4.2')
    expect(status.storage.fileLockingOk).toBe(true)
    expect(status.storage.freeBytes).toBe(500_000 * 1024)
    expect(status.storage.totalBytes).toBe(1_000_000 * 1024)
  })

  it('reports degraded (2/3) and no_quorum (1/3) etcd states accurately', async () => {
    const makeSvc = (healthySet: Set<string>) => new ClusterHealthService({
      clusterMode: 'ha',
      nodeName: 'node-2',
      vipAddress: '10.0.10.50',
      patroniUrls: ['http://patroni-1:8008', 'http://patroni-2:8008'],
      etcdEndpoints: ['http://etcd1:2379', 'http://etcd2:2379', 'http://etcd3:2379'],
      keepalivedStateFile: '/var/run/keepalived/state',
      leaderElection: { isLeader: () => false },
      getNetworkInterfaces: () => ({}),
      readTextFile: async () => 'BACKUP\n',
      fetchFn: async (url) => {
        if (url.startsWith('http://patroni-1:8008')) {
          throw new Error('ECONNREFUSED')
        }
        if (url.startsWith('http://patroni-2:8008')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              members: [{ name: 'node-2', role: 'leader', state: 'running', lag: 0 }]
            })
          }
        }
        const matched = [...healthySet].some(ep => url.startsWith(ep))
        if (!matched) throw new Error('timeout')
        return { ok: true, status: 200, json: async () => ({ health: 'true' }) }
      }
    })

    const degraded = await makeSvc(new Set(['http://etcd1:2379', 'http://etcd2:2379'])).getClusterHealth()
    expect(degraded.quorum.status).toBe('degraded')
    expect(degraded.quorum.healthy).toBe(true)
    expect(degraded.quorum.activeMembers).toBe(2)
    expect(degraded.vip.state).toBe('BACKUP')
    expect(degraded.database.primaryNode).toBe('node-2')

    const lost = await makeSvc(new Set(['http://etcd1:2379'])).getClusterHealth()
    expect(lost.quorum.status).toBe('no_quorum')
    expect(lost.quorum.healthy).toBe(false)
    expect(lost.quorum.activeMembers).toBe(1)
  })

  it('sends HTTP Basic Auth header to Patroni when PATRONI_RESTAPI_USER/PASSWORD are configured and aligns storageKindFromEnv()', async () => {
    const savedBackend = process.env.INFINIBAY_STORAGE_BACKEND
    const savedShared = process.env.INFINIBAY_SHARED_STORAGE
    process.env.INFINIBAY_STORAGE_BACKEND = ''
    process.env.INFINIBAY_SHARED_STORAGE = '1'

    const seenHeaders: Record<string, Record<string, string> | undefined> = {}
    const fetchFn: HealthFetchFn = async (url, init) => {
      seenHeaders[url] = init?.headers
      if (url.endsWith('/health')) {
        return { ok: true, status: 200, json: async () => ({ health: 'true' }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          members: [{ name: 'node-1', role: 'leader', state: 'running', lag: 0 }]
        })
      }
    }

    const storageProvider = new SharedMountStorageProvider({
      verifyBase: async (diskDir) => ({
        ok: true,
        backend: 'shared-mount',
        diskDir,
        isMountpoint: true,
        isNetworkFs: true,
        writable: true,
        detail: 'verified'
      }),
      readMounts: async () => '10.0.10.5:/export /mnt/shared nfs4 rw,vers=4.2,hard 0 0\n',
      statFs: async () => ({ bsize: 1024, bavail: 1000, blocks: 2000 })
    })

    try {
      const svc = new ClusterHealthService({
        clusterMode: 'ha',
        patroniUrls: ['http://patroni:8008'],
        patroniUser: 'patroni',
        patroniPassword: 'super-secret-password',
        etcdEndpoints: ['http://etcd1:2379'],
        diskDir: '/mnt/shared/disks',
        leaderElection: { isLeader: () => true },
        storageProvider,
        fetchFn
      })

      const status = await svc.getClusterHealth()
      const expectedAuth = `Basic ${Buffer.from('patroni:super-secret-password').toString('base64')}`
      expect(seenHeaders['http://patroni:8008/cluster']?.Authorization).toBe(expectedAuth)
      expect(seenHeaders['http://etcd1:2379/health']).toBeUndefined()
      expect(status.storage.backend).toBe('shared-mount')
      expect(status.storage.shared).toBe(true)
    } finally {
      if (savedBackend === undefined) delete process.env.INFINIBAY_STORAGE_BACKEND
      else process.env.INFINIBAY_STORAGE_BACKEND = savedBackend
      if (savedShared === undefined) delete process.env.INFINIBAY_SHARED_STORAGE
      else process.env.INFINIBAY_SHARED_STORAGE = savedShared
    }
  })
})
