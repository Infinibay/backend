import logger from '@main/logger'
import { RecommendationChecker, RecommendationContext, RecommendationResult } from './BaseRecommendationChecker'

const CORE_OS_PATH_PATTERNS = [
  /^c:\\windows\\/i,
  /\\windows\\system32\\/i,
  /\\windows\\syswow64\\/i,
  /\\windows\\winsxs\\/i,
  /\\windows\\servicing\\/i,
  /^\/bin\//,
  /^\/sbin\//,
  /^\/usr\/sbin\//,
  /^\/lib\//,
  /^\/lib64\//,
  /^\/usr\/lib\/systemd\//,
  /^\/usr\/libexec\//,
  /^\/boot\//
]

const CORE_OS_BINARIES = new Set([
  'explorer.exe',
  'svchost.exe',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'conhost.exe',
  'csrss.exe',
  'lsass.exe',
  'winlogon.exe',
  'wininit.exe',
  'services.exe',
  'smss.exe',
  'dwm.exe',
  'taskhostw.exe',
  'sihost.exe',
  'runtimebroker.exe',
  'searchhost.exe',
  'startmenuexperiencehost.exe',
  'shellexperiencehost.exe',
  'spoolsv.exe',
  'msmpeng.exe',
  'securityhealthservice.exe',
  'tiworker.exe',
  'trustedinstaller.exe',
  'msiexec.exe',
  'regedit.exe',
  'taskmgr.exe',
  'mmc.exe',
  'notepad.exe',
  'systemd',
  'init',
  'bash',
  'sh',
  'dash',
  'zsh',
  'cron',
  'crond',
  'sshd',
  'dbus-daemon',
  'journald',
  'udevd',
  'networkmanager',
  'polkitd',
  'rsyslogd',
  'sudo',
  'su',
  'login',
  'agetty',
  'infiniservice',
  'infiniservice.exe',
  'qemu-ga',
  'qemu-ga.exe'
])

/**
 * UnusedApplicationsChecker - Detects installed applications that have never been used
 * or have not been accessed recently, allowing disk space reclamation.
 */
export class UnusedApplicationsChecker extends RecommendationChecker {
  getName (): string { return 'UnusedApplicationsChecker' }
  getCategory (): string { return 'Storage' }

  isApplicable (context: RecommendationContext): boolean {
    return Array.isArray(context.applicationUsage) && context.applicationUsage.length > 0
  }

  private isCoreOsBinary (executablePath: string, applicationName: string): boolean {
    const normalizedPath = (executablePath || '').trim()
    if (CORE_OS_PATH_PATTERNS.some(re => re.test(normalizedPath))) {
      return true
    }

    const baseName = normalizedPath.split(/[/\\]/).pop()?.toLowerCase() || ''
    const appLower = (applicationName || '').trim().toLowerCase()

    if (CORE_OS_BINARIES.has(baseName) || CORE_OS_BINARIES.has(appLower)) {
      return true
    }

    return false
  }

