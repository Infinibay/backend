import type { Prisma, PrismaClient } from '@prisma/client'

type PrismaLike = Pick<PrismaClient, 'machine'> | Pick<Prisma.TransactionClient, 'machine'>

const MAX_DNS_LABEL_LENGTH = 63
const DEFAULT_DNS_LABEL = 'desktop'

/**
 * Sanitize an arbitrary string into a valid RFC 1123 DNS label:
 * lowercase ASCII letters, digits, and interior hyphens, max 63 chars.
 * Returns '' when the input has no usable characters.
 */
export function sanitizeDnsLabel (raw?: string | null): string {
  if (!raw || raw === '*') return ''
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_DNS_LABEL_LENGTH)
    .replace(/-+$/g, '')
}

/**
 * Return a unique DNS label given already-used labels in the same namespace.
 * Collisions get `-2`, `-3`, ... while staying within the 63-character limit.
 */
export function resolveUniqueDnsHostname (
  existingLabels: Iterable<string>,
  desiredName?: string | null
): string {
  const used = new Set<string>()
  for (const label of existingLabels) {
    const clean = label.trim().toLowerCase()
    if (clean) used.add(clean)
  }

  const base = sanitizeDnsLabel(desiredName) || DEFAULT_DNS_LABEL
  if (!used.has(base)) return base

  for (let suffixNum = 2; suffixNum < 100000; suffixNum++) {
    const suffix = `-${suffixNum}`
    const trimmedBase = base
      .slice(0, Math.max(1, MAX_DNS_LABEL_LENGTH - suffix.length))
      .replace(/-+$/g, '') || DEFAULT_DNS_LABEL.slice(0, Math.max(1, MAX_DNS_LABEL_LENGTH - suffix.length))
    const candidate = `${trimmedBase}${suffix}`
    if (!used.has(candidate)) return candidate
  }

  throw new Error(`Could not allocate a unique DNS hostname for "${desiredName || DEFAULT_DNS_LABEL}"`)
}

/**
 * Allocate a unique persisted `Machine.dnsHostname` label within a department.
 */
export async function allocateMachineDnsHostname (
  db: PrismaLike,
  departmentId: string,
  desiredName?: string | null,
  excludeMachineId?: string
): Promise<string> {
  const rows = await db.machine.findMany({
    where: {
      departmentId,
      dnsHostname: { not: null },
      ...(excludeMachineId ? { id: { not: excludeMachineId } } : {})
    },
    select: { dnsHostname: true }
  })
  const existing = rows.map(r => r.dnsHostname).filter((h): h is string => Boolean(h))
  return resolveUniqueDnsHostname(existing, desiredName)
}

export function slugifyDepartmentName (name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'dept'
}

export function resolveDepartmentDnsDomain (dept: { name: string, privateDnsDomain?: string | null }): string {
  return dept.privateDnsDomain || `${slugifyDepartmentName(dept.name)}.local`
}
