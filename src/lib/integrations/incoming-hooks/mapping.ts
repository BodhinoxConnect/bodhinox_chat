// Incoming webhook links: the field mapping (pure). A mapping only names where a value sits in the posted body
// ("lead.phone", "items.0.name"); nothing in it is ever evaluated.
import { parseImportPhone, parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import type { HookReason } from './config';

export type HookInputCode =
  | 'invalid_mapping' | 'invalid_name' | 'invalid_action' | 'invalid_cap' | 'invalid_country_code' | 'invalid_sample'
  | 'template_not_found' | 'flow_not_found' | 'field_not_found' | 'number_not_found' | 'hook_limit';

/** A refused link setting; `code` is translated by the browser (IncomingHooks.errors). */
export class HookInputError extends Error {
  constructor(public readonly code: HookInputCode) {
    super(code);
    this.name = 'HookInputError';
  }
}

export interface HookMapping {
  phone: string;
  name?: string;
  email?: string;
  /** A value that identifies one submission (an order or lead id): posted twice, it counts once. */
  dedupe?: string;
  consent?: { path: string; truthy: string[] };
  custom_fields?: { field_id: string; path: string }[];
  /** Template body values by position: {"1": path, ...}. */
  variables?: Record<string, string>;
}

/** The mapped values of one post: all that is ever stored of it. */
export interface HookFields {
  phone: string | null;
  name: string | null;
  email: string | null;
  consent: boolean | null;
  dedupe: string | null;
  variables: string[];
  /** Custom field id -> value; missing values are left out. */
  custom: Record<string, string>;
}

const SEGMENT = /^[A-Za-z0-9_ -]{1,64}$/;
const INDEX = /^\d{1,2}$/;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VARIABLE = /^(?:[1-9]|1\d|20)$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const KEYS = new Set(['phone', 'name', 'email', 'dedupe', 'consent', 'custom_fields', 'variables']);
const MAX_MAPPING_CHARS = 8_000;
export const DEFAULT_TRUTHY = ['true', 'yes', '1', 'on', 'y'];
export const MAX_CUSTOM_FIELDS = 20;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** One to six dot-separated field names or list positions; never a prototype key. */
export function isPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  return parts.length <= 6 && parts.every((p) => SEGMENT.test(p) && !FORBIDDEN.has(p));
}

/** Validates a mapping strictly and returns a clean copy; throws HookInputError('invalid_mapping'). */
export function parseMapping(value: unknown): HookMapping {
  const bad = () => new HookInputError('invalid_mapping');
  const path = (v: unknown): string => {
    const trimmed = typeof v === 'string' ? v.trim() : v;
    if (!isPath(trimmed)) throw bad();
    return trimmed;
  };
  if (!isObject(value) || Object.keys(value).some((k) => !KEYS.has(k))) throw bad();
  const out: HookMapping = { phone: path(value.phone) };
  for (const key of ['name', 'email', 'dedupe'] as const) if (value[key] !== undefined) out[key] = path(value[key]);
  if (value.consent !== undefined) {
    const c = value.consent;
    if (!isObject(c) || Object.keys(c).some((k) => k !== 'path' && k !== 'truthy')) throw bad();
    const raw = c.truthy === undefined ? DEFAULT_TRUTHY : c.truthy;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) throw bad();
    const truthy = raw.map((v) => (typeof v === 'string' ? cleanText(v, 101).toLowerCase() : ''));
    if (truthy.some((v) => !v || v.length > 100)) throw bad();
    out.consent = { path: path(c.path), truthy: [...new Set(truthy)] };
  }
  if (value.custom_fields !== undefined) {
    const list = value.custom_fields;
    if (!Array.isArray(list) || list.length > MAX_CUSTOM_FIELDS) throw bad();
    out.custom_fields = list.map((item) => {
      if (!isObject(item) || Object.keys(item).some((k) => k !== 'field_id' && k !== 'path')
        || typeof item.field_id !== 'string' || !UUID.test(item.field_id)) throw bad();
      return { field_id: item.field_id.toLowerCase(), path: path(item.path) };
    });
    if (new Set(out.custom_fields.map((f) => f.field_id)).size !== list.length) throw bad();
  }
  if (value.variables !== undefined) {
    if (!isObject(value.variables)) throw bad();
    const entries = Object.entries(value.variables);
    if (entries.some(([k]) => !VARIABLE.test(k))) throw bad();
    out.variables = Object.fromEntries(entries.map(([k, v]) => [k, path(v)]));
  }
  if (JSON.stringify(out).length > MAX_MAPPING_CHARS) throw bad();
  return out;
}

