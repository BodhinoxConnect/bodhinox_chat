// v2.2-f website pop-ups: the stored shape, what a page gets, and the "CODE <8 characters>" a visitor's WhatsApp message
// carries. One pure module for the server, the Settings tab and the pop-up script (which bundles it by relative path), so it
// imports only ./display-rules. Nothing here sends anything: a pop-up only opens WhatsApp on the visitor's own device.
import {
  DEFAULT_DISPLAY_RULES, pageAllowed, parseDisplayRules, parseDisplayRulesInput, parsePublicDisplay, type DeviceRule, type PageRules,
} from './display-rules';

export const POPUP_KINDS = ['welcome', 'timed', 'exit_intent', 'coupon'] as const;
export type PopupKind = (typeof POPUP_KINDS)[number];

export interface PopupContent {
  headline: string;
  body: string;
  /** '' = the built-in button text in the widget's language. */
  button_label: string;
  /** Shown on the coupon kind only. */
  badge: string;
  fine_print: string;
  /** Offers an optional phone number field; what is typed is never verified and never messaged. */
  collect_phone: boolean;
}

export interface PopupRules {
  pages: PageRules;
  devices: DeviceRule;
  after_seconds: number | null;
  scroll_percent: number | null;
  /** A closed or used pop-up stays away from that visitor for this many days. */
  repeat_days: number;
}

/** What an admin saves. */
export interface PopupInput {
  name: string;
  kind: PopupKind;
  enabled: boolean;
  whatsapp_config_id: string;
  content: PopupContent;
  rules: PopupRules;
  message_text: string;
  reply_text: string;
}
export type PopupPatch = Partial<PopupInput & { position: number }>;
export interface WebPopup extends PopupInput { id: string; position: number }

/** One pop-up as the script on the customer's site gets it. */
export interface PublicPopup {
  id: string;
  kind: PopupKind;
  headline: string;
  body: string;
  button: string;
  badge: string;
  fine_print: string;
  phone: boolean;
  pages: PageRules;
  devices: DeviceRule;
  seconds: number | null;
  scroll: number | null;
  repeat_days: number;
}

export const POPUP_LIMITS = { name: 80, headline: 80, body: 300, button: 40, badge: 24, finePrint: 200, message: 200, reply: 1000 } as const;
export const REPEAT_DAYS_MAX = 90;
export const REPEAT_DAYS_DEFAULT = 7;
const POSITION_MAX = 9;
// The column check is 16 KB of jsonb, which 30 long patterns in a non-Latin script can pass.
const RULES_BYTES = 14_000;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Control characters (but \n where lines are allowed) and lone surrogates, which PostgreSQL refuses.
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const isKind = (v: unknown): v is PopupKind => POPUP_KINDS.indexOf(v as PopupKind) >= 0;
const isDays = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= REPEAT_DAYS_MAX;

/** Trimmed text of min..max UTF-16 units, or null; line breaks only where `lines` allows them. */
function clean(v: unknown, min: number, max: number, lines = false): string | null {
  if (typeof v !== 'string') return null;
  const text = v.replace(/\r\n?/g, '\n').trim();
  return text.length >= min && text.length <= max && !UNSAFE.test(text) && (lines || text.indexOf('\n') < 0) ? text : null;
}

const hasExactly = (v: unknown, keys: readonly string[]): v is Obj =>
  isObj(v) && Object.keys(v).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(v, key));

function contentInput(v: unknown): PopupContent | null {
  if (!hasExactly(v, ['headline', 'body', 'button_label', 'badge', 'fine_print', 'collect_phone'])) return null;
  const headline = clean(v.headline, 1, POPUP_LIMITS.headline), body = clean(v.body, 0, POPUP_LIMITS.body, true);
  const button = clean(v.button_label, 0, POPUP_LIMITS.button), badge = clean(v.badge, 0, POPUP_LIMITS.badge);
  const fine = clean(v.fine_print, 0, POPUP_LIMITS.finePrint, true);
  if (headline === null || body === null || button === null || badge === null || fine === null || typeof v.collect_phone !== 'boolean') return null;
  return { headline, body, button_label: button, badge, fine_print: fine, collect_phone: v.collect_phone };
}

