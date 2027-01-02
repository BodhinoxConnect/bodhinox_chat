// The read-only lists automation tools fill their dropdowns from (v1.2-e): tags, custom fields, flows, templates and
// WhatsApp numbers; also contact lists and segments (v3.2-e, their columns are in audience.ts). Columns are always named, never '*', so a token, a template body or a flow definition never leaves
// the database. Paged like every v1 list. Read with SQL because the data client does not know the archived_at and
// display_phone_number columns, and adding them there would also show them to the browser.
import { Prisma } from '@prisma/client';
import type { ApiKeyContext } from '@/lib/auth/api-context';
import type { Row } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { buildPage, parseListParams, type Cursor } from './pagination';
import { okList } from './respond';

export const TAG_COLUMNS = 'id, name, color, category, created_at';
export const CUSTOM_FIELD_COLUMNS = 'id, field_name, field_type, field_options, created_at';
export const FLOW_COLUMNS = 'id, name, status, channel_scope, trigger_type, created_at, updated_at';
export const TEMPLATE_COLUMNS = 'id, name, language, category, status, created_at';
export const PIPELINE_COLUMNS = 'id, name, created_at';
export const NUMBER_COLUMNS = 'id, display_phone_number, display_name, status, is_default, quality_rating, created_at';

export const serializeTag = (row: Row) => ({
  id: row.id, name: row.name, color: row.color, category: row.category ?? null, created_at: row.created_at,
});

export const serializeCustomField = (row: Row) => ({
  id: row.id, name: row.field_name, type: row.field_type, options: row.field_options ?? null, created_at: row.created_at,
});

export const serializeFlow = (row: Row) => ({
  id: row.id, name: row.name, status: row.status, channel_scope: row.channel_scope, trigger_type: row.trigger_type,
  created_at: row.created_at, updated_at: row.updated_at,
});

export const serializeTemplate = (row: Row) => ({
  id: row.id, name: row.name, language: row.language ?? null, category: row.category, status: row.status ?? null,
  created_at: row.created_at,
});

export const serializeNumber = (row: Row) => ({
  id: row.id, display_phone_number: row.display_phone_number ?? null, display_name: row.display_name ?? null,
  status: row.status, is_default: row.is_default, quality_rating: row.quality_rating ?? null, created_at: row.created_at,
});

export const serializePipeline = (row: Row) => ({ id: row.id, name: row.name, created_at: row.created_at });

/** The flow statuses the list shows; archived flows are never listed. */
export const FLOW_STATUSES: readonly string[] = ['draft', 'active', 'paused'];

/** A template status filter in Meta's spelling (APPROVED, PENDING, ...), or null when it cannot be one. */
export function parseTemplateStatus(raw: string): string | null {
  const status = raw.toUpperCase();
  return /^[A-Z_]{1,32}$/.test(status) ? status : null;
}

/**
 * A cursor PostgreSQL is sure to accept, or null (first page). Date.parse alone lets through text such as "2020" or
 * 30 February that a cast refuses. The fraction is kept as sent: a JavaScript date would cut it to milliseconds.
 */
export function catalogCursor(cursor: Cursor | null): Cursor | null {
  const match = cursor && /^[12]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.exec(cursor.createdAt);
  const at = match ? new Date(cursor.createdAt) : null;
  if (!cursor || !match || !at || Number.isNaN(at.getTime())) return null;
  return { id: cursor.id, createdAt: `${at.toISOString().slice(0, 19)}${match[1] ?? ''}Z` };
}

/** One page of a workspace's rows, newest first. The workspace always comes from the key; table and columns are constants. */
export async function listCatalog(ctx: ApiKeyContext, request: Request, list: {
  table: 'tags' | 'custom_fields' | 'flows' | 'message_templates' | 'whatsapp_config' | 'contact_lists' | 'segments' | 'pipelines';
  columns: string; serialize: (row: Row) => unknown; filter?: Prisma.Sql;
  /** The database cancels a slower statement (SQLSTATE 57014). */
  statementTimeoutMs?: number;
}) {
  const params = parseListParams(request), { limit } = params, cursor = catalogCursor(params.cursor);
  const rows = await withTenant({ accountId: ctx.accountId, role: 'owner' }, async (tx) => {
    if (list.statementTimeoutMs) await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(list.statementTimeoutMs)}, true)`;
    return tx.$queryRaw<{ row: Row & { created_at: string; id: string } }[]>`
    SELECT to_jsonb(page) AS row FROM (
      SELECT ${Prisma.raw(list.columns)} FROM ${Prisma.raw(list.table)}
      WHERE account_id=${ctx.accountId}::uuid AND created_at IS NOT NULL ${list.filter ? Prisma.sql`AND ${list.filter}` : Prisma.empty}
        ${cursor ? Prisma.sql`AND (created_at, id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
      ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}) page
    ORDER BY page.created_at DESC, page.id DESC`;
  }, getWorkerPrisma());
  // created_at is the database's own text, to the microsecond, so a cursor never skips rows made at the same moment.
  const { items, nextCursor } = buildPage(rows.map(({ row }) => row), limit);
  return okList(items.map(list.serialize), nextCursor);
}
