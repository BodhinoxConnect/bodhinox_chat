/**
 * A member's private saved views of the Tickets page (v2.2-e). RLS (own_rows) scopes them to the member; the explicit
 * account and user filters repeat that. A view never holds the search text.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { TicketConfigError } from './errors';
import { parseTicketFilters } from './filters';
import { MAX_TICKET_VIEWS, type TicketViewDto } from './types';

const MAX_NAME = 80;
type Row = { id: string; name: string; filters: unknown };
const toDto = (row: Row): TicketViewDto => ({ id: row.id, name: row.name, filters: parseTicketFilters(row.filters, { saved: true }) });

function body(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TicketConfigError('invalid');
  return raw as Record<string, unknown>;
}
function parseName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new TicketConfigError('name_required');
  if (name.length > MAX_NAME) throw new TicketConfigError('name_too_long');
  return name;
}

export async function listTicketViews(tx: TenantTransaction, accountId: string, userId: string): Promise<TicketViewDto[]> {
  const rows = await tx.$queryRaw<Row[]>`SELECT id::text AS id, name, filters FROM ticket_views
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid ORDER BY position, created_at, id`;
  return rows.map(toDto);
}

/** { name, filters } */
export async function createTicketView(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<TicketViewDto> {
  const b = body(raw);
  const name = parseName(b.name);
  const filters = JSON.stringify(parseTicketFilters(b.filters, { saved: true }));
  // This member's saves one at a time, so the cap holds.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ticket_views'), hashtext(${userId}))`;
  const [{ count, next }] = await tx.$queryRaw<{ count: number; next: number }[]>`SELECT count(*)::int AS count, COALESCE(max(position) + 1, 0)::int AS next
    FROM ticket_views WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  if (count >= MAX_TICKET_VIEWS) throw new TicketConfigError('limit');
  const [row] = await tx.$queryRaw<Row[]>`INSERT INTO ticket_views(user_id,name,filters,position)
    VALUES(${userId}::uuid,${name},${filters}::jsonb,${next}::int) RETURNING id::text AS id, name, filters`;
  return toDto(row);
}

/** { name?, filters? } */
export async function updateTicketView(tx: TenantTransaction, accountId: string, userId: string, id: string, raw: unknown): Promise<TicketViewDto> {
  const b = body(raw);
  const name = b.name === undefined ? null : parseName(b.name);
  const filters = b.filters === undefined ? null : JSON.stringify(parseTicketFilters(b.filters, { saved: true }));
  const [row] = await tx.$queryRaw<Row[]>`UPDATE ticket_views SET name=COALESCE(${name}, name), filters=COALESCE(${filters}::jsonb, filters)
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=${id}::uuid RETURNING id::text AS id, name, filters`;
  if (!row) throw new TicketConfigError('not_found');
  return toDto(row);
}

export async function deleteTicketView(tx: TenantTransaction, accountId: string, userId: string, id: string): Promise<void> {
  const deleted = await tx.$executeRaw`DELETE FROM ticket_views WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=${id}::uuid`;
  if (!deleted) throw new TicketConfigError('not_found');
}
