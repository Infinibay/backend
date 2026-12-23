import logger from '../logger'

/**
 * Tracks legacy environment variable names that have already emitted a
 * deprecation warning during this process lifetime so logs stay quiet.
 */
const warnedLegacyKeys = new Set<string>()

/**
 * Read a canonical environment variable with backward-compatible fallback to
 * its deprecated legacy name. Logs a one-time deprecation warning when only
 * the legacy variable is set.
 */
export function getEnvWithFallback (
  canonicalKey: string,
  legacyKey: string,
  defaultValue: string
): string
export function getEnvWithFallback (
  canonicalKey: string,
  legacyKey: string,
  defaultValue?: undefined
): string | undefined
export function getEnvWithFallback (
  canonicalKey: string,
  legacyKey: string,
  defaultValue?: string
): string | undefined {
  const canonicalValue = process.env[canonicalKey]
  if (canonicalValue !== undefined && canonicalValue !== '') {
    return canonicalValue
  }

  const legacyValue = process.env[legacyKey]
  if (legacyValue !== undefined && legacyValue !== '') {
    if (!warnedLegacyKeys.has(legacyKey)) {
      warnedLegacyKeys.add(legacyKey)
      logger.warn(
        `[DEPRECATION] Environment variable ${legacyKey} is deprecated and will be removed in v2.0. Please migrate to ${canonicalKey}.`
      )
    }
    return legacyValue
  }

  return defaultValue
}

/**
 * Reset the one-time deprecation warning cache (intended for unit tests).
 */
export function resetLegacyEnvWarnings (): void {
  warnedLegacyKeys.clear()
}

// =============================================================================
// Canonical Environment Getters (with legacy fallbacks)
// =============================================================================

/** Master HMAC secret used to derive per-VM Infinibay Agent signing keys. */
export function getAgentHmacSecret (): string | undefined {
  return getEnvWithFallback(
    'INFINIBAY_AGENT_HMAC_SECRET',
    'INFINISERVICE_HMAC_MASTER_SECRET'
  )
}

/** Directory where VM QCOW2 disk images are stored. */
export function getCoreDiskDir (defaultValue = '/var/lib/infinibay/disks'): string {
  return getEnvWithFallback(
    'INFINIBAY_CORE_DISK_DIR',
    'INFINIZATION_DISK_DIR',
    defaultValue
  )
}

/** Directory where QMP and Infinibay Agent Unix sockets are stored. */
export function getCoreSocketDir (defaultValue = '/var/lib/infinibay/sockets'): string {
  return getEnvWithFallback(
    'INFINIBAY_CORE_SOCKET_DIR',
    'INFINIZATION_SOCKET_DIR',
    defaultValue
  )
}

/** Directory where QEMU PID files are stored. */
export function getCorePidDir (defaultValue = '/var/lib/infinibay/pids'): string {
  return getEnvWithFallback(
    'INFINIBAY_CORE_PID_DIR',
    'INFINIZATION_PID_DIR',
    defaultValue
  )
}

/** Whether the QEMU seccomp sandbox opt-out is active (`1` or `true`). */
export function isCoreSandboxDisabled (): boolean {
  const raw = getEnvWithFallback(
    'INFINIBAY_CORE_DISABLE_SANDBOX',
    'INFINIZATION_DISABLE_SANDBOX'
  )
  return raw === '1' || raw === 'true'
}
