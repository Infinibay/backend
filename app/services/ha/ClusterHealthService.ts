import os from 'node:os'
import fsp from 'node:fs/promises'
import { getLeaderElectionService, type LeaderElectionService } from './LeaderElectionService'
import { SharedMountStorageProvider } from '../storage/SharedMountStorageProvider'
import { storageKindFromEnv } from '../storage'
import { getCoreDiskDir } from '../../config/env'

export type ClusterMode = 'single' | 'ha'
export type QuorumState = 'healthy' | 'degraded' | 'no_quorum' | 'single'
export type VipState = 'MASTER' | 'BACKUP' | 'FAULT' | 'UNKNOWN' | 'DISABLED'

export interface EtcdEndpointHealth {
  endpoint: string
  healthy: boolean
  error?: string
}

export interface ClusterQuorumStatus {
  healthy: boolean
  status: QuorumState
  activeMembers: number
  totalMembers: number
  endpoints: EtcdEndpointHealth[]
}

export interface ClusterVipStatus {
  address: string | null
  ownerNode: string | null
  state: VipState
}

export interface PatroniMemberStatus {
  name: string
  role: string
  state: string
  host?: string
  lagBytes: number
}

export interface ClusterDatabaseStatus {
  primaryNode: string | null
  replicas: Array<{
    name: string
    host?: string
    state: string
    lagBytes: number
  }>
  members: PatroniMemberStatus[]
  healthy: boolean
  error?: string
}

export interface ClusterStorageStatus {
  backend: string
  shared: boolean
  healthy: boolean
  path: string
  fsType?: string
  freeBytes?: number
  totalBytes?: number
  nfsVersion?: string
  fileLockingOk?: boolean
  warning?: string
  detail: string
}

export interface ClusterHealthStatus {
  clusterMode: ClusterMode
  isLeader: boolean
  vip: ClusterVipStatus
  quorum: ClusterQuorumStatus
  database: ClusterDatabaseStatus
  storage: ClusterStorageStatus
  checkedAt: string
}

export interface HttpFetchResponse {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}

export type HealthFetchFn = (
  url: string,
  init?: { signal?: AbortSignal, headers?: Record<string, string> }
) => Promise<HttpFetchResponse>

export interface ClusterHealthOptions {
  clusterMode?: string
  nodeName?: string
  vipAddress?: string
  patroniUrls?: string[]
  patroniUser?: string
  patroniPassword?: string
  etcdEndpoints?: string[]
  keepalivedStateFile?: string
  storageProviderKind?: string
  diskDir?: string
  timeoutMs?: number
  leaderElection?: Pick<LeaderElectionService, 'isLeader'>
  storageProvider?: SharedMountStorageProvider
  fetchFn?: HealthFetchFn
  getNetworkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
  readTextFile?: (filePath: string) => Promise<string>
}

const DEFAULT_HTTP_TIMEOUT_MS = 2500

function parseCsvEnv (value: string | undefined): string[] {
  if (!value) return []
  return value.split(',').map(s => s.trim()).filter(Boolean)
}

function normalizeUrl (url: string): string {
  return url.replace(/\/+$/, '')
}

function resolveStorageKind (override?: string): string {
  if (override && override.trim()) {
    return override.trim().toLowerCase()
  }
  const canonical = storageKindFromEnv()
  if (canonical !== 'local') {
    return canonical
  }
  // Support legacy/compose alias INFINIBAY_STORAGE_PROVIDER when INFINIBAY_STORAGE_BACKEND is unset
  const alias = (process.env.INFINIBAY_STORAGE_PROVIDER ?? '').trim().toLowerCase()
  if (alias === 'shared-mount' || alias === 'ceph' || alias === 'local') {
    return alias
  }
  return canonical
}

/**
 * Aggregates Control Plane HA health from:
 * - Patroni HTTP API (`:8008/cluster`, with optional HTTP Basic Auth via
 *   `PATRONI_RESTAPI_USER` / `PATRONI_RESTAPI_PASSWORD`) for PostgreSQL primary/replicas/lag
 * - etcd endpoints (`/health`) for quorum health (e.g. 3/3 healthy, 2/3 degraded, 1/3 no_quorum)
 * - Keepalived / local network interfaces for VIP ownership
 * - SharedMountStorageProvider for NFSv4 / shared storage capacity & locking health
 *
 * When `INFINIBAY_CLUSTER_MODE !== 'ha'`, returns a clean single-node status immediately
 * with zero external HTTP probes.
 */
export class ClusterHealthService {
  private readonly clusterMode: ClusterMode
  private readonly nodeName: string
  private readonly vipAddress: string | null
  private readonly patroniUrls: string[]
  private readonly patroniUser: string | null
  private readonly patroniPassword: string | null
  private readonly etcdEndpoints: string[]
  private readonly keepalivedStateFile: string | null
  private readonly storageProviderKind: string
  private readonly diskDir: string
  private readonly timeoutMs: number
  private readonly leaderElection: Pick<LeaderElectionService, 'isLeader'>
  private readonly storageProvider: SharedMountStorageProvider
  private readonly fetchFn: HealthFetchFn
  private readonly getNetworkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
  private readonly readTextFile: (filePath: string) => Promise<string>