  async analyze (context: RecommendationContext): Promise<RecommendationResult[]> {
    const results: RecommendationResult[] = []
    const apps = context.applicationUsage || []

    if (apps.length === 0) {
      return results
    }

    const neverUsedMinDays = parseInt(process.env.UNUSED_APP_NEVER_USED_DAYS || '14', 10)
    const staleAccessDays = parseInt(process.env.UNUSED_APP_STALE_DAYS || '30', 10)
    const nowMs = Date.now()
    const msPerDay = 1000 * 60 * 60 * 24

    try {
      interface UnusedAppItem {
        name: string
        executablePath: string
        version: string | null
        publisher: string | null
        sizeMB: number
        lastAccessTime: string | null
        daysUnused: number
        totalUsageMinutes: number
        reason: 'never_used' | 'stale_access'
      }

      const unusedApps: UnusedAppItem[] = []

      for (const app of apps) {
        if (!app.isActive) continue
        if (this.isCoreOsBinary(app.executablePath, app.applicationName)) continue

        const firstSeenMs = app.firstSeen instanceof Date ? app.firstSeen.getTime() : new Date(app.firstSeen).getTime()
        const daysSinceFirstSeen = Number.isFinite(firstSeenMs) ? Math.floor((nowMs - firstSeenMs) / msPerDay) : 0

        const lastAccessMs = app.lastAccessTime
          ? (app.lastAccessTime instanceof Date ? app.lastAccessTime.getTime() : new Date(app.lastAccessTime).getTime())
          : null
        const daysSinceLastAccess = lastAccessMs !== null && Number.isFinite(lastAccessMs)
          ? Math.floor((nowMs - lastAccessMs) / msPerDay)
          : null

        const isNeverUsed = app.totalUsageMinutes === 0 && daysSinceFirstSeen > neverUsedMinDays
        const isStaleAccess = daysSinceLastAccess !== null && daysSinceLastAccess > staleAccessDays

        if (!isNeverUsed && !isStaleAccess) continue

        const fileSizeBytes = app.fileSize !== null && app.fileSize !== undefined
          ? (typeof app.fileSize === 'bigint' ? Number(app.fileSize) : Number(app.fileSize))
          : 0
        const sizeMB = Number.isFinite(fileSizeBytes) && fileSizeBytes > 0
          ? Math.round((fileSizeBytes / (1024 * 1024)) * 10) / 10
          : 0

        unusedApps.push({
          name: app.applicationName,
          executablePath: app.executablePath,
          version: app.version ?? null,
          publisher: app.publisher ?? null,
          sizeMB,
          lastAccessTime: app.lastAccessTime ? new Date(app.lastAccessTime).toISOString() : null,
          daysUnused: isStaleAccess && daysSinceLastAccess !== null ? daysSinceLastAccess : daysSinceFirstSeen,
          totalUsageMinutes: app.totalUsageMinutes,
          reason: isNeverUsed ? 'never_used' : 'stale_access'
        })
      }

      if (unusedApps.length === 0) {
        return results
      }

      // Sort largest reclaimable size first, then longest unused
      unusedApps.sort((a, b) => (b.sizeMB - a.sizeMB) || (b.daysUnused - a.daysUnused))

      const totalReclaimableMB = Math.round(unusedApps.reduce((sum, a) => sum + a.sizeMB, 0) * 10) / 10
      const reclaimableGB = Math.round((totalReclaimableMB / 1024) * 100) / 100
      const topUnused = unusedApps.slice(0, 15)
      const appNames = topUnused.map(a => a.name)

      const severity = (totalReclaimableMB >= 2048 || unusedApps.length >= 10)
        ? 'high'
        : (totalReclaimableMB >= 500 || unusedApps.length >= 5)
            ? 'medium'
            : 'low'

      const spaceText = totalReclaimableMB >= 1024
        ? `${reclaimableGB}GB`
        : `${Math.round(totalReclaimableMB)}MB`

      const text = totalReclaimableMB > 0
        ? `${unusedApps.length} unused application${unusedApps.length > 1 ? 's' : ''} detected (reclaimable: ${spaceText})`
        : `${unusedApps.length} unused application${unusedApps.length > 1 ? 's' : ''} detected with no recent activity`

      const actionText = `Uninstall unused applications (${appNames.slice(0, 3).join(', ')}${unusedApps.length > 3 ? `, and ${unusedApps.length - 3} more` : ''}) to free disk space and reduce attack surface`

      results.push({
        type: 'OTHER',
        text,
        actionText,
        data: {
          subType: 'UNUSED_APPLICATION',
          checkType: 'UNUSED_APPLICATION',
          unusedCount: unusedApps.length,
          reclaimableMB: totalReclaimableMB,
          reclaimableGB,
          appNames,
          unusedApps: topUnused,
          severity
        }
      })
    } catch (error) {
      logger.warn('UnusedApplicationsChecker: Failed to analyze application usage:', error)
    }

    return results
  }
}