/** Trimmed, cut to `max` characters, without what PostgreSQL text cannot hold (NUL, half an emoji). */
function cleanText(value: string, max: number): string {
  return value.replaceAll('\u0000', '').trim().slice(0, max).replace(/\p{Surrogate}/gu, '');
}

/** The value at `path` as text, or null when it is missing or is not a plain value. Own keys only. */
export function readPath(body: unknown, path: string, max = 1_000): string | null {
  if (!isPath(path)) return null;
  let node: unknown = body;
  for (const key of path.split('.')) {
    if (Array.isArray(node)) {
      if (!INDEX.test(key)) return null;
      node = node[Number(key)];
    } else if (isObject(node) && Object.hasOwn(node, key)) node = node[key];
    else return null;
  }
  if (typeof node === 'number' ? !Number.isFinite(node) : typeof node !== 'string' && typeof node !== 'boolean') return null;
  return cleanText(String(node), max) || null;
}

/**
 * `+` and digits, or null. A leading + (or 00) names the country itself. Otherwise the link's default country code
 * is put in front (a number that already starts with it is left alone, as in contact imports); with no default,
 * only 11 to 15 digits are taken as an international number written without the +.
 */
export function normaliseHookPhone(raw: string | null, defaultCountryCode: string | null): string | null {
  if (!raw) return null;
  const compact = raw.replace(/[\s().-]/g, '');
  let digits: string | null;
  if (compact.startsWith('+')) digits = parseInternationalPhone(compact);
  else if (defaultCountryCode) digits = parseImportPhone(compact, defaultCountryCode);
  else {
    const bare = compact.replace(/^0+/, '');
    digits = /^\d{11,15}$/.test(bare) ? parseInternationalPhone(`+${bare}`) : null;
  }
  return digits ? `+${digits}` : null;
}

/** The mapped values of one posted body. */
export function extractFields(mapping: HookMapping, body: unknown, defaultCountryCode: string | null): HookFields {
  const read = (path: string | undefined, max: number) => (path ? readPath(body, path, max) : null);
  const email = read(mapping.email, 320);
  const consent = mapping.consent ? read(mapping.consent.path, 100) : null;
  const variables = mapping.variables ?? {};
  const count = Math.max(0, ...Object.keys(variables).map(Number));
  const custom: Record<string, string> = {};
  for (const { field_id, path } of mapping.custom_fields ?? []) {
    const value = read(path, 1_000);
    if (value !== null) custom[field_id] = value;
  }
  return {
    phone: normaliseHookPhone(read(mapping.phone, 40), defaultCountryCode),
    name: read(mapping.name, 200),
    email: email && EMAIL.test(email) ? email : null,
    consent: consent === null ? null : mapping.consent!.truthy.includes(consent.toLowerCase()),
    dedupe: read(mapping.dedupe, 200),
    // On one line: WhatsApp refuses a template value with a line break, a tab or a run of spaces.
    variables: Array.from({ length: count }, (_, i) => read(variables[String(i + 1)], 1_000)?.replace(/\s+/g, ' ') ?? '-'),
    custom,
  };
}

/**
 * Why this contact gets no template and no flow from a link, or null. Stricter than store events on purpose: an
 * opted-out contact gets nothing, whatever the template's category. Marketing needs a yes in this post or an
 * earlier opt-in. `category` is null for a flow (its own steps apply the rest).
 */
export function consentDecision(input: {
  category: string | null;
  consent: boolean | null;
  contact: { blocked_at: unknown; opted_out_at: unknown; opted_in_at: unknown };
}): HookReason | null {
  if (input.contact.blocked_at) return 'contact_blocked';
  if (input.contact.opted_out_at) return 'contact_opted_out';
  if (input.category?.toUpperCase() === 'MARKETING' && input.consent !== true && !input.contact.opted_in_at) return 'no_marketing_consent';
  return null;
}
