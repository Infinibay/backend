import logger from '@main/logger'
import {
  Machine,
  MachineConfiguration,
  ApplicationUsage,
  VMHealthSnapshot,
  SystemMetrics,
  ProcessSnapshot,
  PortUsage,
  RecommendationType
} from '@prisma/client'
import type { GpuPoolTelemetrySummary } from '../gpu/GpuPoolManager'

export interface AppUpdateInfo {
  name: string | undefined
  currentVersion: string | undefined
  availableVersion: string | undefined
  isSecurityUpdate: boolean
}

export interface ThreatTimelineInfo {
  name: string | null
  detectionTime: string | null
  status: string | null
  severity: string | number | null
}

export interface RecommendationData {
  [key: string]: unknown
}

export interface ProcessData {
  name?: string
  processName?: string
  executablePath?: string
  path?: string
  cpuPercent?: string | number
  cpu?: string | number
  memoryKB?: string | number
  memory?: string | number
  pid?: string | number
  processId?: string | number
  sampleCount?: number
  maxCpu?: number
  maxMemory?: number
}

export interface DiskUsageData {
  used?: number
  usedGB?: number
  used_gb?: number
  total?: number
  totalGB?: number
  total_gb?: number
  available_gb?: number
  usage_percent?: number
  mount_point?: string
}

export interface DiskSpaceInfo {
  diskUsage?: Record<string, DiskUsageData>
  [key: string]: unknown
}

export interface RecommendationResult {
  type: RecommendationType
  text: string
  actionText: string
  data?: RecommendationData
}

export interface RecommendationContext {
  vmId: string
  latestSnapshot?: VMHealthSnapshot | null
  historicalMetrics: SystemMetrics[]
  recentProcessSnapshots: ProcessSnapshot[]
  portUsage: PortUsage[]
  machineConfig: Machine | null
  machineConfiguration?: MachineConfiguration | null
  applicationUsage?: ApplicationUsage[]
  gpuTelemetry?: GpuPoolTelemetrySummary | null
  hasActiveConsoleSession?: boolean
}

const PSEUDO_MOUNT_PREFIXES = ['/proc', '/sys', '/dev', '/run', '/snap', '/boot/efi']

function isPseudoMount (mountPoint: string): boolean {
  const m = mountPoint.trim().toLowerCase()
  if (!m) return false
  return PSEUDO_MOUNT_PREFIXES.some(prefix => m === prefix || m.startsWith(`${prefix}/`))
}

