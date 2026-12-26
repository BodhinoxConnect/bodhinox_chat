// What a booking app's post means, in one shape for both apps, and the small readers its two mappers share. Pure.
import { parseImportPhone } from '@/lib/whatsapp/phone-utils';
import type { ExternalBookingProblem } from './config';

export interface ExternalBooking {
  /** booked: a new booking, never a move. upsert: a new booking, or a new time for a known one. */
  kind: 'booked' | 'upsert' | 'cancelled';
  externalId: string;
  /** Calendly only: the booking this one replaces (a reschedule). */
  previousExternalId: string | null;
  /** On a cancel: it was moved, not cancelled; the new booking arrives on its own. */
  rescheduled: boolean;
  startAt: Date | null;
  endAt: Date | null;
  serviceName: string | null;
  meetingUrl: string | null;
  phoneDigits: string | null;
  /** The customer typed something as a phone number, usable or not. */
  phoneGiven: boolean;
  name: string | null;
  email: string | null;
}

export type MappedBooking = ExternalBooking | { kind: 'ignore' } | { kind: 'skip'; reason: ExternalBookingProblem };
export interface MappingOptions { phoneField: string | null; defaultCountryCode: string | null }

type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** Trimmed text without NUL characters (PostgreSQL refuses them), cut to `max`, or null. */
export function text(v: unknown, max: number): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, max);
  return typeof v === 'string' ? v.replaceAll('\0', '').trim().slice(0, max).trim() || null : null;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s?(Z|[+-]\d{2}:?\d{2})$/i;
/**
 * An exact moment. A time without an offset is refused, not read in the server's own zone: a customer must never be
 * told a wrong time.
 */
export function instant(v: unknown): Date | null {
  const raw = text(v, 40);
  if (!raw || !INSTANT.test(raw)) return null;
  const at = new Date(raw);
  const year = at.getUTCFullYear();
  return year >= 2000 && year <= 2100 ? at : null;
}

export function httpsUrl(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 2048 && /^https:\/\/[^\s\0]+$/.test(v) ? v : null;
}

export function email(v: unknown): string | null {
  const value = text(v, 255);
  return value && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

/** The customer's number as digits with the country code, and whether anything was typed at all. */
export function phoneOf(v: unknown, defaultCountryCode: string | null): { phoneDigits: string | null; phoneGiven: boolean } {
  const raw = text(v, 60);
  return { phoneDigits: parseImportPhone(raw, defaultCountryCode), phoneGiven: raw !== null };
}
