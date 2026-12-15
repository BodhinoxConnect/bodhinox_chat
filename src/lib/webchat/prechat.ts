// V1.2 website chat (v1.2-w5): the pre-chat form of a widget (web_widgets.prechat_form), as pure
// helpers shared by the server, Settings and the chat frame (no node imports).
//
//   parsePrechatForm    the stored value, tolerant: anything malformed is the OFF form
//   parsePrechatInput   an admin's PATCH, strict: unknown keys and bad values are refused (null)
//   publicPrechat       what a visitor may see (no custom field ids, no history)
//   requirementsOf      what "before" mode asks before the first message
//   parseDetails        what a visitor typed, against the form (POST details)
//
// Nothing is inferred: consent counts only for an exact `true` with the version of the wording the
// visitor was shown.
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';

export const PRECHAT_MODES = ['off', 'before', 'after'] as const;
export type PrechatMode = (typeof PRECHAT_MODES)[number];
export const FIELD_MODES = ['off', 'optional', 'required'] as const;
export type FieldMode = (typeof FIELD_MODES)[number];
export const PRECHAT_FIELDS = ['name', 'email', 'phone'] as const;
export type PrechatField = (typeof PRECHAT_FIELDS)[number];

export const MAX_QUESTIONS = 5;
export const MAX_STARTERS = 4;
export const MAX_CONSENT_HISTORY = 10;
export const QUESTION_LABEL_MAX = 120;
export const STARTER_MAX = 80;
export const CONSENT_TEXT_MAX = 500;
export const OPT_IN_TEXT_MAX = 300;
export const POLICY_URL_MAX = 500;
export const NAME_MAX = 120;
export const EMAIL_MAX = 254;
export const PHONE_MAX = 32;
export const ANSWER_MAX = 500;

export interface PrechatQuestion { id: string; label: string; field_id: string; required: boolean }
export interface ConsentWording { version: string; text: string; policy_url: string | null }
export interface PrechatForm {
  mode: PrechatMode;
  fields: Record<PrechatField, FieldMode>;
  questions: PrechatQuestion[];
  consent: { enabled: boolean; text: string; policy_url: string | null; version: string };
  /** Earlier wordings, newest first (written by the server only), so an old version can still be read. */
  consent_history: (ConsentWording & { replaced_at: string })[];
  whatsapp_opt_in: { enabled: boolean; text: string };
  starters: string[];
}
/** What an admin sends: everything but the version and the history, which the server computes. */
export type PrechatInput = Omit<PrechatForm, 'consent' | 'consent_history'> & { consent: Omit<PrechatForm['consent'], 'version'> };

export interface PublicPrechat {
  mode: PrechatMode;
  fields: Record<PrechatField, FieldMode>;
  questions: { id: string; label: string; required: boolean }[];
  consent: PrechatForm['consent'];
  whatsapp_opt_in: { enabled: boolean; text: string };
  starters: string[];
}

export function offForm(): PrechatForm {
  return {
    mode: 'off', fields: { name: 'off', email: 'off', phone: 'off' }, questions: [],
    consent: { enabled: false, text: '', policy_url: null, version: '' }, consent_history: [],
    whatsapp_opt_in: { enabled: false, text: '' }, starters: [],
  };
}

type Bag = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUESTION_ID = /^q[1-5]$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LONE_SURROGATE = /\p{Cs}/u;

class Refused extends Error {}
const refuse = (): never => { throw new Refused(); };

/** An object with only these keys; a missing section reads as {}. */
function bag(value: unknown, keys: readonly string[]): Bag {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse();
  if (Object.keys(value).some((key) => !keys.includes(key))) return refuse();
  return value as Bag;
}
function text(value: unknown, min: number, max: number, lines = false): string {
  if (value === undefined && min === 0) return '';
  if (typeof value !== 'string') return refuse();
  const out = (lines ? value.replace(/\r\n/g, '\n') : value).trim();
  if (out.length < min || out.length > max || LONE_SURROGATE.test(out)) return refuse();
  if (CONTROL.test(lines ? out.replace(/\n/g, '') : out)) return refuse();
  return out;
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  return allowed.includes(value as T) ? value as T : refuse();
}
function flag(value: unknown): boolean {
  if (value === undefined) return false;
  return typeof value === 'boolean' ? value : refuse();
}
function list(value: unknown, max: number): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) && value.length <= max ? value : refuse();
}

/** A plain https:// address (no user info), or null when it is not one. */
export function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > POLICY_URL_MAX || CONTROL.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.href.length <= POLICY_URL_MAX ? url.href : null;
  } catch {
    return null;
  }
}

function policyUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return httpsUrl(value) ?? refuse();
}

function readForm(raw: unknown, stored: boolean): PrechatForm {
  const top = bag(raw, ['mode', 'fields', 'questions', 'consent', 'whatsapp_opt_in', 'starters', ...(stored ? ['consent_history'] : [])]);
  const fields = bag(top.fields, PRECHAT_FIELDS);
  const consent = bag(top.consent, ['enabled', 'text', 'policy_url', ...(stored ? ['version'] : [])]);
  const optIn = bag(top.whatsapp_opt_in, ['enabled', 'text']);
  const consentOn = flag(consent.enabled);
  const optInOn = flag(optIn.enabled);
  const form: PrechatForm = {
    mode: oneOf(top.mode, PRECHAT_MODES, 'off'),
    fields: {
      name: oneOf(fields.name, FIELD_MODES, 'off'),
      email: oneOf(fields.email, FIELD_MODES, 'off'),
      phone: oneOf(fields.phone, FIELD_MODES, 'off'),
    },
    questions: list(top.questions, MAX_QUESTIONS).map((item) => {
      const q = bag(item, ['id', 'label', 'field_id', 'required']);
      if (typeof q.id !== 'string' || !QUESTION_ID.test(q.id)) return refuse();
      if (typeof q.field_id !== 'string' || !UUID.test(q.field_id)) return refuse();
      return { id: q.id, label: text(q.label, 1, QUESTION_LABEL_MAX), field_id: q.field_id.toLowerCase(), required: flag(q.required) };
    }),
    consent: {
      enabled: consentOn, text: text(consent.text, consentOn ? 1 : 0, CONSENT_TEXT_MAX, true), policy_url: policyUrl(consent.policy_url),
      version: stored ? text(consent.version, consentOn ? 1 : 0, 64) : '',
    },
    consent_history: list(top.consent_history, MAX_CONSENT_HISTORY).map((item) => {
      const h = bag(item, ['version', 'text', 'policy_url', 'replaced_at']);
      return { version: text(h.version, 1, 64), text: text(h.text, 0, CONSENT_TEXT_MAX, true), policy_url: policyUrl(h.policy_url),
        replaced_at: text(h.replaced_at, 1, 40) };
    }),
    whatsapp_opt_in: { enabled: optInOn, text: text(optIn.text, optInOn ? 1 : 0, OPT_IN_TEXT_MAX, true) },
    starters: list(top.starters, MAX_STARTERS).map((item) => text(item, 1, STARTER_MAX)),
  };
  if (new Set(form.questions.map((q) => q.id)).size !== form.questions.length) return refuse();
  // Two questions on one contact field would fight over it.
  if (new Set(form.questions.map((q) => q.field_id)).size !== form.questions.length) return refuse();
  if (form.mode !== 'off' && !asksAnything(form)) return refuse();
  return form;
}

const asksAnything = (form: Pick<PrechatForm, 'fields' | 'questions' | 'consent'>) =>
  PRECHAT_FIELDS.some((name) => form.fields[name] !== 'off') || form.questions.length > 0 || form.consent.enabled;

/** The stored form; `{}` and anything malformed are the OFF form (no questions, no starters). */
export function parsePrechatForm(raw: unknown): PrechatForm {
  try {
    return readForm(raw, true);
  } catch {
    return offForm();
  }
}

/** An admin's form (PATCH prechat_form), or null: strict, and a version or history sent by the client is refused. */
export function parsePrechatInput(body: unknown): PrechatInput | null {
  if (!body || typeof body !== 'object') return null;
  try {
    const form = readForm(body, false);
    return {
      mode: form.mode, fields: form.fields, questions: form.questions,
      consent: { enabled: form.consent.enabled, text: form.consent.text, policy_url: form.consent.policy_url },
      whatsapp_opt_in: form.whatsapp_opt_in, starters: form.starters,
    };
  } catch {
    return null;
  }
}

/** What the chat frame gets: never a custom field id, never earlier wordings. */
export function publicPrechat(form: PrechatForm): PublicPrechat {
  return {
    mode: form.mode,
    fields: { ...form.fields },
    questions: form.questions.map(({ id, label, required }) => ({ id, label, required })),
    consent: form.consent.enabled ? { ...form.consent } : { enabled: false, text: '', policy_url: null, version: '' },
    whatsapp_opt_in: form.whatsapp_opt_in.enabled && form.fields.phone !== 'off'
      ? { ...form.whatsapp_opt_in } : { enabled: false, text: '' },
    starters: [...form.starters],
  };
}

