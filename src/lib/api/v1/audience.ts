// Contact lists and segments of the public API (v3.2-e). What a list or a filter means stays in src/lib/audience; here are
// the pages, the answers and the errors. A page finds its contact ids by the shared filter, newest first from the cursor,
// and reads the contacts themselves like GET /api/v1/contacts. No total is counted per page, and every statement over the
// contacts has a time limit: a filter that finds few people in a large workspace would otherwise read all of it.

import { Prisma } from '@prisma/client';
import { assertFilterReferences, AudienceFilterError, AudienceNotFoundError, compileAudienceFilter, LIST_NOT_READY, type AudienceFilter } from '@/lib/audience/filter';
import { changeListMembers, LIST_STATE_COLUMNS, listFilter, MAX_LIST_CHANGE } from '@/lib/audience/lists';
import { loadSegmentFilter, previewAudience } from '@/lib/audience/segments';
import type { ApiKeyContext } from '@/lib/auth/api-context';
import { hasScope } from '@/lib/api-keys/scopes';
import { PlanLimitError } from '@/lib/billing/entitlements';
import type { Row } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { containsPattern } from '@/lib/search/normalise';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { errorCode } from './bulk-contacts';
import { catalogCursor, listCatalog } from './catalog';
import { CONTACT_SELECT, serializeContacts, type ApiContact } from './contacts';
import { buildPage, parseListParams } from './pagination';
import { slowCall } from './places';
import { ApiError, badRequest, fail, forbidden, rateLimited, toApiErrorResponse } from './respond';

const STATEMENT_TIMEOUT_MS = 10_000;
/** The body of a member change: 1,000 ids and room to spare. */
export const LIST_CHANGE_BODY = { bytes: 100 * 1024, timeoutMs: 15_000 } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const LIST_COLUMNS = `id, name, created_at, updated_at, ${LIST_STATE_COLUMNS}`;
export const SEGMENT_COLUMNS = 'id, name, created_at, updated_at';

/** `status`: 'copying' while a segment is being frozen into the list, 'failed' when that did not finish. */
export const serializeList = (row: Row) => ({
  id: row.id, name: row.name, status: row.freeze_state === null ? 'ready' : row.freeze_state === 'pending' ? 'copying' : 'failed',
  contact_count: row.member_count, created_at: row.created_at, updated_at: row.updated_at,
});

/** A segment's filter is not shown: it can hold parts of phone numbers and answers. */
export const serializeSegment = (row: Row) => ({ id: row.id, name: row.name, created_at: row.created_at, updated_at: row.updated_at });

/** Contacts of a list or segment also need contacts:read. */
export function requireContactsRead(ctx: ApiKeyContext): void {
  if (!hasScope(ctx.scopes, 'contacts:read')) throw forbidden("This API key is missing the 'contacts:read' scope");
}

/** One key's limit for the routes that evaluate a segment. */
export async function limitSegmentReads(ctx: ApiKeyContext): Promise<void> {
  const limit = await checkRateLimit(`apikey-segment:${ctx.keyId}`, RATE_LIMITS.publicApiSegment);
  if (!limit.success) throw rateLimited(limit);
}

const owner = (ctx: ApiKeyContext) => ({ accountId: ctx.accountId, role: 'owner' }) as const;
const missing = (what: 'List' | 'Segment') => new ApiError('not_found', `${what} not found`, 404);

