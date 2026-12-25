// Calendly's webhook: the signature check and the fixed mapping of invitee.created / invitee.canceled. Pure.
// To confirm with Calendly's "View sample payload" before the switch goes on: the shape of payload.scheduled_event,
// payload.text_reminder_number and payload.questions_and_answers. A missing start is skipped as no_time.
import { createHmac, timingSafeEqual } from 'node:crypto';

import { email, httpsUrl, instant, obj, phoneOf, text, type MappedBooking, type MappingOptions } from './booking';
import { SIGNATURE_TOLERANCE_S } from './config';

/** `Calendly-Webhook-Signature: t=<unix seconds>,v1=<hex>`: HMAC-SHA256 of "<t>." and the raw body. Never throws. */
export function verifyCalendlySignature(header: string | null, rawBody: Buffer, key: string, nowMs: number): boolean {
  if (!header || header.length > 500 || !key) return false;
  const parts = new Map(header.split(',').map((part) => {
    const at = part.indexOf('=');
    return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
  }));
  const t = parts.get('t') ?? '';
  const signature = parts.get('v1') ?? '';
  if (!/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > SIGNATURE_TOLERANCE_S) return false;
  const expected = createHmac('sha256', key).update(`${t}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

const PHONE_QUESTION = /phone|mobile|whats\s?app|contact number/i;
const inviteeUri = (v: unknown): string | null =>
  typeof v === 'string' && v.length <= 300 && /^https:\/\/api\.calendly\.com\/[^\s\0]+$/.test(v) ? v : null;

function phoneAnswer(payload: Record<string, unknown>, phoneField: string | null): unknown {
  const answers = (Array.isArray(payload.questions_and_answers) ? payload.questions_and_answers : []).map(obj);
  if (phoneField) {
    const wanted = phoneField.trim().toLowerCase();
    return answers.find((a) => text(a.question, 1000)?.toLowerCase() === wanted)?.answer;
  }
  return text(payload.text_reminder_number, 60)
    ?? answers.find((a) => PHONE_QUESTION.test(text(a.question, 1000) ?? '') && text(a.answer, 60))?.answer;
}

export function mapCalendlyInvitee(body: Record<string, unknown>, options: MappingOptions): MappedBooking {
  if (body.event !== 'invitee.created' && body.event !== 'invitee.canceled') return { kind: 'ignore' };
  const payload = obj(body.payload);
  const externalId = inviteeUri(payload.uri);
  if (!externalId) return { kind: 'skip', reason: 'no_id' };
  const event = obj(payload.scheduled_event);
  const fullName = [text(payload.first_name, 120), text(payload.last_name, 120)].filter(Boolean).join(' ');
  return {
    kind: body.event === 'invitee.created' ? 'booked' : 'cancelled',
    externalId,
    previousExternalId: body.event === 'invitee.created' ? inviteeUri(payload.old_invitee) : null,
    rescheduled: body.event === 'invitee.canceled' && payload.rescheduled === true,
    startAt: instant(event.start_time),
    endAt: instant(event.end_time),
    serviceName: text(event.name, 120),
    meetingUrl: httpsUrl(obj(event.location).join_url),
    ...phoneOf(phoneAnswer(payload, options.phoneField), options.defaultCountryCode),
    name: text(payload.name, 120) ?? text(fullName, 120),
    email: email(payload.email),
  };
}