  constructor (opts: ClusterHealthOptions = {}) {
    const rawMode = (opts.clusterMode ?? process.env.INFINIBAY_CLUSTER_MODE ?? 'single').toLowerCase()
    this.clusterMode = rawMode === 'ha' ? 'ha' : 'single'
    this.nodeName = opts.nodeName ?? process.env.INFINIBAY_NODE_NAME ?? os.hostname()
    this.vipAddress = (opts.vipAddress ?? process.env.INFINIBAY_VIP ?? '').trim() || null

    const envPatroniUrls = parseCsvEnv(process.env.INFINIBAY_PATRONI_URLS)
    const singlePatroniUrl = (process.env.INFINIBAY_PATRONI_URL ?? '').trim()
    this.patroniUrls = opts.patroniUrls ?? (
      envPatroniUrls.length > 0
        ? envPatroniUrls
        : [singlePatroniUrl || 'http://patroni:8008']
    )
    this.patroniUser = (opts.patroniUser ?? process.env.PATRONI_RESTAPI_USER ?? '').trim() || null
    this.patroniPassword = (opts.patroniPassword ?? process.env.PATRONI_RESTAPI_PASSWORD ?? '').trim() || null

    this.etcdEndpoints = opts.etcdEndpoints ?? parseCsvEnv(process.env.INFINIBAY_ETCD_ENDPOINTS)
    this.keepalivedStateFile = (opts.keepalivedStateFile ?? process.env.INFINIBAY_KEEPALIVED_STATE_FILE ?? '').trim() || null
    this.storageProviderKind = resolveStorageKind(opts.storageProviderKind)
    this.diskDir = opts.diskDir ??
      process.env.INFINIBAY_SHARED_STORAGE_PATH ??
      getCoreDiskDir('/var/lib/infinibay/disks')
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    this.leaderElection = opts.leaderElection ?? getLeaderElectionService()
    this.storageProvider = opts.storageProvider ?? new SharedMountStorageProvider()
    this.fetchFn = opts.fetchFn ?? (async (url, init) => {
      const res = await fetch(url, init)
      return { ok: res.ok, status: res.status, json: async () => await res.json() }
    })
    this.getNetworkInterfaces = opts.getNetworkInterfaces ?? (() => os.networkInterfaces())
    this.readTextFile = opts.readTextFile ?? (async (p: string) => await fsp.readFile(p, 'utf8'))
  }

  async getClusterHealth (): Promise<ClusterHealthStatus> {
    const checkedAt = new Date().toISOString()

    if (this.clusterMode !== 'ha') {
      const storage = await this.checkStorage()
      return {
        clusterMode: 'single',
        isLeader: true,
        vip: {
          address: null,
          ownerNode: this.nodeName,
          state: 'DISABLED'
        },
        quorum: {
          healthy: true,
          status: 'single',
          activeMembers: 1,
          totalMembers: 1,
          endpoints: []
        },
        database: {
          primaryNode: this.nodeName,
          replicas: [],
          members: [{ name: this.nodeName, role: 'leader', state: 'running', lagBytes: 0 }],
          healthy: true
        },
        storage,
        checkedAt
      }
    }

    const [quorum, database, vip, storage] = await Promise.all([
      this.checkEtcdQuorum(),
      this.checkPatroniCluster(),
      this.checkVipOwnership(),
      this.checkStorage()
    ])

    return {
      clusterMode: 'ha',
      isLeader: this.leaderElection.isLeader(),
      vip,
      quorum,
      database,
      storage,
      checkedAt
    }
  }

