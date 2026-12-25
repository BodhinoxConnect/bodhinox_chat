/**
 * The workspace's own ticket fields (v2.2-e). They reuse the contact custom fields' types and value checks but are kept
 * apart in ticket_fields, so they never appear in audiences, campaigns, the public API or the plan's field count. Admins
 * change them (RLS checks it too); a field's type is fixed. Values are written with a ticket (core.ts).
 */
import { AppointmentFieldError } from '@/lib/appointments/config';
import { CUSTOM_FIELD_TYPES, MAX_FIELD_NAME, checkChoices, normalizeFieldValue, type CustomFieldType } from '@/lib/contacts/custom-field-types';
import type { TenantTransaction } from '@/lib/db/tenant';
import { TicketConfigError } from './errors';
import { MAX_TICKET_FIELDS, type TicketFieldDto, type TicketFieldValueDto } from './types';

type Body = Record<string, unknown>;
function body(raw: unknown): Body {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TicketConfigError('invalid');
  return raw as Body;
}
function parseName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new TicketConfigError('name_required');
  if (name.length > MAX_FIELD_NAME) throw new TicketConfigError('name_too_long');
  return name;
}
function parseChoiceList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((choice) => typeof choice !== 'string')) throw new TicketConfigError('too_few');
  const seen = new Set<string>();
  const choices = (raw as string[]).map((choice) => choice.trim())
    .filter((choice) => choice && !seen.has(choice.toLowerCase()) && seen.add(choice.toLowerCase()));
  const problem = checkChoices(choices);
  if (problem) throw new TicketConfigError(problem);
  return choices;
}

const COLUMNS = `id::text AS id, name, field_type AS type, COALESCE(choices, '[]'::jsonb) AS choices, position`;

export async function listTicketFields(tx: TenantTransaction, accountId: string): Promise<TicketFieldDto[]> {
  return tx.$queryRawUnsafe<TicketFieldDto[]>(`SELECT ${COLUMNS} FROM ticket_fields WHERE account_id=$1::uuid ORDER BY position, lower(name), id`, accountId);
}

/** One change of field names per workspace at a time, so the cap and the name check hold under concurrent saves. */
async function lockNames(tx: TenantTransaction, accountId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ticket_field_names:${accountId}`}))`;
}
async function assertNameFree(tx: TenantTransaction, accountId: string, name: string, except: string | null): Promise<void> {
  const taken = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM ticket_fields WHERE account_id=${accountId}::uuid
    AND lower(name)=lower(${name}) AND (${except}::uuid IS NULL OR id<>${except}::uuid) LIMIT 1`;
  if (taken.length) throw new TicketConfigError('name_taken');
}

/** { name, type, choices? } */
export async function createTicketField(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<TicketFieldDto> {
  const b = body(raw);
  const name = parseName(b.name);
  if (!(CUSTOM_FIELD_TYPES as readonly unknown[]).includes(b.type)) throw new TicketConfigError('invalid_type');
  const type = b.type as CustomFieldType;
  const choices = type === 'choice' ? JSON.stringify(parseChoiceList(b.choices)) : null;
  await lockNames(tx, accountId);
  await assertNameFree(tx, accountId, name, null);
  const [{ count, next }] = await tx.$queryRaw<{ count: number; next: number }[]>`SELECT count(*)::int AS count, COALESCE(max(position) + 1, 0)::int AS next
    FROM ticket_fields WHERE account_id=${accountId}::uuid`;
  if (count >= MAX_TICKET_FIELDS) throw new TicketConfigError('limit');
  const [field] = await tx.$queryRawUnsafe<TicketFieldDto[]>(`INSERT INTO ticket_fields(name,field_type,choices,position,created_by)
    VALUES($1,$2,$3::jsonb,$4::int,$5::uuid) RETURNING ${COLUMNS}`, name, type, choices, next, userId);
  return field;
}

/**
 * { name?, choices?, position? }. A choice whose capitals changed keeps its tickets' values under the new spelling; values
 * that are no longer a choice are removed from the tickets (the settings dialog asks first).
 */
export async function updateTicketField(tx: TenantTransaction, accountId: string, id: string, raw: unknown): Promise<TicketFieldDto> {
  const b = body(raw);
  if ('type' in b) throw new TicketConfigError('invalid_type');
  const name = b.name === undefined ? null : parseName(b.name);
  const position = b.position === undefined ? null : b.position;
  if (position !== null && (!Number.isInteger(position) || (position as number) < 0 || (position as number) > 10_000)) throw new TicketConfigError('invalid');
  if (name) await lockNames(tx, accountId);
  const [current] = await tx.$queryRaw<{ type: string }[]>`SELECT field_type AS type FROM ticket_fields
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!current) throw new TicketConfigError('not_found');
  if (b.choices !== undefined && current.type !== 'choice') throw new TicketConfigError('invalid_type');
  const choices = b.choices === undefined ? null : parseChoiceList(b.choices);
  if (name) await assertNameFree(tx, accountId, name, id);
  const [field] = await tx.$queryRawUnsafe<TicketFieldDto[]>(`UPDATE ticket_fields SET name=COALESCE($3, name), choices=COALESCE($4::jsonb, choices),
      position=COALESCE($5::int, position) WHERE account_id=$1::uuid AND id=$2::uuid RETURNING ${COLUMNS}`,
    accountId, id, name, choices && JSON.stringify(choices), position);
  if (!field) throw new TicketConfigError('not_found');
  if (choices) {
    await tx.$executeRaw`UPDATE ticket_field_values v SET value=c.choice, updated_at=now() FROM unnest(${choices}::text[]) AS c(choice)
      WHERE v.account_id=${accountId}::uuid AND v.field_id=${id}::uuid AND lower(v.value)=lower(c.choice) AND v.value<>c.choice`;
    await tx.$executeRaw`DELETE FROM ticket_field_values WHERE account_id=${accountId}::uuid AND field_id=${id}::uuid AND NOT (value = ANY(${choices}::text[]))`;
  }
  return field;
}

