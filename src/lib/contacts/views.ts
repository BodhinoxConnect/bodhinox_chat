/**
 * A member's private saved views of the contact table (A07, 176). RLS (own_rows) scopes them to the member; the explicit
 * account and user filters repeat that. A view holds ids and fixed words only: the search text can be a number or a name,
 * so it is refused, like every key and value this file does not know.
 */
import { z } from 'zod';
import type { TenantTransaction } from '@/lib/db/tenant';
import { bulkScopeSchema, CONTACT_SORTS } from './bulk';
import { CONTACT_COLUMNS, DEFAULT_CONTACT_COLUMNS, MAX_CONTACT_VIEW_NAME, MAX_CONTACT_VIEWS, storedContactColumns } from './column-ids';

export { MAX_CONTACT_VIEW_NAME, MAX_CONTACT_VIEWS };
/** A whole request; the table itself refuses a view over 4 KB. */
export const MAX_CONTACT_VIEW_BODY = 8192;

/** The filters of GET /api/contacts/bulk/view without `search` and the ticked rows. A new filter must be added here by hand. */
const { segmentId, listId, tagIds, channel, subscribedOnly, ownerId, consent, lead } = bulkScopeSchema.shape;
const filterShape = { segmentId, listId, tagIds, channel, subscribedOnly, ownerId, consent, lead };
const sortSchema = z.strictObject({ key: z.enum(CONTACT_SORTS), dir: z.enum(['asc', 'desc']) });
const layoutSchema = z.enum(['table', 'list']);
const viewSchema = z.strictObject({
  filters: z.strictObject(filterShape).refine((f) => [f.segmentId, f.listId, f.tagIds].filter(Boolean).length <= 1),
  sort: sortSchema,
  columns: z.array(z.enum(CONTACT_COLUMNS)).max(CONTACT_COLUMNS.length).transform((chosen) => CONTACT_COLUMNS.filter((c) => chosen.includes(c))),
  layout: layoutSchema,
});
export type ContactView = z.infer<typeof viewSchema>;
/** What a view named and the workspace no longer has. */
export type RemovedFromView = 'segment' | 'list' | 'tags';
export interface ContactViewDto {
  id: string;
  name: string;
  view: ContactView;
  removed: RemovedFromView[];
}

export type ContactViewErrorCode = 'name_required' | 'name_too_long' | 'invalid_view' | 'limit' | 'not_found';
const STATUS: Record<ContactViewErrorCode, number> = { name_required: 400, name_too_long: 400, invalid_view: 400, limit: 409, not_found: 404 };
export class ContactViewError extends Error {
  readonly status: number;
  constructor(readonly code: ContactViewErrorCode) {
    super(code);
    this.name = 'ContactViewError';
    this.status = STATUS[code];
  }
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ContactViewError('invalid_view');
  return parsed.data;
}
function parseName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.replace(/\p{Cc}+/gu, ' ').trim() : '';
  if (!name) throw new ContactViewError('name_required');
  if (name.length > MAX_CONTACT_VIEW_NAME) throw new ContactViewError('name_too_long');
  return name;
}

const objectOf = (raw: unknown) => (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
/** A stored view read back: a part that is no longer valid is left out, so one old view never breaks the list. */
function storedView(raw: unknown): ContactView {
  const stored = objectOf(raw), saved = objectOf(stored.filters);
  const filters = Object.fromEntries(Object.entries(filterShape).flatMap(([key, schema]) => {
    const parsed = schema.safeParse(saved[key]);
    return parsed.success && parsed.data !== undefined ? [[key, parsed.data]] : [];
  })) as ContactView['filters'];
  return {
    filters,
    sort: sortSchema.catch({ key: 'created', dir: 'desc' }).parse(stored.sort),
    columns: storedContactColumns(stored.columns) ?? [...DEFAULT_CONTACT_COLUMNS],
    layout: layoutSchema.catch('table').parse(stored.layout),
  };
}

type Row = { id: string; name: string; view: unknown };
/** Drops the segment, list and tags the workspace does not have (any more), and says which kind. A foreign id reads the same as a deleted one. */
async function toDtos(tx: TenantTransaction, accountId: string, rows: Row[]): Promise<ContactViewDto[]> {
  const views = rows.map((row) => ({ id: row.id, name: row.name, view: storedView(row.view) }));
  const ids = views.flatMap(({ view: { filters: f } }) => [f.segmentId, f.listId, ...(f.tagIds ?? [])].filter((id) => id !== undefined));
  const found = ids.length === 0 ? [] : await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM segments WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::uuid[])
    UNION ALL SELECT id::text FROM contact_lists WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::uuid[])
    UNION ALL SELECT id::text FROM tags WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::uuid[])`;
  const known = new Set(found.map((row) => row.id));
  const gone = (id: string) => !known.has(id.toLowerCase());
  return views.map((dto) => {
    const { segmentId: segment, listId: list, tagIds: tags, ...filters } = dto.view.filters;
    const removed: RemovedFromView[] = [];
    if (segment && gone(segment)) removed.push('segment');
    if (list && gone(list)) removed.push('list');
    if (tags?.some(gone)) removed.push('tags');
    const left = tags?.filter((id) => !gone(id));
    return { ...dto, removed, view: { ...dto.view, filters: {
      ...(segment && !gone(segment) ? { segmentId: segment } : {}),
      ...(list && !gone(list) ? { listId: list } : {}),
      ...(left?.length ? { tagIds: left } : {}),
      ...filters,
    } } };
  });
}

/** This member's changes one at a time, so the cap and the order hold. */
const lockViews = (tx: TenantTransaction, userId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('contact_views'), hashtext(${userId}))`;

