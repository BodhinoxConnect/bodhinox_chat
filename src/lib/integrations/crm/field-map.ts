// What is sent about a contact (v2.1-d): six core details, plus up to 20 custom fields an admin chose.
import { createHash } from 'node:crypto';
import { CRM_FIELD_MAP_MAX, type CrmCoreSource, type CrmField, type CrmFieldMapEntry } from './providers';

export interface CrmContact { name: string | null; phone: string; email: string | null; company: string | null; city: string | null }

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:.]{2,}$/;
/** A usable address in lower case, or null. One bad address must not refuse the whole contact. */
export function cleanEmail(value: string | null): string | null {
  const email = value?.trim().toLowerCase() ?? '';
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

export function splitName(name: string | null): { first: string; last: string } {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return { first: (words[0] ?? '').slice(0, 200), last: words.slice(1).join(' ').slice(0, 200) };
}

/** CRM field name to value; nothing empty. Without a name the first name is the phone number, because HubSpot wants a name or an email. */
export function buildCrmValues(core: Record<CrmCoreSource, string>, contact: CrmContact, map: readonly CrmFieldMapEntry[],
  custom: ReadonlyMap<string, string>): Record<string, string> {
  const name = splitName(contact.name);
  const sources: Record<CrmCoreSource, string | null> = {
    first_name: name.first || contact.phone, last_name: name.last, phone: contact.phone, email: cleanEmail(contact.email),
    company: contact.company?.trim().slice(0, 500) ?? null, city: contact.city?.trim().slice(0, 200) ?? null,
  };
  const values: Record<string, string> = {};
  for (const entry of map) {
    const value = custom.get(entry.custom_field_id)?.trim().slice(0, 5000);
    // Text in a number field would refuse the whole contact.
    if (value && (entry.type !== 'number' || Number.isFinite(Number(value)))) values[entry.target] = value;
  }
  for (const [source, value] of Object.entries(sources) as [CrmCoreSource, string | null][]) if (value) values[core[source]] = value;
  return values;
}

/**
 * left-b: what was last sent, per CRM field, without the values themselves. The salt is the id of the record link: once the link is erased, a
 * hash left in an old send record can no longer be matched to a number or an address.
 */
export const hashCrmValues = (salt: string, values: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(values)
  .map(([target, value]) => [target, createHash('sha256').update(`${salt}\n${target}\n${value}`).digest('hex').slice(0, 16)]));

/** The values whose hash is not the one last sent. */
export const diffCrmValues = (values: Record<string, string>, hashes: Record<string, string>, pushed: Record<string, string> | null): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([target]) => pushed?.[target] !== hashes[target]));

/** The map as it is stored, or null when anything is wrong. `fields` must already be without the core ones. */
export function validateFieldMap(input: unknown, customFieldIds: ReadonlySet<string>, fields: readonly CrmField[]): CrmFieldMapEntry[] | null {
  if (!Array.isArray(input) || input.length > CRM_FIELD_MAP_MAX) return null;
  const byName = new Map(fields.map((field) => [field.name, field]));
  const entries: CrmFieldMapEntry[] = [];
  for (const raw of input) {
    const entry = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const field = typeof entry.target === 'string' ? byName.get(entry.target) : undefined;
    const id = entry.custom_field_id;
    if (!field || typeof id !== 'string' || !customFieldIds.has(id)) return null;
    if (entries.some((e) => e.target === field.name || e.custom_field_id === id)) return null;
    entries.push({ custom_field_id: id, target: field.name, type: field.type });
  }
  return entries;
}