function toFiniteNumber (value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

export abstract class RecommendationChecker {
  abstract analyze(context: RecommendationContext): Promise<RecommendationResult[]>
  abstract getName(): string
  abstract getCategory(): string

  isApplicable (context: RecommendationContext): boolean {
    return true
  }

  protected parseAndCalculateDaysSince (dateString: string | null | undefined): { isValid: true; date: Date; daysSince: number } | { isValid: false; date: null; daysSince: null } {
    if (!dateString) {
      return { isValid: false, date: null, daysSince: null }
    }

    try {
      const parsedDate = new Date(dateString)

      if (isNaN(parsedDate.getTime())) {
        return { isValid: false, date: null, daysSince: null }
      }

      const nowUtc = new Date()
      const parsedUtc = new Date(parsedDate.getTime())

      const nowUtcMidnight = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate())
      const parsedUtcMidnight = Date.UTC(parsedUtc.getUTCFullYear(), parsedUtc.getUTCMonth(), parsedUtc.getUTCDate())

      const daysSince = Math.floor((nowUtcMidnight - parsedUtcMidnight) / (1000 * 60 * 60 * 24))

      return { isValid: true, date: parsedDate, daysSince }
    } catch (error) {
      logger.warn('VMRecommendationService: Failed to parse date string:', dateString, error)
      return { isValid: false, date: null, daysSince: null }
    }
  }

  protected extractDiskSpaceData (context: RecommendationContext): Record<string, DiskUsageData> | null {
    if (context.latestSnapshot?.diskSpaceInfo) {
      try {
        const raw = typeof context.latestSnapshot.diskSpaceInfo === 'string'
          ? JSON.parse(context.latestSnapshot.diskSpaceInfo)
          : context.latestSnapshot.diskSpaceInfo

        if (raw && typeof raw === 'object') {
          const parsed = this.parseDiskFormats(raw as Record<string, unknown> | unknown[])
          if (parsed) return parsed
        }
      } catch (error) {
        logger.warn('Failed to parse diskSpaceInfo:', error)
      }
    }

    // Fallback: use latest live SystemMetrics.diskUsageStats when the health snapshot
    // has no diskSpaceInfo or only an empty/unparsed check payload.
    if (Array.isArray(context.historicalMetrics) && context.historicalMetrics.length > 0) {
      for (let i = context.historicalMetrics.length - 1; i >= 0; i--) {
        const stats = context.historicalMetrics[i]?.diskUsageStats
        if (stats && typeof stats === 'object') {
          try {
            const raw = typeof stats === 'string' ? JSON.parse(stats) : stats
            if (raw && typeof raw === 'object') {
              const parsed = this.parseDiskFormats(raw as Record<string, unknown> | unknown[])
              if (parsed) return parsed
            }
          } catch {
            // Try older metric row
          }
        }
      }
    }

    logger.debug('VM Recommendations: No disk space data available for analysis')
    return null
  }

  private parseDiskArray (entries: unknown[]): Record<string, DiskUsageData> | null {
    const result: Record<string, DiskUsageData> = {}
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const d = entry as Record<string, unknown>
      const mountPoint = String(
        d.mount_point ?? d.mountPoint ?? d.drive ?? d.drive_letter ?? d.driveLetter ?? '/'
      ).trim() || '/'

      if (isPseudoMount(mountPoint)) continue

      const totalGb = toFiniteNumber(d.total_gb ?? d.totalGB ?? d.total)
      if (totalGb === null || totalGb <= 0) continue

      const freeGb = toFiniteNumber(d.available_gb ?? d.availableGB ?? d.free_gb ?? d.freeGB ?? d.free)
      let usedGb = toFiniteNumber(d.used_gb ?? d.usedGB ?? d.used)
      if (usedGb === null && freeGb !== null) {
        usedGb = Math.max(0, totalGb - freeGb)
      }
      if (usedGb === null || usedGb < 0) continue

      const availableGb = freeGb !== null ? Math.max(0, freeGb) : Math.max(0, totalGb - usedGb)
      const explicitPct = toFiniteNumber(d.usage_percent ?? d.used_percent ?? d.usedPercent)
      const usagePercent = explicitPct !== null ? explicitPct : (totalGb > 0 ? (usedGb / totalGb) * 100 : 0)

      result[mountPoint] = {
        used_gb: usedGb,
        total_gb: totalGb,
        available_gb: availableGb,
        usage_percent: usagePercent,
        mount_point: mountPoint
      }
    }
    return Object.keys(result).length > 0 ? result : null
  }

  private parseDiskFormats (data: Record<string, unknown> | unknown[]): Record<string, DiskUsageData> | null {
    // Format 0: Direct array (e.g. SystemMetrics.diskUsageStats)
    if (Array.isArray(data)) {
      return this.parseDiskArray(data)
    }

    // Format 1: AutoCheckEngine CheckResult
    // { check_name: "disk_space", details: { drive: "/", free_gb: 5, total_gb: 100, usage_percent: 95 } }
    // Also handles nested details.drives / details.disks arrays.
    if (data.check_name === 'disk_space' && data.details && typeof data.details === 'object') {
      const details = data.details as Record<string, unknown>

      if (Array.isArray(details.drives)) {
        const parsed = this.parseDiskArray(details.drives)
        if (parsed) return parsed
      }
      if (Array.isArray(details.disks)) {
        const parsed = this.parseDiskArray(details.disks)
        if (parsed) return parsed
      }

      const drive = String(details.drive ?? details.mount_point ?? '/').trim() || '/'
      const totalGb = toFiniteNumber(details.total_gb ?? details.totalGB ?? details.total)
      if (totalGb !== null && totalGb > 0) {
        const freeGb = toFiniteNumber(details.free_gb ?? details.available_gb ?? details.freeGB ?? details.availableGB)
        const explicitUsed = toFiniteNumber(details.used_gb ?? details.usedGB ?? details.used)
        const usedGb = explicitUsed !== null
          ? Math.max(0, explicitUsed)
          : freeGb !== null
            ? Math.max(0, totalGb - freeGb)
            : null

        if (usedGb !== null) {
          const availableGb = freeGb !== null ? Math.max(0, freeGb) : Math.max(0, totalGb - usedGb)
          return {
            [drive]: {
              used_gb: usedGb,
              total_gb: totalGb,
              available_gb: availableGb,
              usage_percent: toFiniteNumber(details.usage_percent ?? details.used_percent) ?? ((usedGb / totalGb) * 100),
              mount_point: drive
            }
          }
        }
      }
      // Do not fabricate a 0/0 entry when check_name === 'disk_space' has empty or unparsed details
      return null
    }

    // Format 2a: system_operations disk check
    // { status: "ok", disks: [{ mount_point: "/", total_gb: 100, used_gb: 45, available_gb: 55, usage_percent: 45 }] }
    if (Array.isArray(data.disks)) {
      const parsed = this.parseDiskArray(data.disks)
      if (parsed) return parsed
    }

    // Format 2b: CheckDiskSpace / AutoCheckResolver format
    // { drives: [{ drive: "C:", total_gb: 100, used_gb: 45, free_gb: 55, used_percent: 45 }] }
    if (Array.isArray(data.drives)) {
      const parsed = this.parseDiskArray(data.drives)
      if (parsed) return parsed
    }

    // Format 3: Legacy { diskUsage: { "C:": { used, total } } }
    const diskSpaceData = data as DiskSpaceInfo
    if (diskSpaceData.diskUsage && typeof diskSpaceData.diskUsage === 'object') {
      return diskSpaceData.diskUsage
    }

    // Format 4: Direct keyed data { "C:": { used, total } } or { "/": { used_gb, total_gb } }
    if (this.looksLikeDiskUsageData(data)) {
      return data as Record<string, DiskUsageData>
    }

    return null
  }

  protected looksLikeDiskUsageData (data: Record<string, unknown>): boolean {
    if (!data || typeof data !== 'object') return false

    for (const [, value] of Object.entries(data)) {
      if (typeof value === 'object' && value !== null) {
        const usage = value as Record<string, unknown>
        if ((usage.used !== undefined || usage.usedGB !== undefined || usage.used_gb !== undefined) &&
            (usage.total !== undefined || usage.totalGB !== undefined || usage.total_gb !== undefined)) {
          return true
        }
      }
    }
    return false
  }
}