  private async checkEtcdQuorum (): Promise<ClusterQuorumStatus> {
    if (this.etcdEndpoints.length === 0) {
      return {
        healthy: false,
        status: 'no_quorum',
        activeMembers: 0,
        totalMembers: 0,
        endpoints: []
      }
    }

    const endpoints = await Promise.all(
      this.etcdEndpoints.map(async (rawEndpoint): Promise<EtcdEndpointHealth> => {
        const endpoint = normalizeUrl(rawEndpoint)
        try {
          const res = await this.fetchWithTimeout(`${endpoint}/health`)
          if (!res.ok) {
            return { endpoint, healthy: false, error: `HTTP ${res.status}` }
          }
          const data = await res.json() as { health?: string | boolean }
          const ok = data?.health === true || data?.health === 'true'
          return { endpoint, healthy: ok, ...(ok ? {} : { error: 'etcd reported unhealthy' }) }
        } catch (err) {
          return {
            endpoint,
            healthy: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      })
    )

    const totalMembers = endpoints.length
    const activeMembers = endpoints.filter(e => e.healthy).length
    const quorumSize = Math.floor(totalMembers / 2) + 1

    let status: QuorumState
    let healthy: boolean
    if (activeMembers === totalMembers) {
      status = 'healthy'
      healthy = true
    } else if (activeMembers >= quorumSize) {
      status = 'degraded'
      healthy = true
    } else {
      status = 'no_quorum'
      healthy = false
    }

    return {
      healthy,
      status,
      activeMembers,
      totalMembers,
      endpoints
    }
  }

  private patroniAuthHeaders (): Record<string, string> | undefined {
    if (!this.patroniUser || !this.patroniPassword) {
      return undefined
    }
    const token = Buffer.from(`${this.patroniUser}:${this.patroniPassword}`, 'utf8').toString('base64')
    return { Authorization: `Basic ${token}` }
  }

  private async checkPatroniCluster (): Promise<ClusterDatabaseStatus> {
    let lastError = 'No Patroni URLs configured'
    const headers = this.patroniAuthHeaders()

    for (const rawUrl of this.patroniUrls) {
      const baseUrl = normalizeUrl(rawUrl)
      try {
        const res = await this.fetchWithTimeout(`${baseUrl}/cluster`, headers)
        if (!res.ok) {
          lastError = `Patroni ${baseUrl} returned HTTP ${res.status}`
          continue
        }
        const payload = await res.json() as {
          members?: Array<{
            name?: string
            role?: string
            state?: string
            host?: string
            lag?: number | string
          }>
        }

        const rawMembers = Array.isArray(payload?.members) ? payload.members : []
        const members: PatroniMemberStatus[] = rawMembers.map(m => ({
          name: String(m.name ?? 'unknown'),
          role: String(m.role ?? 'unknown'),
          state: String(m.state ?? 'unknown'),
          ...(m.host ? { host: String(m.host) } : {}),
          lagBytes: typeof m.lag === 'number' && Number.isFinite(m.lag) ? m.lag : 0
        }))

        const primary = members.find(m => m.role === 'leader' || m.role === 'master')
        const replicas = members
          .filter(m => m.role !== 'leader' && m.role !== 'master')
          .map(m => ({
            name: m.name,
            ...(m.host ? { host: m.host } : {}),
            state: m.state,
            lagBytes: m.lagBytes
          }))

        const healthy = Boolean(primary && (primary.state === 'running' || primary.state === 'streaming'))
        return {
          primaryNode: primary?.name ?? null,
          replicas,
          members,
          healthy
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
    }

    return {
      primaryNode: null,
      replicas: [],
      members: [],
      healthy: false,
      error: lastError
    }
  }

  private async checkVipOwnership (): Promise<ClusterVipStatus> {
    if (!this.vipAddress) {
      return { address: null, ownerNode: null, state: 'DISABLED' }
    }

    // 1. Check local network interfaces for the floating VIP address.
    try {
      const ifaces = this.getNetworkInterfaces()
      for (const addrs of Object.values(ifaces)) {
        if (!addrs) continue
        if (addrs.some(a => a.address === this.vipAddress)) {
          return {
            address: this.vipAddress,
            ownerNode: this.nodeName,
            state: 'MASTER'
          }
        }
      }
    } catch {
      // fall through to state file check
    }

    // 2. Check optional Keepalived notify state file (e.g. /var/run/keepalived/infinibay.state).
    if (this.keepalivedStateFile) {
      try {
        const raw = (await this.readTextFile(this.keepalivedStateFile)).trim().toUpperCase()
        if (raw === 'MASTER') {
          return { address: this.vipAddress, ownerNode: this.nodeName, state: 'MASTER' }
        }
        if (raw === 'BACKUP') {
          return { address: this.vipAddress, ownerNode: null, state: 'BACKUP' }
        }
        if (raw === 'FAULT') {
          return { address: this.vipAddress, ownerNode: null, state: 'FAULT' }
        }
      } catch {
        // state file absent or unreadable
      }
    }

    return {
      address: this.vipAddress,
      ownerNode: null,
      state: 'BACKUP'
    }
  }

  private async checkStorage (): Promise<ClusterStorageStatus> {
    const isShared = this.storageProviderKind === 'shared-mount'
    const cap = isShared
      ? await this.storageProvider.getCapacity(this.diskDir)
      : await this.storageProvider.getLocalCapacity(this.diskDir)

    return {
      backend: this.storageProviderKind,
      shared: isShared,
      healthy: cap.healthy,
      path: cap.path,
      fsType: cap.fsType,
      freeBytes: cap.freeBytes,
      totalBytes: cap.totalBytes,
      nfsVersion: cap.nfsVersion,
      fileLockingOk: cap.fileLockingOk,
      warning: cap.warning,
      detail: cap.detail
    }
  }

  private async fetchWithTimeout (url: string, headers?: Record<string, string>): Promise<HttpFetchResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      return await this.fetchFn(url, { signal: controller.signal, ...(headers ? { headers } : {}) })
    } finally {
      clearTimeout(timer)
    }
  }
}

let singleton: ClusterHealthService | null = null

export function getClusterHealthService (): ClusterHealthService {
  if (!singleton) {
    singleton = new ClusterHealthService()
  }
  return singleton
}

export function resetClusterHealthServiceForTests (): void {
  singleton = null
}
