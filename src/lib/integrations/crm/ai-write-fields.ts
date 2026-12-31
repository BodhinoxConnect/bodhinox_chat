// Which CRM fields the AI may propose a new value for (v3.4-e), and which of those may be written without asking. Decided on the server from
// the CRM's own field list; the same functions run when the list is saved, when a proposal is made and again just before the write.
// No server imports: the settings screen may use the types and limits.
import { cleanValue } from './panel-fields';
import type { CrmProvider } from './providers';
import type { CrmAiField } from './types';

export type { CrmAiField } from './types';
export type CrmAiFieldType = CrmAiField['type'];
const TYPES: readonly CrmAiFieldType[] = ['text', 'number', 'choice', 'date'];
/** crm_connections.ai_write_fields. */
export interface CrmAiWriteField extends CrmAiField { when: string; auto: boolean }
export const CRM_AI_WRITE_FIELDS_MAX = 10;
export const CRM_AI_WHEN_MAX = 160;
/** The column's own limit. */
export const CRM_AI_WRITE_FIELDS_BYTES = 8000;
/** Zoho's adapter cuts a longer value, so the CRM would hold another one than staff accepted, and an undo would lose the rest. */
export const CRM_AI_VALUE_MAX = 255;

/** Never offered, per CRM: owners hold ids. Lower case. */
const OWNER: Record<CrmProvider, readonly string[]> = {
  hubspot: ['hubspot_owner_id', 'hubspot_team_id'], zoho: ['owner'], salesforce: ['ownerid'], leadsquared: ['ownerid', 'owneridname', 'owneridemailaddress'],
};
/**
 * Never offered in any CRM, by name or label: owners, and everything a person is found or contacted by. A customer's own claim in a phone or
 * email field would make somebody else's record look like theirs (the phone proof of v3.4-d), and consent is not for the AI to change.
 */
const NEVER = /owner|phone|mobile|e-?mail|whats_?\s?app|\bfax\b|opt[\s_-]?(?:in|out)|opted|unsubscri|consent|do_?\s?not_?\s?(?:call|contact)|password/i;
/** Stage and status fields, per CRM. Lower case. */
const STAGE: Record<CrmProvider, readonly string[]> = {
  hubspot: ['lifecyclestage', 'hs_lead_status'], zoho: ['lead_status', 'stage'], salesforce: ['status', 'stagename'], leadsquared: ['prospectstage'],
};
/** Never without asking, by name or label, besides what the adapter marks (staffOnly). Names in other languages pass, so aiAutoRefusal does not rest on them alone. */
const STAGE_WORDS = /stage|status|pipeline|life_?\s?cycle|score|rating|grade|tier|level|priorit|\bvip\b|verif|approv/i;
const MONEY_WORDS = /amount|price|cost|value|revenue|turnover|budget|currency|discount|salary|income|payment|paid|credit|balance|invoice|money|\bfees?\b|\btax\b/i;

/** A choice between amounts or percentages, whatever language its name is in. */
const MONEY_OPTION = /[%\p{Sc}]/u;

/** `taken`: fields another writer fills (the core details, the field map, the chat link). Two writers would undo each other. */
export function aiFieldAllowed(provider: CrmProvider, field: Pick<CrmAiField, 'name' | 'label' | 'type'>, taken: ReadonlySet<string>): boolean {
  // LeadSquared's documents do not say how it takes a day without a time.
  if (provider === 'leadsquared' && field.type === 'date') return false;
  return !taken.has(field.name) && !OWNER[provider].includes(field.name.toLowerCase()) && !NEVER.test(field.name) && !NEVER.test(field.label);
}

/**
 * Why it may never be written without asking. Numbers never: a CRM does not always say that one is money. Text never: it takes whatever the
 * customer writes, and the words above know English names only ("Rabatt", "Etapa").
 */
export type CrmAiAutoRefusal = 'number' | 'text' | 'stage' | 'money';
/** Null: the owner may mark it "apply without asking". Only a day, or one of the CRM's own choices, that nothing here speaks against. */
export function aiAutoRefusal(provider: CrmProvider, field: Pick<CrmAiField, 'name' | 'label' | 'type' | 'options' | 'staffOnly'>): CrmAiAutoRefusal | null {
  const named = (words: RegExp) => words.test(field.name) || words.test(field.label);
  if (field.staffOnly) return field.staffOnly;
  if (STAGE[provider].includes(field.name.toLowerCase()) || named(STAGE_WORDS)) return 'stage';
  if (named(MONEY_WORDS) || field.options?.some(({ value, label }) => MONEY_OPTION.test(value) || MONEY_OPTION.test(label))) return 'money';
  return field.type === 'choice' || field.type === 'date' ? null : field.type === 'text' ? 'text' : 'number';
}

