// v3.4-e: which CRM fields the AI may propose a value for. Shared by the four adapters. What each CRM's documents say about the values is in
// the comments of its adapter.
import type { CrmField } from './providers';
import type { CrmAdapter, CrmAiField, CrmSession } from './types';

/** No CRM here marks a stage in its field information, so this goes by the words. Too wide is fine: it only means a person decides. */
const STAGE = /stage|status/i;
const MONEY = /currency|revenue|amount|price|budget|salary|discount/i;
const LABEL_MAX = 200;
/** Zoho's longest single line, and well inside what a proposal stores. A longer option is left out, never cut. */
const VALUE_MAX = 255;

/** One listFields for the three purposes, so that 'map' and 'display' keep their own code and type. */
export function fieldLister(listed: (session: CrmSession, purpose: 'map' | 'display') => Promise<CrmField[]>,
  ai: (session: CrmSession) => Promise<CrmAiField[]>): CrmAdapter['listFields'] {
  function listFields(session: CrmSession, purpose?: 'map' | 'display'): Promise<CrmField[]>;
  function listFields(session: CrmSession, purpose: 'ai'): Promise<CrmAiField[]>;
  function listFields(session: CrmSession, purpose: 'map' | 'display' | 'ai' = 'map') {
    return purpose === 'ai' ? ai(session) : listed(session, purpose);
  }
  return listFields;
}

/** One field, or null for a choice without a usable option. `money`: the CRM itself says that it is money. */
export function aiField(object: string, name: string, label: unknown, type: CrmAiField['type'],
  extra: { options?: { value: unknown; label?: unknown }[]; money?: boolean } = {}): CrmAiField | null {
  const shown = typeof label === 'string' && label ? label.slice(0, LABEL_MAX) : name;
  const options = new Map<string, string>();
  for (const { value, label: text } of type === 'choice' ? extra.options ?? [] : [])
    if (typeof value === 'string' && value.trim() && value.length <= VALUE_MAX && !options.has(value))
      options.set(value, typeof text === 'string' && text ? text.slice(0, LABEL_MAX) : value);
  if (type === 'choice' && !options.size) return null;
  const named = (words: RegExp) => words.test(name) || words.test(shown);
  const staffOnly = extra.money || named(MONEY) ? 'money' : named(STAGE) ? 'stage' : null;
  return {
    name, label: shown, type, objects: [object],
    ...(type === 'choice' ? { options: [...options].map(([value, text]) => ({ value, label: text })) } : {}),
    ...(staffOnly ? { staffOnly } : {}),
  };
}

/**
 * Sorted by label. A linked person may be a lead or a contact, so a field of both is one entry that is good for either: of one type, with the
 * options both have (some CRMs add an option they do not know). One that differs in type is left out.
 */
export function joinAiFields(fields: (CrmAiField | null)[]): CrmAiField[] {
  const joined = new Map<string, CrmAiField | null>();
  for (const field of fields) {
    if (!field) continue;
    const other = joined.get(field.name);
    if (other === undefined) { joined.set(field.name, field); continue; }
    const options = other?.options?.filter((option) => field.options?.some(({ value }) => value === option.value));
    const staffOnly = other?.staffOnly ?? field.staffOnly;
    joined.set(field.name, !other || other.type !== field.type || options?.length === 0 ? null : {
      ...other, objects: [...other.objects, ...field.objects], ...(options ? { options } : {}), ...(staffOnly ? { staffOnly } : {}),
    });
  }
  return [...joined.values()].filter((field): field is CrmAiField => !!field).sort((a, b) => a.label.localeCompare(b.label)).slice(0, 500);
}