function rulesInput(v: unknown): PopupRules | null {
  if (!hasExactly(v, ['pages', 'devices', 'after_seconds', 'scroll_percent', 'repeat_days']) || !isDays(v.repeat_days)) return null;
  // The widget's own strict reader checks the pages, the device and the two triggers.
  const read = parseDisplayRulesInput({ ...DEFAULT_DISPLAY_RULES, pages: v.pages, devices: v.devices,
    auto_open: { after_seconds: v.after_seconds, scroll_percent: v.scroll_percent } });
  if (!read) return null;
  const rules = { pages: read.pages, devices: read.devices, ...read.auto_open, repeat_days: v.repeat_days };
  return new TextEncoder().encode(JSON.stringify(rules)).length <= RULES_BYTES ? rules : null;
}

/** Every field an admin may write, each with its strict reader (null = refused). */
const FIELDS: { [K in keyof Required<PopupPatch>]: (v: unknown) => Required<PopupPatch>[K] | null } = {
  name: (v) => clean(v, 1, POPUP_LIMITS.name),
  kind: (v) => (isKind(v) ? v : null),
  enabled: (v) => (typeof v === 'boolean' ? v : null),
  position: (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= POSITION_MAX ? v : null),
  whatsapp_config_id: (v) => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null),
  content: contentInput,
  rules: rulesInput,
  message_text: (v) => clean(v, 1, POPUP_LIMITS.message),
  reply_text: (v) => clean(v, 1, POPUP_LIMITS.reply, true),
};
const INPUT_KEYS = ['name', 'kind', 'enabled', 'whatsapp_config_id', 'content', 'rules', 'message_text', 'reply_text'];

/** PATCH: any of the fields, at least one; null when one is unknown or not valid. */
export function parsePopupPatch(body: unknown): PopupPatch | null {
  if (!isObj(body) || !Object.keys(body).length) return null;
  const out: Obj = {};
  for (const [key, value] of Object.entries(body)) {
    if (!Object.prototype.hasOwnProperty.call(FIELDS, key)) return null;
    const read = FIELDS[key as keyof typeof FIELDS](value);
    if (read === null) return null;
    out[key] = read;
  }
  return out as PopupPatch;
}

/** POST: the whole pop-up, with exactly its keys; null when any part is missing, unknown or not valid. */
export function parsePopupInput(body: unknown): PopupInput | null {
  return hasExactly(body, INPUT_KEYS) ? parsePopupPatch(body) as PopupInput | null : null;
}

/** A stored row; each malformed field falls back to its own default. */
export function parsePopupRow(row: Obj): WebPopup {
  const content = obj(row.content), rules = obj(row.rules);
  const read = parseDisplayRules({ pages: rules.pages, devices: rules.devices,
    auto_open: { after_seconds: rules.after_seconds, scroll_percent: rules.scroll_percent } });
  const text = (v: unknown, max: number) => clean(v, 0, max, true) ?? '';
  return {
    id: String(row.id), position: FIELDS.position(row.position) ?? 0,
    name: text(row.name, POPUP_LIMITS.name), kind: isKind(row.kind) ? row.kind : 'timed', enabled: row.enabled === true,
    whatsapp_config_id: String(row.whatsapp_config_id ?? ''),
    content: { headline: text(content.headline, POPUP_LIMITS.headline), body: text(content.body, POPUP_LIMITS.body),
      button_label: text(content.button_label, POPUP_LIMITS.button), badge: text(content.badge, POPUP_LIMITS.badge),
      fine_print: text(content.fine_print, POPUP_LIMITS.finePrint), collect_phone: content.collect_phone === true },
    rules: { pages: read.pages, devices: read.devices, ...read.auto_open,
      repeat_days: isDays(rules.repeat_days) ? rules.repeat_days : REPEAT_DAYS_DEFAULT },
    message_text: text(row.message_text, POPUP_LIMITS.message), reply_text: text(row.reply_text, POPUP_LIMITS.reply),
  };
}

