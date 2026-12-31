// Answer formats shared by the engine (server) and the flow validator (browser too).

/** YYYY-MM-DD, or day-first D/M/YYYY with / - or . separators; null when not a real date. */
export function parseDateInput(value: string): string | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value)
  const dayFirst = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(value)
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : dayFirst ? [dayFirst[3], dayFirst[2], dayFirst[1]] : []
  if (!y) return null
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)))
  if (date.getUTCFullYear() !== Number(y) || date.getUTCMonth() !== Number(m) - 1 || date.getUTCDate() !== Number(d)) return null
  return date.toISOString().slice(0, 10)
}

/** A plain decimal number; a single comma is read as the decimal point. */
export function parseNumberInput(value: string): number | null {
  const normalized = value.replace(/\s/g, '').replace(/^(-?\d+),(\d+)$/, '$1.$2')
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null
  const n = Number(normalized)
  return Number.isFinite(n) ? n : null
}

/**
 * A time of day as HH:MM (v3.3-b): "17:30", "5:30 pm", "5pm", "5.30 PM". Without am or pm the minutes are needed and the
 * hour is read on the 24-hour clock, so "5:30" is the morning and a bare "5" is refused.
 */
export function parseTimeInput(value: string): string | null {
  const match = /^(\d{1,2})(?:[:.](\d{2}))?\s*(?:([ap])\.?m\.?)?$/i.exec(value.trim())
  if (!match) return null
  const [, h, m, half] = match
  if (!half && m === undefined) return null
  let hour = Number(h)
  if (half ? hour < 1 || hour > 12 : hour > 23) return null
  if (Number(m ?? 0) > 59) return null
  if (half) hour = (hour % 12) + (half.toLowerCase() === 'p' ? 12 : 0)
  return `${String(hour).padStart(2, '0')}:${m ?? '00'}`
}

export const URL_INPUT_MAX = 2048

/** Hosts only this computer or a private network knows. */
const INTERNAL_HOST = /(?:^|\.)(?:localhost|localdomain|local|internal)$/
/** A public name: at least two parts, the last one letters (or an encoded one, such as a Hindi domain's). So never an IP address. */
const PUBLIC_HOST = /^(?:[^.]+\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/

/**
 * A web link (v3.3-b): http or https, or a bare "example.com/x", which gets https://. Refuses other schemes, a user name in
 * the address, internal hosts, IP addresses and links over URL_INPUT_MAX characters. It never opens the link.
 */
export function parseUrlInput(value: string): string | null {
  const typed = value.trim()
  // Characters a browser drops or rewrites would make the stored link differ from the one checked here.
  if (!typed || /[\s\\<>"\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(typed)) return null
  const text = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`
  if (text.length > URL_INPUT_MAX) return null
  const authority = /^https?:\/\/([^/?#]+)/i.exec(text)?.[1]
  if (!authority || authority.includes('@')) return null
  let host: string
  try {
    host = new URL(text).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return null
  }
  return PUBLIC_HOST.test(host) && !INTERNAL_HOST.test(host) ? text : null
}