/** `whereOf`: the condition over `contacts c`, which must hold the workspace. */
async function contactPage(ctx: ApiKeyContext, request: Request, whereOf: (tx: TenantTransaction) => Promise<Prisma.Sql>) {
  const params = parseListParams(request), { limit } = params, cursor = catalogCursor(params.cursor);
  const rows = await withTenant(owner(ctx), async (tx) => {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
    const where = await whereOf(tx);
    // created_at as the database's own text, to the microsecond, for the cursor.
    return tx.$queryRaw<{ id: string; created_at: string }[]>(Prisma.sql`
      SELECT c.id::text AS id, to_jsonb(c.created_at) #>> '{}' AS created_at
      FROM contacts c WHERE ${where} AND c.created_at IS NOT NULL
        ${cursor ? Prisma.sql`AND (c.created_at, c.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
      ORDER BY c.created_at DESC, c.id DESC LIMIT ${limit + 1}`);
  }, getWorkerPrisma());
  const { items, nextCursor } = buildPage(rows, limit);
  if (!items.length) return { contacts: [] as ApiContact[], nextCursor };
  const { data, error } = await ctx.db.from('contacts').select(CONTACT_SELECT).eq('account_id', ctx.accountId).in('id', items.map((item) => item.id));
  if (error) throw new Error('Contacts could not be read');
  const byId = new Map((await serializeContacts(ctx.accountId, (data ?? []) as Record<string, unknown>[])).map((contact) => [contact.id, contact]));
  // A contact deleted since the first read is left out.
  return { contacts: items.flatMap((item) => byId.get(item.id) ?? []), nextCursor };
}

const audiencePage = (ctx: ApiKeyContext, request: Request, filterOf: (tx: TenantTransaction) => Promise<AudienceFilter>) =>
  contactPage(ctx, request, async (tx) => {
    const filter = await filterOf(tx);
    // Refused rather than read: a filter that names a tag which is gone, or a list still being copied, finds the wrong people.
    await assertFilterReferences(tx, ctx.accountId, filter);
    return compileAudienceFilter(ctx.accountId, filter);
  });

/**
 * GET /api/v1/contacts?search= while CONTACT_TOOLS_ENABLED is on (A07, 155): name and phone as without it, and the WhatsApp and
 * Instagram usernames, with or without a leading @. `search` is not empty and holds no % or backslash (sanitizeSearch).
 */
export async function searchContactPage(ctx: ApiKeyContext, request: Request, search: string, tagId: string | null) {
  const like = `%${search}%`, username = search.replace(/^@/, '').trim(), handle = containsPattern(username);
  try {
    return await contactPage(ctx, request, async () => Prisma.sql`c.account_id=${ctx.accountId}::uuid
      AND (c.name ILIKE ${like} OR c.phone ILIKE ${like} ${username ? Prisma.sql`OR c.wa_username ILIKE ${handle}
        OR EXISTS (SELECT 1 FROM contact_channel_identities i WHERE i.account_id=c.account_id AND i.contact_id=c.id
          AND i.channel='instagram' AND i.username ILIKE ${handle})` : Prisma.empty})
      ${tagId ? Prisma.sql`AND EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.account_id=c.account_id AND ct.contact_id=c.id AND ct.tag_id=${tagId}::uuid)` : Prisma.empty}`);
  } catch (err) {
    if (isStatementTimeout(err)) throw new ApiError('unavailable', 'This search took over 10 seconds. Try again in a moment, with a longer search text.', 503);
    // Only the code: a database message can carry the search text.
    throw new Error(`Contact search failed (${errorCode(err)})`);
  }
}

/** GET /api/v1/lists: counting the members of large lists takes long. */
export const listsPage = (ctx: ApiKeyContext, request: Request) => slowCall(ctx.accountId, () =>
  listCatalog(ctx, request, { table: 'contact_lists', columns: LIST_COLUMNS, serialize: serializeList, statementTimeoutMs: STATEMENT_TIMEOUT_MS }));

export async function listContactPage(ctx: ApiKeyContext, request: Request, id: string) {
  if (!UUID.test(id)) throw missing('List');
  return slowCall(ctx.accountId, () => audiencePage(ctx, request, async (tx) => {
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contact_lists WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
    if (!found.length) throw missing('List');
    return listFilter(id);
  }));
}

export async function segmentContactPage(ctx: ApiKeyContext, request: Request, id: string) {
  if (!UUID.test(id)) throw missing('Segment');
  return slowCall(ctx.accountId, () => audiencePage(ctx, request, (tx) => loadSegmentFilter(tx, ctx.accountId, id)));
}

/** One segment with how many contacts match now and how many of them may be sent marketing. */
export async function readSegment(ctx: ApiKeyContext, id: string) {
  if (!UUID.test(id)) throw missing('Segment');
  return slowCall(ctx.accountId, async () => {
    const [row] = await withTenant(owner(ctx), (tx) => tx.$queryRaw<Row[]>`
      SELECT ${Prisma.raw(SEGMENT_COLUMNS)} FROM segments WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`, getWorkerPrisma());
    if (!row) throw missing('Segment');
    const { total, sendable } = await previewAudience(owner(ctx), { segmentId: id }, { statementTimeoutMs: STATEMENT_TIMEOUT_MS, recheckProfiles: false });
    return { ...serializeSegment(row), total, sendable };
  });
}

/** The ids of `{ add?, remove? }`, in lower case. Throws a 400. */
export function parseListChange(bytes: Uint8Array): { add: string[]; remove: string[] } {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw badRequest('Request body must be JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'add' && key !== 'remove'))
    throw badRequest("Request body must be a JSON object with only 'add' and 'remove'");
  const read = (key: 'add' | 'remove') => {
    const value = (body as Record<string, unknown>)[key] ?? [];
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !UUID.test(id))) throw badRequest(`'${key}' must be an array of contact ids`);
    return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
  };
  const add = read('add'), remove = read('remove');
  if (!add.length && !remove.length) throw badRequest("Give contact ids in 'add' or 'remove'");
  if (add.length + remove.length > MAX_LIST_CHANGE) throw badRequest(`At most ${MAX_LIST_CHANGE} contacts can be added and removed in one call`);
  const removed = new Set(remove);
  if (add.some((id) => removed.has(id))) throw badRequest("The same contact is in 'add' and 'remove'");
  return { add, remove };
}

/** Changes a list's contacts. `not_found` names the ids that are no contacts of this workspace; nothing is done for those. */
export async function changeList(ctx: ApiKeyContext, id: string, change: { add: string[]; remove: string[] }) {
  const result = UUID.test(id) ? await changeListMembers(owner(ctx), id, change) : null;
  if (!result) throw missing('List');
  const ids = [...change.add, ...change.remove];
  const known = new Set((await withTenant(owner(ctx), (tx) => tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM contacts WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`, getWorkerPrisma())).map((row) => row.id));
  return { ...result, not_found: ids.filter((contactId) => !known.has(contactId)) };
}

function isStatementTimeout(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: { code?: unknown } } | null;
  return e?.code === '57014' || e?.meta?.code === '57014' || (typeof e?.message === 'string' && e.message.includes('statement timeout'));
}

/** The answer for an error of these routes. Of a database error only the code is logged: its message can carry a filter's values. */
export function audienceFailure(err: unknown) {
  if (err instanceof ApiError) return toApiErrorResponse(err);
  if (err instanceof PlanLimitError) return fail('plan_limit', err.message, 402);
  if (err instanceof AudienceNotFoundError) return toApiErrorResponse(missing('Segment'));
  if (err instanceof AudienceFilterError)
    return err.message === LIST_NOT_READY ? fail('list_not_ready', err.message, 409) : fail('segment_unusable', `This segment has to be edited in the app first: ${err.message}`, 409);
  if (isStatementTimeout(err)) return fail('timeout', 'This took over 10 seconds. Try again in a moment, with a smaller limit for the lists or a narrower segment.', 503);
  return toApiErrorResponse(new Error(`Lists and segments request failed (${errorCode(err)})`));
}
