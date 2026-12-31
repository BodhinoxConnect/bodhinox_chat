// Pure helpers for the AI page's Assistant features tab (unit-tested).

import { MIN_MONTHLY_TOKEN_LIMIT } from '@/lib/ai/defaults'

export type FeatureKey = 'summary' | 'suggest' | 'assess' | 'insights' | 'label' | 'translate' | 'rewrite' | 'transcribe' | 'callDetails' | 'route' | 'goodsOrders'
export type SettingKey = 'summaries_enabled' | 'suggestions_enabled' | 'assessment_enabled' | 'insights_enabled'
  | 'labelling_enabled' | 'translation_enabled' | 'rewrite_enabled' | 'transcripts_enabled' | 'route_to_staff_enabled'
  | 'goods_orders_enabled' | 'call_details_enabled'

/** Each feature row and the workspace switch it flips, in the order shown. */
export const FEATURES: { key: FeatureKey; setting: SettingKey }[] = [
  { key: 'suggest', setting: 'suggestions_enabled' },
  { key: 'summary', setting: 'summaries_enabled' },
  { key: 'assess', setting: 'assessment_enabled' },
  { key: 'label', setting: 'labelling_enabled' },
  { key: 'translate', setting: 'translation_enabled' },
  { key: 'rewrite', setting: 'rewrite_enabled' },
  { key: 'transcribe', setting: 'transcripts_enabled' },
  { key: 'callDetails', setting: 'call_details_enabled' },
  { key: 'route', setting: 'route_to_staff_enabled' },
  { key: 'goodsOrders', setting: 'goods_orders_enabled' },
  { key: 'insights', setting: 'insights_enabled' },
]

/**
 * The rows to show: Polish, voice note transcripts, AI orders for goods that ship and contact details from calls only while the deployment
 * offers them (AI_REWRITE_ENABLED, VOICE_TRANSCRIPTS_ENABLED, AI_ORDER_TAKING_ENABLED, AI_CONTACT_DETAILS_V2_ENABLED).
 */
export const visibleFeatures = (rewriteAvailable: boolean, transcriptsAvailable: boolean, goodsOrdersAvailable: boolean, callDetailsAvailable: boolean) =>
  FEATURES.filter((f) => (f.key !== 'rewrite' || rewriteAvailable) && (f.key !== 'transcribe' || transcriptsAvailable)
    && (f.key !== 'goodsOrders' || goodsOrdersAvailable) && (f.key !== 'callDetails' || callDetailsAvailable))

/** The most fields the AI may look for in a call: MAX_CALL_DETAIL_FIELDS of src/lib/ai/settings.ts, which is server only. */
export const CALL_DETAIL_FIELDS_MAX = 10

export const TEAM_LANGUAGES = ['en', 'hi', 'te', 'ta', 'mr', 'kn', 'ml', 'bn', 'gu', 'pa', 'es', 'pt', 'ko', 'fr', 'de', 'ar'] as const

export const LIMIT_PRESETS = [1_000_000, 3_000_000, 5_000_000, 10_000_000] as const
export const MIN_LIMIT = MIN_MONTHLY_TOKEN_LIMIT
export const MAX_LIMIT = 1_000_000_000_000

/** The typed monthly limit: a whole number of tokens (commas and spaces allowed), or an error key. */
export function parseLimit(raw: string): { ok: true; value: number } | { ok: false; error: 'invalid' | 'min' | 'max' } {
  const text = raw.trim().replace(/[,\s_]/g, '')
  if (!/^\d+$/.test(text)) return { ok: false, error: 'invalid' }
  const n = Number(text)
  if (!Number.isSafeInteger(n)) return { ok: false, error: 'max' }
  if (n < MIN_LIMIT) return { ok: false, error: 'min' }
  if (n > MAX_LIMIT) return { ok: false, error: 'max' }
  return { ok: true, value: n }
}

/** The typed number of automatic translations a day (v3.4-c): a whole number from 1 to 10,000, or null. */
export function parseDailyLimit(raw: string): number | null {
  const text = raw.trim().replace(/[,\s]/g, '')
  const n = /^\d{1,5}$/.test(text) ? Number(text) : 0
  return n >= 1 && n <= 10_000 ? n : null
}

/** Percent of the limit used (0 without a limit); can exceed 100. */
export const usedPct = (used: number, limit: number | null): number => (limit && limit > 0 ? Math.round((used / limit) * 100) : 0)
