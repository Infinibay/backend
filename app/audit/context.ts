import { AsyncLocalStorage } from 'node:async_hooks'
import type { AuditActorUser, AuditRequestContext } from './types'

export type StoredAuditRequestContext = AuditRequestContext & { recorded?: boolean }

export const auditContextStore = new AsyncLocalStorage<StoredAuditRequestContext>()

const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/

export function runWithAuditContext<T> (
  context: AuditRequestContext,
  fn: () => T
): T {
  return auditContextStore.run({ ...context }, fn)
}

export function getAuditContext (): StoredAuditRequestContext | undefined {
  return auditContextStore.getStore()
}

export function markAuditRecorded (): void {
  const store = auditContextStore.getStore()
  if (store) {
    store.recorded = true
  }
}

export function updateAuditContext (
  patch: Partial<AuditRequestContext>
): void {
  const store = auditContextStore.getStore()
  if (!store) return
  Object.assign(store, patch)
}

export function formatActorName (user: AuditActorUser): string | null {
  const parts = [user.firstName, user.lastName]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
  if (parts.length > 0) return parts.join(' ')
  return user.email ?? null
}

export function setAuditActorFromUser (
  user: AuditActorUser | null | undefined
): void {
  if (!user) return
  updateAuditContext({
    actorType: 'USER',
    actorId: user.id,
    actorEmail: user.email ?? null,
    actorName: formatActorName(user),
    actorRole: user.role ?? null
  })
}

export function isValidRequestId (val: unknown): val is string {
  return typeof val === 'string' && REQUEST_ID_RE.test(val)
}

export function parseTrustProxy (raw?: string): boolean | number | string {
  if (raw === undefined || raw === null) return false
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'false') return false
  if (trimmed.toLowerCase() === 'true') return true
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return trimmed
}