/** What a visitor must have given before the first message in "before" mode. */
export function requirementsOf(form: PrechatForm): { consent: boolean; lead: boolean } {
  if (form.mode !== 'before') return { consent: false, lead: false };
  return {
    consent: form.consent.enabled,
    lead: PRECHAT_FIELDS.some((name) => form.fields[name] === 'required') || form.questions.some((q) => q.required),
  };
}

/**
 * Whether a consent given at `at` for `version` still covers the form: the current wording, or an
 * earlier one the visitor still had open when it was replaced (agreed to after the replacement).
 */
export function consentCovers(form: PrechatForm, version: string | null, at: Date): boolean {
  if (!version) return false;
  if (version === form.consent.version) return true;
  const old = form.consent_history.find((item) => item.version === version);
  return old !== undefined && at.getTime() >= Date.parse(old.replaced_at);
}

/** One line a visitor typed: controls and line breaks become spaces, trimmed; null when not text or it holds NUL. */
export function cleanLine(value: unknown): string | null {
  if (typeof value !== 'string' || value.includes('\u0000') || LONE_SURROGATE.test(value)) return null;
  return value.replace(CONTROLS, ' ').trim();
}

/** name@host.tld, at most 254 characters, no spaces. A scan, not a regex that can backtrack. */
export function isEmail(value: string): boolean {
  if (!value || value.length > EMAIL_MAX || /\s/.test(value)) return false;
  const parts = value.split('@');
  if (parts.length !== 2 || !parts[0]) return false;
  const labels = parts[1].split('.');
  return labels.length >= 2 && labels.every(Boolean);
}

/** A phone typed with its country code (+...), as digits; else null. */
export const typedPhone = (value: string): string | null => (value.length <= PHONE_MAX ? parseInternationalPhone(value) : null);

export interface VisitorDetails {
  name: string | null;
  email: string | null;
  /** Digits only, unverified. */
  phone: string | null;
  answers: { fieldId: string; value: string }[];
  /** The wording the visitor agreed to; null = no consent given. */
  consentVersion: string | null;
  whatsappOptIn: boolean;
}

/**
 * POST details against the widget's form. Fields that are off and answers to unknown questions are
 * ignored. `consent_version` names the wording the visitor saw: the current one or, when the owner
 * saved a new text while the chat was open, an earlier one still on record.
 */
export function parseDetails(body: Record<string, unknown>, form: PrechatForm):
  { ok: true; details: VisitorDetails } | { ok: false; code: 'invalid' | 'consent_required' } {
  const invalid = { ok: false as const, code: 'invalid' as const };
  let consentVersion: string | null = null;
  if (form.consent.enabled) {
    const seen = body.consent_version;
    const known = seen === form.consent.version || form.consent_history.some((item) => item.version === seen);
    if (body.consent !== true || typeof seen !== 'string' || !known) return { ok: false, code: 'consent_required' };
    consentVersion = seen;
  }
  const read = (value: unknown, required: boolean, max: number): string | null | undefined => {
    const line = value === undefined || value === null ? '' : cleanLine(value);
    if (line === null || line.length > max) return undefined;
    if (!line) return required ? undefined : null;
    return line;
  };
  const values: Record<PrechatField, string | null> = { name: null, email: null, phone: null };
  const max = { name: NAME_MAX, email: EMAIL_MAX, phone: PHONE_MAX };
  for (const field of PRECHAT_FIELDS) {
    if (form.fields[field] === 'off') continue;
    const value = read(body[field], form.fields[field] === 'required', max[field]);
    if (value === undefined) return invalid;
    values[field] = value;
  }
  if (values.email && !isEmail(values.email)) return invalid;
  if (values.phone) {
    const digits = typedPhone(values.phone);
    if (!digits) return invalid;
    values.phone = digits;
  }
  const given = body.answers === undefined || body.answers === null ? {} : body.answers;
  if (typeof given !== 'object' || Array.isArray(given)) return invalid;
  const answers: VisitorDetails['answers'] = [];
  for (const question of form.questions) {
    const raw = Object.prototype.hasOwnProperty.call(given, question.id) ? (given as Bag)[question.id] : undefined;
    const value = read(raw, question.required, ANSWER_MAX);
    if (value === undefined) return invalid;
    if (value) answers.push({ fieldId: question.field_id, value });
  }
  return {
    ok: true,
    details: {
      ...values, answers, consentVersion,
      whatsappOptIn: form.whatsapp_opt_in.enabled && body.whatsapp_opt_in === true && values.phone !== null,
    },
  };
}