export async function listContactViews(tx: TenantTransaction, accountId: string, userId: string): Promise<ContactViewDto[]> {
  return toDtos(tx, accountId, await tx.$queryRaw<Row[]>`SELECT id::text AS id, name, view FROM contact_views
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid ORDER BY position, created_at, id`);
}

/** { name, view } */
export async function createContactView(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<ContactViewDto> {
  const body = parse(z.strictObject({ name: z.unknown(), view: viewSchema }), raw);
  const name = parseName(body.name);
  await lockViews(tx, userId);
  const [{ count, next }] = await tx.$queryRaw<{ count: number; next: number }[]>`SELECT count(*)::int AS count, COALESCE(max(position) + 1, 0)::int AS next
    FROM contact_views WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  if (count >= MAX_CONTACT_VIEWS) throw new ContactViewError('limit');
  const rows = await tx.$queryRaw<Row[]>`INSERT INTO contact_views(user_id,name,view,position)
    VALUES(${userId}::uuid,${name},${JSON.stringify(body.view)}::jsonb,${next}::int) RETURNING id::text AS id, name, view`;
  return (await toDtos(tx, accountId, rows))[0];
}

/** { name?, view? }, at least one; `view` replaces the stored one. */
export async function updateContactView(tx: TenantTransaction, accountId: string, userId: string, id: string, raw: unknown): Promise<ContactViewDto> {
  const body = parse(z.strictObject({ name: z.unknown().optional(), view: viewSchema.optional() })
    .refine((b) => b.name !== undefined || b.view !== undefined), raw);
  const name = body.name === undefined ? null : parseName(body.name);
  const view = body.view === undefined ? null : JSON.stringify(body.view);
  const rows = await tx.$queryRaw<Row[]>`UPDATE contact_views SET name=COALESCE(${name}, name), view=COALESCE(${view}::jsonb, view)
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=${id}::uuid RETURNING id::text AS id, name, view`;
  if (!rows[0]) throw new ContactViewError('not_found');
  return (await toDtos(tx, accountId, rows))[0];
}

/** { ids }: the member's views in their new order. One that is not named (made in another window) goes last; a foreign or deleted id changes nothing. */
export async function reorderContactViews(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<ContactViewDto[]> {
  const { ids } = parse(z.strictObject({ ids: z.array(z.string().uuid()).min(1).max(MAX_CONTACT_VIEWS) })
    .refine((b) => new Set(b.ids.map((id) => id.toLowerCase())).size === b.ids.length), raw);
  await lockViews(tx, userId);
  const [{ own }] = await tx.$queryRaw<{ own: number }[]>`SELECT count(*)::int AS own FROM contact_views
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=ANY(${ids}::uuid[])`;
  if (own !== ids.length) throw new ContactViewError('not_found');
  await tx.$executeRaw`UPDATE contact_views v SET position=o.position FROM (
      SELECT id, (row_number() OVER (ORDER BY array_position(${ids}::uuid[], id) NULLS LAST, position, created_at, id) - 1)::int AS position
      FROM contact_views WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid) o
    WHERE v.id=o.id AND v.account_id=${accountId}::uuid AND v.user_id=${userId}::uuid`;
  return listContactViews(tx, accountId, userId);
}

export async function deleteContactView(tx: TenantTransaction, accountId: string, userId: string, id: string): Promise<void> {
  const deleted = await tx.$executeRaw`DELETE FROM contact_views WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND id=${id}::uuid`;
  if (!deleted) throw new ContactViewError('not_found');
}
