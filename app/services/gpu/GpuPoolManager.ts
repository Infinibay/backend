import * as fs from 'fs'
import * as path from 'path'
import { execFileSync } from 'child_process'
import { PrismaClient } from '@prisma/client'
import logger from '@main/logger'

export interface SharedGpuInfo {
  renderNode: string
  nodeName: string
  pciBus: string
  vendor: string
  model: string
  sharedReady: boolean
  vramTotalMb: number
  vramUsedMb: number
  vramUsableMb: number
  vramReservedMinMb: number
  vramAllocatedCurrentMb: number
  vramBurstFreeMb: number
  utilizationPercent: number
  activeVmCount: number
  maxSharedVms: number
}

export interface GpuPoolTelemetrySummary {
  enabled: boolean
  driDir: string
  maxVmsPerGpu: number
  totalGpus: number
  sharedReadyGpus: number
  totalVramMb: number
  usedVramMb: number
  totalUsableVramMb: number
  totalReservedMinVramMb: number
  totalBurstFreeVramMb: number
  totalActiveVms: number
  totalCapacityVms: number
  gpus: SharedGpuInfo[]
}

interface NvidiaSmiRow {
  pciBus: string
  name: string
  vramTotalMb: number
  vramUsedMb: number
  utilizationPercent: number
  vramUsableMb?: number
  vramReservedMinMb?: number
  vramAllocatedCurrentMb?: number
  vramBurstFreeMb?: number
}

const DEFAULT_DRI_DIR = '/dev/dri'
const DEFAULT_MAX_VMS_PER_GPU = 4
const DEFAULT_HOST_VRAM_RESERVE_MB = 1024

export const DEFAULT_VM_VRAM_MIN_MB = 2048
export const DEFAULT_VM_VRAM_MAX_MB = 8192
export const HOST_VRAM_RESERVE_MB = parseNonNegativeInt(
  process.env.INFINIGPU_HOST_VRAM_RESERVE_MB,
  DEFAULT_HOST_VRAM_RESERVE_MB
)

