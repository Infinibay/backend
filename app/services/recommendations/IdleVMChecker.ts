import logger from '@main/logger'
import { RecommendationChecker, RecommendationContext, RecommendationResult } from './BaseRecommendationChecker'

/**
 * IdleVMChecker - Detects running VMs that have been idle for an extended period
 * (low CPU, low disk I/O, low network I/O, and no active console session)
 * and recommends suspending them to reclaim host RAM and CPU capacity.
 */
export class IdleVMChecker extends RecommendationChecker {
  getName (): string { return 'IdleVMChecker' }
  getCategory (): string { return 'Resource Optimization' }

  isApplicable (context: RecommendationContext): boolean {
    if (!context.machineConfig) return false
    if (context.machineConfig.status !== 'running') return false
    if (context.hasActiveConsoleSession === true) return false
    return context.historicalMetrics.length >= 2
  }

  private extractDiskThroughputMBs (diskIOStats: unknown): number {
    if (!diskIOStats) return 0
    try {
      const io = typeof diskIOStats === 'string' ? JSON.parse(diskIOStats) : diskIOStats
      if (!io || typeof io !== 'object') return 0
      const readBps = Number(io.read_bytes_per_sec ?? io.readBytesPerSec ?? 0)
      const writeBps = Number(io.write_bytes_per_sec ?? io.writeBytesPerSec ?? 0)
      const totalBps = (Number.isFinite(readBps) ? Math.max(0, readBps) : 0) +
        (Number.isFinite(writeBps) ? Math.max(0, writeBps) : 0)
      return totalBps / (1024 * 1024)
    } catch {
      return 0
    }
  }

  private extractTotalNetworkBytes (networkStats: unknown): number | null {
    if (!networkStats) return null
    try {
      const net = typeof networkStats === 'string' ? JSON.parse(networkStats) : networkStats
      if (!net || typeof net !== 'object') return null

      const interfaces = Array.isArray(net.interfaces)
        ? net.interfaces
        : Array.isArray(net)
          ? net
          : null

      if (!interfaces || interfaces.length === 0) return null

      let total = 0
      for (const iface of interfaces) {
        if (!iface || typeof iface !== 'object') continue
        // Ignore loopback interfaces
        const name = String(iface.name || '').toLowerCase()
        if (name === 'lo' || name.startsWith('loopback')) continue
        const rx = Number(iface.bytes_received ?? iface.rx_bytes ?? 0)
        const tx = Number(iface.bytes_sent ?? iface.tx_bytes ?? 0)
        if (Number.isFinite(rx) && rx > 0) total += rx
        if (Number.isFinite(tx) && tx > 0) total += tx
      }
      return total
    } catch {
      return null
    }
  }

  async analyze (context: RecommendationContext): Promise<RecommendationResult[]> {
    const results: RecommendationResult[] = []

    if (!this.isApplicable(context) || !context.machineConfig) {
      return results
    }

    const minIdleHours = parseFloat(process.env.IDLE_VM_MIN_HOURS || '4')
    const cpuIdleThreshold = parseFloat(process.env.IDLE_VM_CPU_THRESHOLD || '5')
    const diskIdleThresholdMBs = parseFloat(process.env.IDLE_VM_DISK_MBS_THRESHOLD || '0.5')
    const netIdleThresholdKBs = parseFloat(process.env.IDLE_VM_NET_KBS_THRESHOLD || '50')

    try {
      const sorted = [...context.historicalMetrics]
        .map(m => ({
          cpu: m.cpuUsagePercent,
          diskMBs: this.extractDiskThroughputMBs(m.diskIOStats),
          netBytes: this.extractTotalNetworkBytes(m.networkStats),
          timestamp: m.timestamp instanceof Date ? m.timestamp : new Date(m.timestamp)
        }))
        .filter(m => Number.isFinite(m.timestamp.getTime()) && typeof m.cpu === 'number' && Number.isFinite(m.cpu))
        .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())

      if (sorted.length < 2) {
        return results
      }

      // Walk backwards from the newest sample to measure the contiguous trailing idle window
      const latest = sorted[sorted.length - 1]
      if (latest.cpu >= cpuIdleThreshold || latest.diskMBs >= diskIdleThresholdMBs) {
        return results
      }

      let idleStartIdx = sorted.length - 1
      for (let i = sorted.length - 2; i >= 0; i--) {
        const cur = sorted[i]
        const next = sorted[i + 1]
        const dtSec = (next.timestamp.getTime() - cur.timestamp.getTime()) / 1000

        // Stop if there's a large telemetry gap (> 3 hours) or non-monotonic timestamps
        if (dtSec <= 0 || dtSec > 3 * 3600) {
          break
        }

        const isCpuIdle = cur.cpu < cpuIdleThreshold
        const isDiskIdle = cur.diskMBs < diskIdleThresholdMBs

        let isNetIdle = true
        if (cur.netBytes !== null && next.netBytes !== null && next.netBytes >= cur.netBytes) {
          const netRateKBs = ((next.netBytes - cur.netBytes) / 1024) / dtSec
          isNetIdle = netRateKBs < netIdleThresholdKBs
        }

        if (isCpuIdle && isDiskIdle && isNetIdle) {
          idleStartIdx = i
        } else {
          break
        }
      }

      const idleWindow = sorted.slice(idleStartIdx)
      if (idleWindow.length < 2) {
        return results
      }

      const idleHours = (idleWindow[idleWindow.length - 1].timestamp.getTime() - idleWindow[0].timestamp.getTime()) / (1000 * 60 * 60)

      if (idleHours < minIdleHours) {
        return results
      }

      const avgCpuPercent = Math.round(
        (idleWindow.reduce((sum, m) => sum + m.cpu, 0) / idleWindow.length) * 10
      ) / 10
      const avgDiskMBs = Math.round(
        (idleWindow.reduce((sum, m) => sum + m.diskMBs, 0) / idleWindow.length) * 100
      ) / 100

      const roundedIdleHours = Math.round(idleHours * 10) / 10
      const reclaimableRamGB = context.machineConfig.ramGB || 0
      const reclaimableCores = context.machineConfig.cpuCores || 0
      const severity = idleHours >= 24 ? 'high' : 'medium'

      results.push({
        type: 'OTHER',
        text: `VM has been idle for ${roundedIdleHours} hours (avg CPU ${avgCpuPercent}%, no active console session)`,
        actionText: `Suspend this idle VM to reclaim ${reclaimableRamGB}GB RAM and ${reclaimableCores} CPU core${reclaimableCores !== 1 ? 's' : ''}`,
        data: {
          subType: 'IDLE_VM',
          checkType: 'IDLE_VM',
          idleHours: roundedIdleHours,
          avgCpuPercent,
          avgDiskMBs,
          reclaimableRamGB,
          reclaimableCores,
          hasActiveConsoleSession: false,
          samplesAnalyzed: idleWindow.length,
          severity
        }
      })
    } catch (error) {
      logger.warn('IdleVMChecker: Failed to analyze idle state:', error)
    }

    return results
  }
}
