import { RecommendationType } from '@prisma/client'
import { getVirtioSocketWatcherService } from '@services/VirtioSocketWatcherService'
import { ResolutionHandler } from './index'

const MAX_UNINSTALL_PACKAGES = 50
const UNSAFE_SHELL_RE = /[;&|$`<>\\\r\n]/

const clip = (s?: string, max = 4000): string | undefined =>
  s && s.length > max ? `${s.slice(0, max)}\n…[truncated]` : s

interface UnusedAppEntry {
  name?: string
}

function resolvePackagesToRemove (
  params: Record<string, unknown>,
  recData: Record<string, unknown>
): string[] {
  const fromParams = (params.packages || params.apps) as unknown
  let candidates: string[] = []

  if (Array.isArray(fromParams) && fromParams.length > 0) {
    candidates = fromParams.filter((p): p is string => typeof p === 'string')
  } else if (Array.isArray(recData.appNames) && recData.appNames.length > 0) {
    candidates = recData.appNames.filter((p): p is string => typeof p === 'string')
  } else if (Array.isArray(recData.unusedApps) && recData.unusedApps.length > 0) {
    candidates = (recData.unusedApps as UnusedAppEntry[])
      .map(a => a?.name)
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  }

  const unique = Array.from(new Set(candidates.map(p => p.trim()).filter(Boolean)))
  if (unique.length === 0) {
    throw new Error('No unused applications specified for removal')
  }
  if (unique.length > MAX_UNINSTALL_PACKAGES) {
    throw new Error(`Too many applications requested for removal (max ${MAX_UNINSTALL_PACKAGES})`)
  }

  for (const pkg of unique) {
    if (pkg.length > 120 || UNSAFE_SHELL_RE.test(pkg)) {
      throw new Error(`Invalid package name: ${pkg}`)
    }
  }

  return unique
}

export const uninstallUnusedAppsHandler: ResolutionHandler = {
  actionKey: 'uninstall_unused_apps',
  types: [RecommendationType.OTHER],
  requiresConfirmation: true,
  async run (ctx) {
    const recData = (ctx.recommendation.data || {}) as Record<string, unknown>
    const packages = resolvePackagesToRemove(ctx.params, recData)

    const socket = getVirtioSocketWatcherService()
    const succeeded: string[] = []
    const failed: Array<{ package: string; error: string }> = []
    const logs: Array<{ package: string; success: boolean; stdout?: string; stderr?: string }> = []

    for (let i = 0; i < packages.length; i++) {
      const pkg = packages[i]
      const pct = 10 + Math.floor((i / packages.length) * 85)
      await ctx.reportProgress(pct, `Removing ${pkg} (${i + 1}/${packages.length})`)

      try {
        const response = await socket.sendPackageCommand(ctx.machineId, 'PackageRemove', pkg, 5 * 60 * 1000)
        logs.push({
          package: pkg,
          success: response.success,
          stdout: clip(response.stdout),
          stderr: clip(response.stderr)
        })
        if (response.success) {
          succeeded.push(pkg)
        } else {
          failed.push({ package: pkg, error: response.error || 'Unknown error' })
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logs.push({ package: pkg, success: false, stderr: msg })
        failed.push({ package: pkg, error: msg })
      }
    }

    if (succeeded.length === 0) {
      throw new Error(`Failed to remove all ${packages.length} application(s)`)
    }

    const message = failed.length === 0
      ? `Removed ${succeeded.length} unused application${succeeded.length > 1 ? 's' : ''} successfully.`
      : `Removed ${succeeded.length} application${succeeded.length > 1 ? 's' : ''}, ${failed.length} failed.`

    return {
      message,
      data: { succeeded, failed, logs }
    }
  }
}
