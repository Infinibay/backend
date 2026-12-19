import { sanitizeAuditObject, sanitizeAuditValue } from './sanitizer'
import type { AuditDiff } from './types'

function isPlainObject (value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function deepEqual (a: unknown, b: unknown, seen = new WeakMap<object, object>()): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }

  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime()
  }

  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    if (seen.get(a) === b) return true
    seen.set(a, b)
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], seen)) return false
    }
    return true
  }

  if (!isPlainObject(a) || !isPlainObject(b)) {
    return false
  }

  if (seen.get(a) === b) return true
  seen.set(a, b)

  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (!deepEqual(a[key], b[key], seen)) return false
  }
  return true
}

export function buildAuditDiff (
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined
): AuditDiff | null {
  const safeBefore = before ?? {}
  const safeAfter = after ?? {}

  const allKeys = new Set<string>([
    ...Object.keys(safeBefore),
    ...Object.keys(safeAfter)
  ])

  const diffBefore: Record<string, unknown> = {}
  const diffAfter: Record<string, unknown> = {}
  const changedFields: string[] = []

  allKeys.forEach((key) => {
    const hasBefore = Object.prototype.hasOwnProperty.call(safeBefore, key)
    const hasAfter = Object.prototype.hasOwnProperty.call(safeAfter, key)
    const valBefore = hasBefore ? safeBefore[key] : undefined
    const valAfter = hasAfter ? safeAfter[key] : undefined

    if (deepEqual(valBefore, valAfter)) {
      return
    }

    changedFields.push(key)
    diffBefore[key] = hasBefore ? valBefore : null
    diffAfter[key] = hasAfter ? valAfter : null
  })

  if (changedFields.length === 0) {
    return null
  }

  changedFields.sort()

  const sanitized = sanitizeAuditObject({
    before: sanitizeAuditValue(diffBefore) ?? {},
    after: sanitizeAuditValue(diffAfter) ?? {},
    changedFields
  })

  if (!sanitized) return null

  return {
    before: (sanitized.before as Record<string, unknown>) ?? {},
    after: (sanitized.after as Record<string, unknown>) ?? {},
    changedFields
  }
}

export const diffBuilder = buildAuditDiff