/** One field of the CRM's list as we keep it, or null for one we cannot use (an unknown type, no kind of record, a choice without usable options). */
export function cleanAiField(field: { [K in keyof CrmAiField]?: unknown }): CrmAiField | null {
  const { name } = field;
  const type = TYPES.find((known) => known === field.type);
  const objects = (Array.isArray(field.objects) ? field.objects : []).filter((o): o is string => typeof o === 'string' && !!o && o.length <= 100);
  if (typeof name !== 'string' || !name || name.length > 100 || !type || !objects.length) return null;
  const staffOnly: Pick<CrmAiField, 'staffOnly'> = field.staffOnly === 'stage' || field.staffOnly === 'money' ? { staffOnly: field.staffOnly } : {};
  const kept: CrmAiField = { name, label: cleanValue(field.label, 80) ?? name, type, objects, ...staffOnly };
  if (type !== 'choice') return kept;
  const options = (Array.isArray(field.options) ? field.options : []).flatMap((option: { value?: unknown; label?: unknown } | null) => {
    const value = option?.value;
    // Kept exactly: the CRM takes no other spelling (Zoho would add it as a new option).
    return typeof value === 'string' && value && value.length <= 255 && cleanValue(value, 255) === value ? [{ value, label: cleanValue(option?.label, 80) ?? value }] : [];
  });
  return options.length ? { ...kept, options } : null;
}

/** The stored list; anything we did not write is left out. */
export function parseAiWriteFields(stored: unknown): CrmAiWriteField[] {
  return (Array.isArray(stored) ? stored : []).flatMap((entry) => {
    const field = entry && typeof entry === 'object' ? cleanAiField(entry) : null;
    return field ? [{ ...field, when: cleanValue(entry.when, CRM_AI_WHEN_MAX) ?? '', auto: entry.auto === true }] : [];
  });
}

/** What the settings screen sends: names, when and auto. Everything else about a field comes from the CRM. Null: not usable. */
export function parseAiWriteInput(input: unknown): { name: string; when: string; auto: boolean }[] | null {
  if (!Array.isArray(input) || input.length > CRM_AI_WRITE_FIELDS_MAX) return null;
  const entries: { name: string; when: string; auto: boolean }[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Object.keys(raw).some((key) => !['name', 'when', 'auto'].includes(key))) return null;
    const { name, when = '', auto = false } = raw as Record<string, unknown>;
    if (typeof name !== 'string' || !name || name.length > 100 || entries.some((entry) => entry.name === name)) return null;
    if (typeof when !== 'string' || [...when].length > CRM_AI_WHEN_MAX || /\p{Cc}/u.test(when) || typeof auto !== 'boolean') return null;
    entries.push({ name, when: when.trim(), auto });
  }
  return entries;
}

/** The fields others write: the core details, the field map and the chat link. */
export function takenFields(coreFields: Record<string, string>, row: { field_map: unknown; chat_link_field: string | null }): Set<string> {
  const map = Array.isArray(row.field_map) ? (row.field_map as { target?: unknown }[]) : [];
  return new Set([...Object.values(coreFields), ...map.map((entry) => entry.target).filter((t): t is string => typeof t === 'string'),
    ...(row.chat_link_field ? [row.chat_link_field] : [])]);
}

/**
 * The saved entry of `name` while it may still be proposed and written; `auto` only while it may still be written without asking.
 * external_object: the kind of the linked record. A lead's field is not there on a contact.
 */
export function currentAiField(provider: CrmProvider, coreFields: Record<string, string>, name: string,
  row: { ai_write_fields: unknown; field_map: unknown; chat_link_field: string | null; external_object: string | null }): CrmAiWriteField | null {
  const field = parseAiWriteFields(row.ai_write_fields).find((entry) => entry.name === name);
  if (!field || !row.external_object || !field.objects.includes(row.external_object) || !aiFieldAllowed(provider, field, takenFields(coreFields, row))) return null;
  return { ...field, auto: field.auto && !aiAutoRefusal(provider, field) };
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
function realDay(value: string): boolean {
  const day = new Date(`${value}T00:00:00Z`);
  return DAY.test(value) && Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** The value as it would be written, or null when it does not fit the field. A choice may be named by its label. */
export function fitValue(field: Pick<CrmAiField, 'type' | 'options'>, raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const value = String(raw).trim();
  if (!value || [...value].length > CRM_AI_VALUE_MAX || cleanValue(value, CRM_AI_VALUE_MAX) !== value) return null;
  if (field.type === 'number') return /^-?\d{1,15}(\.\d{1,6})?$/.test(value) ? value : null;
  if (field.type === 'date') return realDay(value) ? value : null;
  if (field.type === 'choice') {
    const exact = field.options?.find((option) => option.value === value);
    const named = field.options?.filter((option) => option.label === value) ?? [];
    return exact?.value ?? (named.length === 1 ? named[0].value : null);
  }
  return value;
}

/** What the CRM holds, as one plain line; null: empty. undefined: we could not put it back as it is (several lines, too long), so it is not touched. */
export function restorableValue(type: CrmAiFieldType, raw: string | null | undefined): string | null | undefined {
  const text = (raw ?? '').trim();
  if (!text) return null;
  if (type === 'date') {
    const day = /^\d{13}$/.test(text) ? new Date(Number(text)).toISOString().slice(0, 10) : text.slice(0, 10);
    return realDay(day) ? day : undefined;
  }
  return cleanValue(text, CRM_AI_VALUE_MAX) === text ? text : undefined;
}

export function sameCrmValue(type: CrmAiFieldType, a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return type === 'number' ? Number(a) === Number(b) : a.trim() === b.trim();
}