function parseNonNegativeInt (raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseOptionalFiniteNumber (raw: unknown): number | undefined {
  if (raw === null || raw === undefined) return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

function normalizePciBus (raw: string): string {
  const cleaned = raw.trim().toLowerCase()
  if (!cleaned) return ''
  // nvidia-smi often emits 8-digit domain (00000000:01:00.0) -> normalize to 4-digit (0000:01:00.0)
  const eightDigitMatch = cleaned.match(/^[0-9a-f]{4}([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])$/)
  if (eightDigitMatch) {
    return eightDigitMatch[1]
  }
  if (/^[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/.test(cleaned)) {
    return `0000:${cleaned}`
  }
  return cleaned
}

function parsePositiveInt (raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function readVendorFromSysfs (sysDeviceDir: string): string {
  try {
    const vendorId = fs.readFileSync(path.join(sysDeviceDir, 'vendor'), 'utf8').trim().toLowerCase()
    if (vendorId === '0x10de') return 'NVIDIA Corporation'
    if (vendorId === '0x1002') return 'Advanced Micro Devices, Inc. [AMD/ATI]'
    if (vendorId === '0x8086') return 'Intel Corporation'
    return vendorId || 'Unknown'
  } catch {
    return 'Unknown'
  }
}

/**
 * Fallback telemetry reader for AMD GPUs via Linux sysfs (`amdgpu` driver)
 * when neither `infinigpu-host` daemon metrics nor `nvidia-smi` are present.
 */
function readAmdSysfsMetrics (sysDeviceDir: string, pciBus: string): NvidiaSmiRow | null {
  try {
    const totalBytes = Number(fs.readFileSync(path.join(sysDeviceDir, 'mem_info_vram_total'), 'utf8').trim())
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null

    let usedBytes = 0
    try {
      const parsedUsed = Number(fs.readFileSync(path.join(sysDeviceDir, 'mem_info_vram_used'), 'utf8').trim())
      if (Number.isFinite(parsedUsed) && parsedUsed >= 0) usedBytes = parsedUsed
    } catch { /* optional sysfs counter */ }

    let utilizationPercent = 0
    try {
      const parsedBusy = Number(fs.readFileSync(path.join(sysDeviceDir, 'gpu_busy_percent'), 'utf8').trim())
      if (Number.isFinite(parsedBusy) && parsedBusy >= 0) utilizationPercent = parsedBusy
    } catch { /* optional sysfs counter */ }

    return {
      pciBus,
      name: 'AMD Radeon GPU',
      vramTotalMb: Math.round(totalBytes / (1024 * 1024)),
      vramUsedMb: Math.round(usedBytes / (1024 * 1024)),
      utilizationPercent
    }
  } catch {
    return null
  }
}

export class GpuPoolManager {
  private readonly prisma?: PrismaClient
  private readonly debug = logger.child({ module: 'gpu-pool-manager' })

  constructor (prisma?: PrismaClient) {
    this.prisma = prisma
  }

  isEnabled (): boolean {
    return (process.env.INFINIGPU_ENABLED ?? 'false').toLowerCase() === 'true'
  }

  getDriDir (): string {
    return process.env.INFINIGPU_DRI_DIR?.trim() || DEFAULT_DRI_DIR
  }

  getMaxVmsPerGpu (): number {
    return parsePositiveInt(process.env.INFINIGPU_MAX_VMS_PER_GPU, DEFAULT_MAX_VMS_PER_GPU)
  }

  getHostVramReserveMb (): number {
    return parseNonNegativeInt(process.env.INFINIGPU_HOST_VRAM_RESERVE_MB, DEFAULT_HOST_VRAM_RESERVE_MB)
  }

  /**
   * Queries `nvidia-smi` for live VRAM and GPU utilization metrics.
   * Fails gracefully (returns empty map) when `nvidia-smi` is absent or fails.
   */
  private queryNvidiaSmi (): Map<string, NvidiaSmiRow> {
    const map = new Map<string, NvidiaSmiRow>()
    try {
      const stdout = execFileSync(
        'nvidia-smi',
        [
          '--query-gpu=pci.bus_id,name,memory.total,memory.used,utilization.gpu',
          '--format=csv,noheader,nounits'
        ],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
      )

      for (const line of stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const parts = trimmed.split(',').map((s) => s.trim())
        if (parts.length < 5) continue
        const pciBus = normalizePciBus(parts[0])
        if (!pciBus) continue
        map.set(pciBus, {
          pciBus,
          name: parts[1] || 'NVIDIA GPU',
          vramTotalMb: Number.parseFloat(parts[2]) || 0,
          vramUsedMb: Number.parseFloat(parts[3]) || 0,
          utilizationPercent: Number.parseFloat(parts[4]) || 0
        })
      }
    } catch {
      // Expected in containers without NVIDIA drivers/runtime or non-NVIDIA hosts
    }
    return map
  }

  /**
   * Resolves the PCI bus address for a DRM render node (e.g. 'renderD128')
   * via `/sys/class/drm/<node>/device`.
   */
  private resolvePciBusForRenderNode (nodeName: string): { pciBus: string, sysDeviceDir: string | null } {
    const deviceLink = `/sys/class/drm/${nodeName}/device`
    try {
      const target = fs.readlinkSync(deviceLink)
      const resolved = path.resolve(path.dirname(deviceLink), target)
      const base = path.basename(resolved)
      return { pciBus: normalizePciBus(base), sysDeviceDir: resolved }
    } catch {
      return { pciBus: '', sysDeviceDir: null }
    }
  }

  /**
   * Counts active VMs and sums reserved minimum VRAM per `gpuRenderNode`
   * from Prisma `MachineConfiguration`.
   */
  private async getActiveVmStatsByRenderNode (): Promise<Map<string, { count: number, reservedMinMb: number }>> {
    const stats = new Map<string, { count: number, reservedMinMb: number }>()
    if (!this.prisma) return stats

    try {
      const configs = await this.prisma.machineConfiguration.findMany({
        where: {
          gpuMode: 'shared',
          gpuRenderNode: { not: null }
        },
        select: {
          gpuRenderNode: true,
          gpuVramMinMb: true,
          machine: { select: { status: true } }
        }
      })

      for (const cfg of configs) {
        if (!cfg.gpuRenderNode) continue
        const status = (cfg.machine?.status ?? '').toLowerCase()
        // Only count actively running/starting VMs as active shared GPU slots
        if (status !== 'running' && status !== 'starting' && status !== 'provisioning' && status !== 'moving') {
          continue
        }
        const prev = stats.get(cfg.gpuRenderNode) ?? { count: 0, reservedMinMb: 0 }
        const minMb =
          typeof cfg.gpuVramMinMb === 'number' && Number.isFinite(cfg.gpuVramMinMb) && cfg.gpuVramMinMb > 0
            ? cfg.gpuVramMinMb
            : DEFAULT_VM_VRAM_MIN_MB
        stats.set(cfg.gpuRenderNode, {
          count: prev.count + 1,
          reservedMinMb: prev.reservedMinMb + minMb
        })
      }
    } catch (error) {
      this.debug.warn(`Failed to query active shared GPU VM stats: ${error instanceof Error ? error.message : String(error)}`)
    }
    return stats
  }

  /**
   * Optionally fetches live GPU telemetry from the host `infinigpu-host` daemon
   * (`INFINIGPU_HOST_HTTP_URL`, e.g. `http://host.docker.internal:9444`).
   * Fails gracefully when the daemon is not running or unreachable.
   */
  private async queryHostDaemonTelemetry (): Promise<Map<string, NvidiaSmiRow>> {
    const map = new Map<string, NvidiaSmiRow>()
    const baseUrl = process.env.INFINIGPU_HOST_HTTP_URL?.trim()
    if (!baseUrl) return map
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 1500)
      const secret = process.env.INFINIGPU_SESSION_SECRET || process.env.TOKENKEY || ''
      const headers: Record<string, string> = {}
      if (secret) {
        headers['X-InfiniGPU-Secret'] = secret
      }
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/telemetry`, {
        headers,
        signal: controller.signal
      })
      clearTimeout(timer)
      if (!res.ok) return map
      const data = await res.json() as {
        gpus?: Array<{
          pci_bus?: string
          render_node?: string
          name?: string
          vram_total_mb?: number
          vram_used_mb?: number
          vram_usable_mb?: number
          vram_reserved_min_mb?: number
          vram_allocated_current_mb?: number
          vram_burst_free_mb?: number
          utilization_pct?: number
        }>
      }
      for (const g of data.gpus ?? []) {
        const pciBus = normalizePciBus(g.pci_bus ?? '')
        const key = pciBus || (g.render_node ?? '')
        if (!key) continue
        map.set(key, {
          pciBus,
          name: g.name || 'InfiniGPU Device',
          vramTotalMb: Number(g.vram_total_mb) || 0,
          vramUsedMb: Number(g.vram_used_mb) || 0,
          utilizationPercent: Number(g.utilization_pct) || 0,
          vramUsableMb: parseOptionalFiniteNumber(g.vram_usable_mb),
          vramReservedMinMb: parseOptionalFiniteNumber(g.vram_reserved_min_mb),
          vramAllocatedCurrentMb: parseOptionalFiniteNumber(g.vram_allocated_current_mb),
          vramBurstFreeMb: parseOptionalFiniteNumber(g.vram_burst_free_mb)
        })
      }
    } catch {
      // Host daemon optional; gracefully fall back to local nvidia-smi / sysfs
    }
    return map
  }

  /**
   * Enumerates `/dev/dri/renderD*` nodes and enriches them with PCI bus,
   * live VRAM/utilization telemetry, elastic VRAM budgets, and active VM counts.
   */
  async listSharedGpus (): Promise<SharedGpuInfo[]> {
    const driDir = this.getDriDir()
    const fallbackMaxSharedVms = this.getMaxVmsPerGpu()
    const hostReserveMb = this.getHostVramReserveMb()
    const enabled = this.isEnabled()

    let entries: string[] = []
    try {
      if (fs.existsSync(driDir)) {
        entries = fs.readdirSync(driDir)
          .filter((name) => /^renderD\d+$/.test(name))
          .sort()
      }
    } catch (error) {
      this.debug.warn(`Unable to enumerate DRI directory '${driDir}': ${error instanceof Error ? error.message : String(error)}`)
      return []
    }

    if (entries.length === 0) {
      return []
    }

    const [daemonMetrics, nvidiaMetrics, vmStats] = await Promise.all([
      this.queryHostDaemonTelemetry(),
      Promise.resolve(this.queryNvidiaSmi()),
      this.getActiveVmStatsByRenderNode()
    ])

    const gpus: SharedGpuInfo[] = []
    for (const nodeName of entries) {
      const renderNode = path.join(driDir, nodeName)
      const { pciBus, sysDeviceDir } = this.resolvePciBusForRenderNode(nodeName)
      const daemonHit = (pciBus ? daemonMetrics.get(pciBus) : undefined) ?? daemonMetrics.get(renderNode)
      const nvidiaHit = pciBus ? nvidiaMetrics.get(pciBus) : undefined
      const amdSysfsHit = (!daemonHit && !nvidiaHit && sysDeviceDir)
        ? readAmdSysfsMetrics(sysDeviceDir, pciBus)
        : null
      const nv = daemonHit ?? nvidiaHit ?? amdSysfsHit ?? undefined
      const pciVendor = sysDeviceDir ? readVendorFromSysfs(sysDeviceDir) : 'Unknown'
      const matchedNvidiaSmi = pciBus ? nvidiaMetrics.has(pciBus) : false
      const modelLower = (nv?.name ?? '').toLowerCase()
      const inferredVendor =
        modelLower.includes('nvidia') || modelLower.includes('geforce') || modelLower.includes('rtx') || modelLower.includes('quadro') || modelLower.includes('tesla')
          ? 'NVIDIA Corporation'
          : (modelLower.includes('amd') || modelLower.includes('radeon')
              ? 'Advanced Micro Devices, Inc.'
              : (modelLower.includes('intel') || modelLower.includes('arc ') || modelLower.includes('uhd') || modelLower.includes('iris')
                  ? 'Intel Corporation'
                  : 'Unknown'))
      const vendor = pciVendor !== 'Unknown'
        ? pciVendor
        : (inferredVendor !== 'Unknown'
            ? inferredVendor
            : (matchedNvidiaSmi ? 'NVIDIA Corporation' : 'Unknown'))
      const model = nv?.name ?? `DRM Render Node (${nodeName})`
      const stats = vmStats.get(renderNode)
      const activeVmCount = stats?.count ?? 0

      const vramTotalMb = nv?.vramTotalMb ?? 0
      const vramUsedMb = nv?.vramUsedMb ?? 0
      const vramUsableMb = nv?.vramUsableMb !== undefined
        ? Math.max(0, nv.vramUsableMb)
        : Math.max(0, vramTotalMb - hostReserveMb)
      const vramReservedMinMb = this.prisma
        ? (stats?.reservedMinMb ?? 0)
        : (nv?.vramReservedMinMb ?? stats?.reservedMinMb ?? 0)
      const vramAllocatedCurrentMb = nv?.vramAllocatedCurrentMb !== undefined
        ? Math.max(0, nv.vramAllocatedCurrentMb)
        : Math.max(vramReservedMinMb, vramUsedMb)
      const vramBurstFreeMb = nv?.vramBurstFreeMb !== undefined && nv?.vramAllocatedCurrentMb !== undefined
        ? Math.max(0, nv.vramBurstFreeMb)
        : Math.max(0, vramUsableMb - vramAllocatedCurrentMb)
      const maxSharedVms = vramUsableMb > 0
        ? Math.max(1, Math.floor(vramUsableMb / DEFAULT_VM_VRAM_MIN_MB))
        : (vramTotalMb === 0 ? fallbackMaxSharedVms : 0)

      gpus.push({
        renderNode,
        nodeName,
        pciBus,
        vendor,
        model,
        sharedReady: enabled && fs.existsSync(renderNode),
        vramTotalMb,
        vramUsedMb,
        vramUsableMb,
        vramReservedMinMb,
        vramAllocatedCurrentMb,
        vramBurstFreeMb,
        utilizationPercent: nv?.utilizationPercent ?? 0,
        activeVmCount,
        maxSharedVms
      })
    }

    return gpus
  }

  /**
   * Returns aggregated GPU pool telemetry for `/overview`, `/infrastructure`,
   * and `GET /infinigpu/health`.
   */
  async getGpuTelemetry (): Promise<GpuPoolTelemetrySummary> {
    const gpus = await this.listSharedGpus()
    const totalVramMb = gpus.reduce((sum, g) => sum + g.vramTotalMb, 0)
    const usedVramMb = gpus.reduce((sum, g) => sum + g.vramUsedMb, 0)
    const totalUsableVramMb = gpus.reduce((sum, g) => sum + g.vramUsableMb, 0)
    const totalReservedMinVramMb = gpus.reduce((sum, g) => sum + g.vramReservedMinMb, 0)
    const totalBurstFreeVramMb = gpus.reduce((sum, g) => sum + g.vramBurstFreeMb, 0)
    const totalActiveVms = gpus.reduce((sum, g) => sum + g.activeVmCount, 0)
    const sharedReadyGpus = gpus.filter((g) => g.sharedReady).length
    const totalCapacityVms = gpus.reduce((sum, g) => sum + (g.sharedReady ? g.maxSharedVms : 0), 0)

    return {
      enabled: this.isEnabled(),
      driDir: this.getDriDir(),
      maxVmsPerGpu: this.getMaxVmsPerGpu(),
      totalGpus: gpus.length,
      sharedReadyGpus,
      totalVramMb,
      usedVramMb,
      totalUsableVramMb,
      totalReservedMinVramMb,
      totalBurstFreeVramMb,
      totalActiveVms,
      totalCapacityVms,
      gpus
    }
  }

  /**
   * Allocates a shared GPU render node using least-loaded elastic VRAM scheduling.
   *
   * Returns `null` when InfiniGPU is disabled, no render nodes exist, or no
   * GPU can satisfy the requested minimum VRAM reservation — allowing callers
   * to fall back cleanly to SPICE.
   */
  async allocateRenderNode (
    preferredRenderNode?: string | null,
    requestedMinVramMb: number = DEFAULT_VM_VRAM_MIN_MB
  ): Promise<string | null> {
    if (!this.isEnabled()) {
      return null
    }

    const minVramMb =
      Number.isFinite(requestedMinVramMb) && requestedMinVramMb > 0
        ? requestedMinVramMb
        : DEFAULT_VM_VRAM_MIN_MB

    const gpus = await this.listSharedGpus()
    const eligible = gpus.filter((g) =>
      g.sharedReady && (
        (g.vramUsableMb === 0 && g.activeVmCount < g.maxSharedVms) ||
        (g.vramUsableMb > 0 && g.vramReservedMinMb + minVramMb <= g.vramUsableMb)
      )
    )
    if (eligible.length === 0) {
      return null
    }

    const preferred = preferredRenderNode?.trim()
    if (preferred) {
      const exact = eligible.find((g) => g.renderNode === preferred || g.pciBus === normalizePciBus(preferred))
      if (exact) {
        return exact.renderNode
      }
    }

    // Least-loaded scheduling: prioritize GPUs with known usable VRAM (vramUsableMb > 0,
    // e.g. active dGPUs) ahead of unknown/0-VRAM nodes (e.g. hidden iGPUs on hybrid hosts),
    // then lowest reserved-min VRAM ratio, fewest active VMs, lowest utilization, lowest VRAM used.
    eligible.sort((a, b) => {
      const knownVramA = a.vramUsableMb > 0 ? 0 : 1
      const knownVramB = b.vramUsableMb > 0 ? 0 : 1
      if (knownVramA !== knownVramB) return knownVramA - knownVramB

      const ratioA = a.vramReservedMinMb / Math.max(1, a.vramUsableMb)
      const ratioB = b.vramReservedMinMb / Math.max(1, b.vramUsableMb)
      if (ratioA !== ratioB) return ratioA - ratioB
      if (a.activeVmCount !== b.activeVmCount) return a.activeVmCount - b.activeVmCount
      if (a.utilizationPercent !== b.utilizationPercent) return a.utilizationPercent - b.utilizationPercent
      return a.vramUsedMb - b.vramUsedMb
    })

    return eligible[0].renderNode
  }
}