/** Its values go with it. */
export async function deleteTicketField(tx: TenantTransaction, accountId: string, id: string): Promise<void> {
  const deleted = await tx.$executeRaw`DELETE FROM ticket_fields WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  if (!deleted) throw new TicketConfigError('not_found');
}

/** Every field with this ticket's value (null when not set). The caller has checked that the member sees the ticket. */
export async function ticketFieldValues(tx: TenantTransaction, accountId: string, ticketId: string): Promise<TicketFieldValueDto[]> {
  return tx.$queryRaw<TicketFieldValueDto[]>`SELECT f.id::text AS id, f.name, f.field_type AS type, COALESCE(f.choices, '[]'::jsonb) AS choices, v.value
    FROM ticket_fields f LEFT JOIN ticket_field_values v ON v.account_id=f.account_id AND v.field_id=f.id AND v.ticket_id=${ticketId}::uuid
    WHERE f.account_id=${accountId}::uuid ORDER BY f.position, lower(f.name), f.id`;
}

/** Write { <field id>: text | null }; null or '' clears. Returns whether anything changed. The caller holds the ticket's lock. */
export async function saveTicketFieldValues(tx: TenantTransaction, accountId: string, ticketId: string, raw: unknown): Promise<boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppointmentFieldError('fields');
  const wanted = Object.entries(raw as Record<string, unknown>);
  if (!wanted.length) return false;
  const known = new Map((await ticketFieldValues(tx, accountId, ticketId)).map((field) => [field.id, field]));
  const set: { field_id: string; value: string }[] = [], cleared: string[] = [];
  for (const [id, given] of wanted) {
    const field = known.get(id.toLowerCase());
    if (!field || (given !== null && typeof given !== 'string')) throw new AppointmentFieldError('fields');
    const checked = normalizeFieldValue({ field_type: field.type, field_options: field.choices }, given ?? '');
    if (!checked.ok) throw new AppointmentFieldError('fields');
    if (checked.value === (field.value ?? '')) continue;
    if (checked.value) set.push({ field_id: field.id, value: checked.value });
    else cleared.push(field.id);
  }
  if (set.length)
    await tx.$executeRaw`INSERT INTO ticket_field_values(ticket_id,field_id,value)
      SELECT ${ticketId}::uuid, v.field_id, v.value FROM jsonb_to_recordset(${JSON.stringify(set)}::jsonb) AS v(field_id uuid, value text)
      ON CONFLICT (account_id, ticket_id, field_id) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`;
  if (cleared.length)
    await tx.$executeRaw`DELETE FROM ticket_field_values WHERE account_id=${accountId}::uuid AND ticket_id=${ticketId}::uuid AND field_id=ANY(${cleared}::uuid[])`;
  return set.length + cleared.length > 0;
}
