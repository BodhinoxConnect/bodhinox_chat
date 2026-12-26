import type { MessageTemplateStatus } from '@/types'

const CATEGORIES: Record<string, 'Marketing' | 'Utility' | 'Authentication'> = {
  MARKETING: 'Marketing',
  UTILITY: 'Utility',
  AUTHENTICATION: 'Authentication',
}
/** Meta's category enum as stored (message_templates.category), like the sync; null when absent or unknown. */
export const normalizeMetaCategory = (v: unknown) =>
  typeof v === 'string' ? CATEGORIES[v.trim().toUpperCase()] ?? null : null

const ALLOWED: ReadonlyArray<MessageTemplateStatus> = [
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'IN_APPEAL',
  'PENDING_DELETION',
]

/** Meta's other statuses, as the app stores them: "reinstated" can be sent again, "archived" and "deleted" cannot be sent at all. */
const LATER: Record<string, MessageTemplateStatus> = {
  PENDING_REVIEW: 'PENDING', REINSTATED: 'APPROVED', ARCHIVED: 'DISABLED', DELETED: 'DISABLED',
}

/** Meta says the template is gone: one the app has is stored as disabled, one it does not have is never added. */
export const isDeletedAtMeta = (raw: unknown): boolean => typeof raw === 'string' && raw.trim().toUpperCase() === 'DELETED'

/**
 * The stored status for one Meta reports, or null for one the app does not know (FLAGGED, LOCKED, UNARCHIVED, ...). A report
 * or a sync that carries an unknown one must leave the stored status as it is.
 */
export function statusFromMeta(raw: unknown): MessageTemplateStatus | null {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : ''
  if (Object.hasOwn(LATER, upper)) return LATER[upper]
  return (ALLOWED as readonly string[]).includes(upper) ? (upper as MessageTemplateStatus) : null
}

/**
 * Normalize an upstream status string for a row that has no status yet
 * (the submit response, a template the sync sees for the first time).
 *
 * Meta sometimes returns `PENDING_REVIEW` where the docs say `PENDING`;
 * map it through. Anything we don't recognise falls back to `PENDING`
 * so the row is still visible to the user instead of silently dropped.
 */
export function normalizeStatus(raw: string): MessageTemplateStatus {
  return statusFromMeta(raw) ?? 'PENDING'
}