/** What a page gets: never the reply text, the message text, the name or the number. */
export function publicPopup(popup: WebPopup, builtInButton: string): PublicPopup {
  const { content, rules } = popup;
  return {
    id: popup.id, kind: popup.kind, headline: content.headline, body: content.body, button: content.button_label || builtInButton,
    badge: popup.kind === 'coupon' ? content.badge : '', fine_print: content.fine_print, phone: content.collect_phone,
    pages: rules.pages, devices: rules.devices, seconds: rules.after_seconds, scroll: rules.scroll_percent, repeat_days: rules.repeat_days,
  };
}

/** The script's reader of that list: never throws; an entry it cannot use is dropped. */
export function parsePublicPopups(raw: unknown): PublicPopup[] {
  const out: PublicPopup[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const v = obj(item);
    const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 400) : '');
    if (typeof v.id !== 'string' || !UUID.test(v.id) || !isKind(v.kind) || !text(v.headline) || !text(v.button)) continue;
    const { pages, devices, auto } = parsePublicDisplay({ pages: v.pages, devices: v.devices, auto: { seconds: v.seconds, scroll: v.scroll } });
    out.push({ id: v.id, kind: v.kind, headline: text(v.headline), body: text(v.body), button: text(v.button), badge: text(v.badge),
      fine_print: text(v.fine_print), phone: v.phone === true, pages, devices, seconds: auto.seconds, scroll: auto.scroll,
      repeat_days: isDays(v.repeat_days) ? v.repeat_days : REPEAT_DAYS_DEFAULT });
  }
  return out;
}

/** Whether the pop-up may show on this page for this visitor's device. */
export function popupHere(popup: Pick<PublicPopup, 'pages' | 'devices' | 'kind'>, at: { path: string; mobile: boolean }): boolean {
  return pageAllowed(popup.pages, at.path) && (popup.devices === 'all' || (popup.devices === 'mobile') === at.mobile)
    && !(popup.kind === 'exit_intent' && at.mobile);
}

/** What makes the pop-up appear: a welcome after 1 s; timed and coupon by their rules, 5 s when neither is set; else leaving. */
export function popupTrigger(popup: Pick<PublicPopup, 'kind' | 'seconds' | 'scroll'>): { seconds: number | null; scroll: number | null; exit: boolean } {
  if (popup.kind === 'exit_intent') return { seconds: null, scroll: null, exit: true };
  if (popup.kind === 'welcome') return { seconds: 1, scroll: null, exit: false };
  return { seconds: popup.seconds ?? (popup.scroll === null ? 5 : null), scroll: popup.scroll, exit: false };
}

/** The days between two dayKey() values are fewer than `repeatDays`; anything that is not a day counts as long ago. */
export function withinDays(day: string | null, today: string, repeatDays: number): boolean {
  const from = Date.parse(day ?? ''), to = Date.parse(today);
  // A day ahead of today (the clock was changed) counts as today.
  return from === from && (to - from) / 86_400_000 < repeatDays;
}

/** Without I, O, 0 and 1, which people mix up. */
export const POPUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const POPUP_CODE = /^[A-HJ-NP-Z2-9]{8}$/;
const POPUP_CODE_AT_END = /(?:^|\s)CODE ([A-HJ-NP-Z2-9]{8})$/;

/** The code of a "... CODE <8 characters>" message; it must end the message. */
export function parsePopupCodeMessage(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || text.length > 2000) return null;
  return POPUP_CODE_AT_END.exec(text.trim().toUpperCase().replace(/\s+/g, ' '))?.[1] ?? null;
}

/** The text WhatsApp opens with. */
export const popupCodeMessage = (intro: string, code: string): string => `${intro.slice(0, POPUP_LIMITS.message)} CODE ${code}`;
