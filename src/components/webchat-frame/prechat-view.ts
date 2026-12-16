// v1.2-w5 chat frame: what the pre-chat form asks and when it shows, as pure functions.
import { isEmail, PRECHAT_FIELDS, typedPhone, type PublicPrechat } from '@/lib/webchat/prechat';

export interface PrechatViewInput {
  prechat: PublicPrechat;
  /** null = a returning visitor whose session has not answered yet. */
  hasChat: boolean | null;
  done: boolean;
  dismissed: boolean;
  /** A message went out while this frame was open. */
  sentNow: boolean;
  items: number;
}

/**
 * gate: "before" mode replaces the conversation with the form ('wait' until it is known whether the
 * visitor already has a chat; a chat that exists is never blocked). card: "after" mode shows the form
 * under the conversation once a message went out. starters: only on an empty chat that is not gated.
 */
export function prechatView({ prechat, hasChat, done, dismissed, sentNow, items }: PrechatViewInput):
  { gate: 'form' | 'wait' | null; card: boolean; starters: boolean } {
  const gate = prechat.mode === 'before' && !done && hasChat !== true ? (hasChat === null ? 'wait' : 'form') : null;
  return {
    gate,
    card: prechat.mode === 'after' && !done && !dismissed && sentNow,
    starters: !gate && prechat.starters.length > 0 && hasChat === false && items === 0,
  };
}

export type DetailsValues = Record<string, string>;
export type DetailsError = 'fieldRequired' | 'emailInvalid' | 'phoneInvalid' | 'consentRequired';

/** Problems by field id (name, email, phone, q1..q5, consent), in the order they are shown. */
export function detailsErrors(prechat: PublicPrechat, values: DetailsValues, consent: boolean): Record<string, DetailsError> {
  const errors: Record<string, DetailsError> = {};
  for (const field of PRECHAT_FIELDS) {
    const value = (values[field] ?? '').trim();
    if (prechat.fields[field] === 'off') continue;
    if (!value) { if (prechat.fields[field] === 'required') errors[field] = 'fieldRequired'; continue; }
    if (field === 'email' && !isEmail(value)) errors[field] = 'emailInvalid';
    if (field === 'phone' && !typedPhone(value)) errors[field] = 'phoneInvalid';
  }
  for (const q of prechat.questions) if (q.required && !(values[q.id] ?? '').trim()) errors[q.id] = 'fieldRequired';
  if (prechat.consent.enabled && !consent) errors.consent = 'consentRequired';
  return errors;
}

/** The POST details body: only what the form asks and the visitor filled in. */
export function detailsBody(prechat: PublicPrechat, values: DetailsValues, consent: boolean, optIn: boolean, website: string): Record<string, unknown> {
  const body: Record<string, unknown> = { website };
  const put = (target: Record<string, unknown>, id: string) => { const value = (values[id] ?? '').trim(); if (value) target[id] = value; };
  for (const field of PRECHAT_FIELDS) if (prechat.fields[field] !== 'off') put(body, field);
  const answers: Record<string, unknown> = {};
  for (const q of prechat.questions) put(answers, q.id);
  if (Object.keys(answers).length) body.answers = answers;
  // The version of the wording on screen, so the record names exactly what the visitor agreed to.
  if (prechat.consent.enabled && consent) { body.consent = true; body.consent_version = prechat.consent.version; }
  if (prechat.whatsapp_opt_in.enabled && optIn) body.whatsapp_opt_in = true;
  return body;
}
