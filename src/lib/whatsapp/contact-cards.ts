// Contact cards (A02, 244): what the browser may ask for, what Meta gets, and what a message stores. A card is stored in
// messages.interactive_payload.contacts, sent and received alike, with the names as content_text. Everything in a received
// card is a stranger's text: cut here, shown as text only, and never read by keywords, flows or the AI.
// Client-safe: no server imports.
import { maskPhonesInText } from '@/lib/inbox/masking';
import { parseInternationalPhone } from './phone-utils';

export interface ContactCard {
  /** Empty when a received card had none. */
  name: string;
  company?: string;
  /** wa_id (digits) only when the number is known to be on WhatsApp. */
  phones: { phone: string; wa_id?: string }[];
  emails?: string[];
}

/** One card as the browser sends it: a saved contact, or typed by hand. */
export type ContactCardInput = { contact_id: string } | { contact_id?: undefined; card: ContactCard };

export const CONTACT_CARDS_MAX = 5;
const RECEIVED_CARDS_MAX = 10;
const RECEIVED_PHONES_MAX = 5;
const NAME_MAX = 100;
const EMAIL_MAX = 254;
const PHONE_MAX = 40;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trimmed text without control characters, broken halves of a character and direction marks, at most `max` characters. */
function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // Cut first: a stranger's text can be very long. A half character left by the cut goes with \p{Cs}.
  return value.slice(0, max * 4).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/[\p{Cs}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, '')
    .trim().slice(0, max).replace(/\p{Cs}/gu, '').trim();
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * `contacts` of POST /api/whatsapp/send: 1 to 5 of `{ contact_id }` or `{ name, phone?, company?, email? }` (a name and a
 * phone or an email; the phone in international form with its +). Null when any of them is not right.
 */
export function parseContactCardInputs(value: unknown): ContactCardInput[] | null {
  if (!Array.isArray(value) || !value.length || value.length > CONTACT_CARDS_MAX) return null;
  const out: ContactCardInput[] = [];
  for (const item of value) {
    const v = record(item);
    if (v.contact_id !== undefined) {
      if (typeof v.contact_id !== 'string' || !UUID.test(v.contact_id)) return null;
      out.push({ contact_id: v.contact_id.toLowerCase() });
      continue;
    }
    // Longer than allowed is refused, never silently cut: the member would not see what went out.
    const text = (field: unknown, max: number): string | null =>
      field === undefined || field === null ? '' : typeof field === 'string' && field.trim().length <= max ? clean(field, max) : null;
    const name = text(v.name, NAME_MAX), company = text(v.company, NAME_MAX), email = text(v.email, EMAIL_MAX), typed = text(v.phone, PHONE_MAX);
    if (!name || company === null || email === null || typed === null) return null;
    const phone = typed ? parseInternationalPhone(typed) : null;
    if ((typed && !phone) || (email && !EMAIL.test(email)) || (!phone && !email)) return null;
    out.push({ card: { name, ...(company ? { company } : {}), phones: phone ? [{ phone: `+${phone}` }] : [], ...(email ? { emails: [email] } : {}) } });
  }
  return out;
}

/** The cards of a received message (Meta's `contacts`), cut to size. A card with nothing we show is left out. */
export function receivedContactCards(value: unknown): ContactCard[] {
  return list(value).slice(0, RECEIVED_CARDS_MAX).flatMap((item) => {
    const card = record(item), name = record(card.name), company = clean(record(card.org).company, NAME_MAX);
    const phones = list(card.phones).slice(0, RECEIVED_PHONES_MAX).flatMap((entry) => {
      const phone = clean(record(entry).phone, PHONE_MAX), waId = record(entry).wa_id;
      const id = typeof waId === 'string' && /^\d{5,20}$/.test(waId) ? waId : '';
      return phone || id ? [{ phone: phone || `+${id}`, ...(id ? { wa_id: id } : {}) }] : [];
    });
    const emails = list(card.emails).slice(0, RECEIVED_PHONES_MAX).map((entry) => clean(record(entry).email, EMAIL_MAX)).filter(Boolean);
    const shown = clean(name.formatted_name, NAME_MAX) || clean([name.first_name, name.last_name].filter((part) => typeof part === 'string').join(' '), NAME_MAX);
    return shown || company || phones.length || emails.length
      ? [{ name: shown, ...(company ? { company } : {}), phones, ...(emails.length ? { emails } : {}) }] : [];
  });
}

/**
 * The names, for content_text and the chat list; null when no card has one. A number used as a name is left out and one
 * inside a name is masked, for everyone: these texts are stored once and not masked again when they are read.
 */
export function contactCardsText(cards: readonly ContactCard[]): string | null {
  return maskPhonesInText(cards.map((card) => [card.name, card.company].find((text) => text && !/^[+\d\s().\u2010\u2011-]+$/.test(text)))
    .filter(Boolean).join(', ')) || null;
}

/** Whether a message's interactive_payload is contact cards. */
export function isContactCards(payload: unknown): payload is { contacts: unknown[] } {
  return Array.isArray(record(payload).contacts);
}

/** Meta's `contacts` for a send. first_name goes along: older versions of the API refuse a name with formatted_name alone. */
export function metaContacts(cards: readonly ContactCard[]) {
  return cards.map((card) => ({
    name: { formatted_name: card.name, first_name: card.name },
    ...(card.company ? { org: { company: card.company } } : {}),
    ...(card.phones.length ? { phones: card.phones.map((p) => ({ phone: p.phone, ...(p.wa_id ? { wa_id: p.wa_id } : {}) })) } : {}),
    ...(card.emails?.length ? { emails: card.emails.map((email) => ({ email })) } : {}),
  }));
}
