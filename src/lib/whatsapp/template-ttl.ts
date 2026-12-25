/**
 * Delivery time limit (TTL) on templates (v1.3-m): after it passes, Meta stops trying to deliver the message.
 * Stored on the template at Meta, so no send path changes. No server-only imports: the browser reads this file.
 *
 * Switch off (default): a TTL in a request is ignored, never sent to Meta and never read back; the screens show nothing.
 *
 * Ranges: developers.facebook.com/documentation/business-messaging/whatsapp/templates/time-to-live (2026-06-24).
 * Not stated by those docs, to test on a real WABA before switching on: that the edit call accepts
 * message_send_ttl_seconds, that the template list returns it, and whether a TTL-only edit goes back to review.
 */
import type { MessageTemplate } from '@/types'

type Category = MessageTemplate['category']

/** Server switch: TEMPLATE_TTL_ENABLED is exactly 'true' (web and worker). */
export function templateTtlEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEMPLATE_TTL_ENABLED === 'true'
}

/** Browser switch: the build variable NEXT_PUBLIC_TEMPLATE_TTL_ENABLED, inlined at build time. */
export function templateTtlUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_TEMPLATE_TTL_ENABLED === 'true'
}

/** Meta's value for "30 days" on authentication and utility templates. */
export const TEMPLATE_TTL_THIRTY_DAYS = -1

/** Seconds. Marketing has no range here: it works only on the Marketing Messages API, so it stays on Meta's default (until v1.4-e). */
export const TEMPLATE_TTL_RANGES: Record<Exclude<Category, 'Marketing'>, { min: number; max: number }> = {
  Authentication: { min: 30, max: 900 },
  Utility: { min: 30, max: 43_200 },
}

/** What the editor offers; the server accepts any whole number in range. */
export const TEMPLATE_TTL_PRESETS: Record<Category, readonly number[]> = {
  Authentication: [30, 60, 120, 300, 600, 900, TEMPLATE_TTL_THIRTY_DAYS],
  Utility: [60, 300, 900, 1800, 3600, 10_800, 21_600, 43_200],
  Marketing: [],
}

/** Why a TTL is refused for a category, or null when it is fine (no TTL always is). */
export function ttlProblem(category: Category, value: unknown): 'invalid' | 'range' | 'marketing' | null {
  if (value === null || value === undefined) return null
  if (category === 'Marketing') return 'marketing'
  if (!Number.isInteger(value)) return 'invalid'
  const range = TEMPLATE_TTL_RANGES[category]
  // An unknown category is refused later by its own check.
  if (!range || value === TEMPLATE_TTL_THIRTY_DAYS) return null
  return (value as number) < range.min || (value as number) > range.max ? 'range' : null
}

/**
 * The TTL to send with an edit. Leaving the field out does not clear a TTL Meta already has, so going back to
 * the default sends that default explicitly: 10 minutes for authentication, 30 days for utility.
 */
export function metaTtlForEdit(category: Category, next: number | null, stored: number | null | undefined): number | undefined {
  if (next !== null) return next
  if (stored === null || stored === undefined) return undefined
  return category === 'Authentication' ? 600 : TEMPLATE_TTL_THIRTY_DAYS
}

/** A TTL the database accepts (message_templates_send_ttl_check), else null: Meta's default. */
export function ttlFromMeta(value: unknown): number | null {
  if (!Number.isInteger(value)) return null
  const n = value as number
  return n === TEMPLATE_TTL_THIRTY_DAYS || (n >= 30 && n <= 2_592_000) ? n : null
}

/** A duration in its largest whole unit, for the `Settings.templates.ttl` plurals. */
export function ttlParts(seconds: number): { unit: 'days' | 'hours' | 'minutes' | 'seconds'; n: number } {
  if (seconds === TEMPLATE_TTL_THIRTY_DAYS) return { unit: 'days', n: 30 }
  if (seconds % 86_400 === 0) return { unit: 'days', n: seconds / 86_400 }
  if (seconds % 3600 === 0) return { unit: 'hours', n: seconds / 3600 }
  if (seconds % 60 === 0) return { unit: 'minutes', n: seconds / 60 }
  return { unit: 'seconds', n: seconds }
}
