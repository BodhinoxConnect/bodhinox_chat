/**
 * The fields an agent listens for (voice_agent_profiles.capture_fields): one list for the agent, which asks for them during the call
 * (`capture_goals` of `session`, ca2-c), and for the reading of the call after it (postcall.ts, ca2-a). Server only.
 */
import { fieldChoices, fieldType, MAX_CHOICE_LENGTH, MAX_CHOICES, MAX_FIELD_NAME, type CustomFieldType, type TypedField } from '@/lib/contacts/custom-field-types';
import { CAPTURABLE_CONTACT_FIELDS } from '@/lib/contacts/field-write';
import type { TenantTransaction } from '@/lib/db/tenant';

type ContactField = (typeof CAPTURABLE_CONTACT_FIELDS)[number];
/** One field to listen for: its name for the reading model and, for a custom field, its type and its own name. */
export interface Wanted { label: string; type?: TypedField; name?: string }
/** One thing to ask the caller for, as the voice service gets it. */
export interface CaptureGoal { kind: ContactField | CustomFieldType; label: string; choices: string[] | null }

/** The limit of the column. */
export const MAX_GOALS = 20;
/** All goals together, as UTF-8 JSON: long choices would crowd the agent's prompt. */
export const GOALS_MAX_BYTES = 8 * 1024;
const LABELS: Record<ContactField, string> = { name: 'full name', email: 'email address', company: 'company name', city: 'city' };

/** So that no words of a text can look like another line. */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** At most `max` characters, never half of one. */
export const clip = (text: string, max: number): string => (text.length <= max ? text : [...text].slice(0, max).join(''));
/** A workspace's name for a spoken sentence, or null without a letter or digit in it. */
export function spokenName(name: string | null | undefined): string | null {
  const spoken = clip((name ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim(), 120).trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : null;
}

export async function wantedFields(tx: TenantTransaction, accountId: string, fields: readonly string[]): Promise<Map<string, Wanted>> {
  const wanted = new Map<string, Wanted>();
  for (const field of CAPTURABLE_CONTACT_FIELDS) if (fields.includes(field)) wanted.set(field, { label: LABELS[field] });
  const ids = fields.filter((field) => field.startsWith('custom:')).map((field) => field.slice('custom:'.length));
  if (!ids.length) return wanted;
  const rows = await tx.$queryRaw<(TypedField & { id: string; name: string })[]>`SELECT id::text AS id, field_name AS name, field_type, field_options
    FROM custom_fields WHERE account_id = ${accountId}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY field_name, id`;
  for (const { id, name, ...type } of rows) {
    const kind = fieldType(type);
    const shape = kind === 'number' ? ' (a number, digits only)' : kind === 'date' ? ' (a date as YYYY-MM-DD)'
      : kind === 'choice' ? ` (exactly one of: ${fieldChoices(type).map(oneLine).join(' | ')})` : '';
    wanted.set(`custom:${id}`, { label: oneLine(name) + shape, type, name });
  }
  return wanted;
}

/** The same fields for the agent: names and choices only, never an id or a value. Over the size, the last ones lose their choices; 20 names alone always fit. */
export function captureGoals(wanted: Map<string, Wanted>): CaptureGoal[] {
  const goals = [...wanted].slice(0, MAX_GOALS).map(([field, { label, type, name }]): CaptureGoal => {
    const choices = type ? fieldChoices(type).slice(0, MAX_CHOICES).map((choice) => clip(oneLine(choice), MAX_CHOICE_LENGTH)) : [];
    return { kind: type ? fieldType(type) : field as ContactField, label: clip(oneLine(name ?? label), MAX_FIELD_NAME), choices: choices.length ? choices : null };
  });
  const tooBig = () => Buffer.byteLength(JSON.stringify(goals), 'utf8') > GOALS_MAX_BYTES;
  for (let last = goals.length - 1; last >= 0 && tooBig(); last--) goals[last].choices = null;
  return goals;
}
