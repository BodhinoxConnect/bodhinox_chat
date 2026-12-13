export type QualityRating = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN'

export type MessagingLimit =
  | { kind: 'tier'; perDay: number }
  | { kind: 'unlimited' }

export interface PhoneHealth {
  state: 'connected' | 'disconnected' | 'unavailable'
  displayPhoneNumber: string | null
  quality: QualityRating
  limit: MessagingLimit | null
}

/** Meta's display phone number as digits only ("+1 555-078-3881" -> "15550783881"), or null. */
export function displayPhoneDigits(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const digits = raw.replace(/\D/g, '')
  return /^\d{4,20}$/.test(digits) ? digits : null
}

export function parseQualityRating(raw: string | null | undefined): QualityRating {
  const value = (raw ?? '').toUpperCase()
  return value === 'GREEN' || value === 'YELLOW' || value === 'RED' ? value : 'UNKNOWN'
}

export function parseMessagingLimit(raw: string | null | undefined): MessagingLimit | null {
  if (!raw) return null
  const value = raw.toUpperCase()
  if (value.includes('UNLIMITED')) return { kind: 'unlimited' }
  const match = /^TIER_(\d+)(K)?$/.exec(value)
  if (!match) return null
  const perDay = Number(match[1]) * (match[2] ? 1000 : 1)
  return Number.isFinite(perDay) && perDay > 0 ? { kind: 'tier', perDay } : null
}
