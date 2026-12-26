// v3.2-e: POST /api/v1/contacts/bulk changes up to 500 contacts of the key's workspace in one call.
//
// The call is checked, then the row in api_contact_jobs and its first api.contacts_bulk job commit in one transaction
// before the 202. The worker takes 50 rows per pass, one transaction per row: the change and next_index commit together
// under a lock on the job row, so a retried or doubled pass never does a row twice. A contact erasure waits for the same
// lock and empties the contact's rows, which a running pass then reads as gone.
//
// Only name, email, company, custom fields and tags can be changed: any other field (consent and blocks above all) refuses
// the whole call. app.bulk_action is on and the rows are written here, so no automation, flow, webhook or CRM push starts,
// as with the app's own bulk actions. Row numbers and codes are all that is stored or logged about a problem.

import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { fieldType, normalizeFieldValue } from '@/lib/contacts/custom-field-types';
import { pickBestPhoneMatch } from '@/lib/contacts/dedupe';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { exitSequencesFor } from '@/lib/sequences/subscriptions';
import { parseInternationalPhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { CONTACT_PHONE_ERROR, existingTagIds, parseTagNames, resolveAuditUserId, tagKey } from './contacts';
import { CUSTOM_FIELD_PATCH_LIMITS, resolveFieldKey } from './custom-fields';
import { badRequest } from './respond';
import { digest } from './start-flow';

export const API_CONTACTS_BULK_JOB = 'api.contacts_bulk';
export const BULK_CONTACTS = { rows: 500, bodyBytes: 2 * 1024 * 1024, bodyTimeoutMs: 30_000, newTags: 100, openJobs: 5, pass: 50 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The columns a row can set, with their longest value (as in an import). */
const TEXT_FIELDS = { name: 200, email: 320, company: 200 } as const;
type TextField = keyof typeof TEXT_FIELDS;
const TEXT_KEYS = Object.keys(TEXT_FIELDS) as TextField[];
const ROW_FIELDS = new Set<string>(['id', 'phone', ...TEXT_KEYS, 'custom_fields', 'add_tags', 'remove_tags']);

/** One checked row: `id`, or `phone` as digits, and what to change. */
export type BulkItem = { id?: string; phone?: string; custom_fields?: Record<string, string | null>; add_tags?: string[]; remove_tags?: string[] }
  & { [K in TextField]?: string | null };

/** What the job's `errors` can hold. not_saved: the database refused the values. */
export type BulkRowError = 'not_found' | 'unknown_custom_field' | 'ambiguous_custom_field' | 'invalid_custom_field_value' | 'not_saved';

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** PostgreSQL stores neither a NUL nor half a surrogate pair. */
const storable = (value: unknown): boolean => typeof value === 'string' ? !value.includes('\0') && !/[\ud800-\udfff]/u.test(value)
  : Array.isArray(value) ? value.every(storable)
  : isObject(value) ? Object.entries(value).every(([key, item]) => storable(key) && storable(item)) : true;

function parseRow(row: unknown, at: string): BulkItem {
  if (!isObject(row)) throw badRequest(`${at} must be an object`);
  const unknown = Object.keys(row).find((key) => !ROW_FIELDS.has(key));
  if (unknown !== undefined) throw badRequest(`${at}: unknown field '${unknown.slice(0, 60)}'`);
  if (('id' in row) === ('phone' in row)) throw badRequest(`${at}: give either 'id' or 'phone'`);
  const item: BulkItem = {};
  if ('id' in row) {
    if (typeof row.id !== 'string' || !UUID.test(row.id)) throw badRequest(`${at}: 'id' must be a contact id`);
    item.id = row.id.toLowerCase();
  } else {
    const phone = typeof row.phone === 'string' ? parseInternationalPhone(row.phone) : null;
    if (!phone) throw badRequest(`${at}: ${CONTACT_PHONE_ERROR}`);
    item.phone = phone;
  }
  if (Object.keys(row).length < 2) throw badRequest(`${at}: nothing to change`);
  for (const key of TEXT_KEYS) {
    if (!(key in row)) continue;
    const value = row[key];
    if (value !== null && (typeof value !== 'string' || value.length > TEXT_FIELDS[key]))
      throw badRequest(`${at}: '${key}' must be a string of at most ${TEXT_FIELDS[key]} characters, or null`);
    item[key] = value;
  }
  if ('custom_fields' in row) {
    const { keys, value: longest } = CUSTOM_FIELD_PATCH_LIMITS;
    const fields = row.custom_fields;
    if (!isObject(fields) || Object.keys(fields).length > keys
      || Object.values(fields).some((value) => value !== null && (typeof value !== 'string' || value.length > longest)))
      throw badRequest(`${at}: 'custom_fields' must be an object of at most ${keys} fields, each a string of at most ${longest} characters or null`);
    item.custom_fields = fields as Record<string, string | null>;
  }
  for (const key of ['add_tags', 'remove_tags'] as const) {
    if (!(key in row)) continue;
    const names = parseTagNames(row[key]);
    if (!names) throw badRequest(`${at}: '${key}' must hold 1 to 50 tag names of at most 100 characters`);
    item[key] = names;
  }
  const removed = new Set(item.remove_tags?.map(tagKey));
  if (item.add_tags?.some((name) => removed.has(tagKey(name)))) throw badRequest(`${at}: the same tag is in 'add_tags' and 'remove_tags'`);
  if (!storable(item)) throw badRequest(`${at}: a text holds characters that cannot be stored`);
  return item;
}

/** The body `{ "contacts": [...] }` as checked rows. Throws a 400 (ApiError) for the first problem; nothing is written. */
export function parseBulkBody(bytes: Uint8Array): BulkItem[] {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw badRequest('Request body must be JSON');
  }
  if (!isObject(body) || !Array.isArray(body.contacts) || Object.keys(body).length !== 1)
    throw badRequest("Request body must be a JSON object with only 'contacts', an array");
  if (body.contacts.length < 1 || body.contacts.length > BULK_CONTACTS.rows)
    throw badRequest(`'contacts' must hold 1 to ${BULK_CONTACTS.rows} contacts`);
  const items = body.contacts.map((row, index) => parseRow(row, `contacts[${index}]`));
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const key = (item.id ?? item.phone)!;
    if (seen.has(key)) throw badRequest(`contacts[${index}]: this contact is in the call twice`);
    seen.add(key);
  });
  // Each name can become a tag of the workspace.
  if (new Set(items.flatMap((item) => item.add_tags ?? []).map(tagKey)).size > BULK_CONTACTS.newTags)
    throw badRequest(`'add_tags' can name at most ${BULK_CONTACTS.newTags} different tags in one call`);
  return items;
}

/** The number of a row whose contact an earlier row names in another way (its id, or its number written differently). */
async function repeatedRow(tx: TenantTransaction, accountId: string, items: BulkItem[]): Promise<number | null> {
  const phones = items.flatMap((item) => item.phone ?? []);
  if (!phones.length) return null;
  const rows = await tx.$queryRaw<{ id: string; phone: string; key: string }[]>`SELECT id::text AS id, phone, phone_normalized AS key
    FROM contacts WHERE account_id=${accountId}::uuid AND phone_normalized <> ''
      AND phone_normalized = ANY(${[...new Set(phones.flatMap(phoneVariants))]}::text[])`;
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    const id = item.id ?? pickBestPhoneMatch(phoneVariants(item.phone!).flatMap((key) => byKey.get(key) ?? []), item.phone!)?.id;
    if (id && seen.has(id)) return index;
    if (id) seen.add(id);
  }
  return null;
}

export type AcceptedBulkJob = { job_id: string; status: string; total: number };

/**
 * Stores the job and queues its first pass in one transaction. The workspace's lock makes two calls at once safe: the same
 * Idempotency-Key gives one job, and the limit of open jobs holds.
 */
export async function acceptBulkJob(input: { accountId: string; keyId: string; idempotencyKey: string | null; items: BulkItem[] }):
  Promise<{ job: AcceptedBulkJob } | { refused: 'idempotency_mismatch' | 'too_many_open' }> {
  assertLiveEffects('job');
  const { accountId, keyId, items } = input;
  const request = input.idempotencyKey ? digest(`${keyId}:${input.idempotencyKey}`) : randomUUID().replace(/-/g, '');
  const rows = JSON.stringify(items);
  const fingerprint = digest(rows);
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`api-contact-jobs:${accountId}`}, 0))`;
    // A worker that died on the last try leaves its job open with no pass to come: it ends here and frees its place. A locked
    // row still has something working on it.
    await tx.$executeRaw`UPDATE api_contact_jobs SET status='failed', items=NULL, finished_at=now() WHERE id IN (
      SELECT j.id FROM api_contact_jobs j WHERE j.account_id=${accountId}::uuid AND j.status IN ('queued','running')
        AND NOT EXISTS (SELECT 1 FROM jobs q WHERE q.tenant_id=j.account_id AND q.type=${API_CONTACTS_BULK_JOB}
          AND q.status IN ('pending','running') AND q.payload->>'jobId'=j.id::text)
      FOR UPDATE OF j SKIP LOCKED)`;
    const [known] = await tx.$queryRaw<(AcceptedBulkJob & { fingerprint: string })[]>`SELECT id::text AS job_id, status, total, fingerprint
      FROM api_contact_jobs WHERE account_id=${accountId}::uuid AND request_hash=${request}`;
    if (known) {
      if (known.fingerprint !== fingerprint) return { refused: 'idempotency_mismatch' as const };
      return { job: { job_id: known.job_id, status: known.status, total: known.total } };
    }
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM api_contact_jobs
      WHERE account_id=${accountId}::uuid AND status IN ('queued','running')`;
    if (n >= BULK_CONTACTS.openJobs) return { refused: 'too_many_open' as const };
    const repeated = await repeatedRow(tx, accountId, items);
    if (repeated !== null) throw badRequest(`contacts[${repeated}]: this contact is in the call twice`);
    const [job] = await tx.$queryRaw<AcceptedBulkJob[]>`INSERT INTO api_contact_jobs(account_id, api_key_id, request_hash, fingerprint, items, total)
      VALUES(${accountId}::uuid, ${keyId}::uuid, ${request}, ${fingerprint}, ${rows}::jsonb, ${items.length})
      RETURNING id::text AS job_id, status, total`;
    await queuePass(tx, accountId, job.job_id, 0);
    return { job };
  }, getWorkerPrisma());
}

/** One pass from row `from` (the payload holds the job's id only). */
async function queuePass(tx: TenantTransaction, accountId: string, jobId: string, from: number): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES(${API_CONTACTS_BULK_JOB}, ${accountId}::uuid, ${JSON.stringify({ jobId })}::jsonb, ${`api-contacts-bulk:${jobId}:${from}`}, 5)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

export interface BulkJobStatus {
  job_id: string; status: string; total: number; processed: number; updated: number; unchanged: number;
  errors: { index: number; code: BulkRowError }[]; created_at: Date; finished_at: Date | null;
}

/** A bulk job of this workspace, null when there is none (another workspace's reads the same). */
export async function readBulkJob(accountId: string, jobId: string): Promise<BulkJobStatus | null> {
  if (!UUID.test(jobId)) return null;
  const [job] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<BulkJobStatus[]>`SELECT id::text AS job_id, status, total,
      next_index AS processed, updated_count AS updated, unchanged_count AS unchanged, errors, created_at, finished_at
    FROM api_contact_jobs WHERE account_id=${accountId}::uuid AND id=${jobId}::uuid`, getWorkerPrisma());
  return job ?? null;
}

// ------------------------------------------------------------ the worker

interface PassContext { accountId: string; jobId: string; auditUserId: string; fields: { id: string; field_name: string; field_type: string; field_options: unknown }[] }
type RowOutcome = 'updated' | 'unchanged' | { error: BulkRowError };

/** Only the SQLSTATE (or Prisma code): the driver message can carry query values. */
export function errorCode(error: unknown): string {
  const e = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null;
  const code = e?.meta?.driverAdapterError?.cause?.originalCode ?? e?.meta?.code ?? e?.code;
  return typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? code : 'unknown';
}

/** The tag ids of `names`; a missing tag is created, once even when two jobs need it at the same time. */
async function tagIdsFor(tx: TenantTransaction, ctx: PassContext, names: string[]): Promise<string[]> {
  let known = await existingTagIds(tx, ctx.accountId, names);
  if (names.some((name) => !known.has(tagKey(name)))) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`api-contact-tags:${ctx.accountId}`}, 0))`;
    known = await existingTagIds(tx, ctx.accountId, names);
    const missing = names.filter((name) => !known.has(tagKey(name)));
    if (missing.length) await tx.$executeRaw`INSERT INTO tags(account_id, user_id, name)
      SELECT DISTINCT ON (lower(name)) ${ctx.accountId}::uuid, ${ctx.auditUserId}::uuid, name FROM unnest(${missing}::text[]) AS name`;
    known = await existingTagIds(tx, ctx.accountId, names);
    // Never "added" without the tag, nor a new copy of it at every row.
    if (names.some((name) => !known.has(tagKey(name)))) throw new Error('Tag not resolved');
  }
  return [...known.values()];
}

/** Applies one row, or refuses all of it: everything is checked before the first write. */
async function applyRow(tx: TenantTransaction, ctx: PassContext, item: BulkItem): Promise<RowOutcome> {
  const { accountId } = ctx;
  const match = item.id ? Prisma.sql`id=${item.id}::uuid`
    : Prisma.sql`phone_normalized <> '' AND phone_normalized = ANY(${phoneVariants(item.phone!)}::text[])`;
  // By id, the order crm_merge_contacts locks in: a number can match two contacts.
  const found = await tx.$queryRaw<{ id: string; phone: string }[]>`SELECT id::text AS id, phone FROM contacts
    WHERE account_id=${accountId}::uuid AND ${match} ORDER BY id FOR UPDATE`;
  const contactId = (item.id ? found[0] : pickBestPhoneMatch(found, item.phone!))?.id;
  if (!contactId) return { error: 'not_found' };

  const values = new Map<string, string | null>();
  for (const [key, raw] of Object.entries(item.custom_fields ?? {})) {
    const field = resolveFieldKey(key, ctx.fields);
    if (field === 'ambiguous') return { error: 'ambiguous_custom_field' };
    const definition = field && ctx.fields.find((f) => f.id === field.id);
    if (!definition) return { error: 'unknown_custom_field' };
    // As the single update: text is kept as sent, a number, date or choice field takes a value of its type.
    const typed = raw === null || fieldType(definition) === 'text' ? { ok: true as const, value: raw } : normalizeFieldValue(definition, raw);
    if (!typed.ok) return { error: 'invalid_custom_field_value' };
    values.set(definition.id, typed.value);
  }

  let changed = 0;
  const columns = TEXT_KEYS.filter((key) => key in item);
  if (columns.length) {
    // Fixed column names from TEXT_FIELDS, never input.
    const sets = columns.map((key) => Prisma.sql`${Prisma.raw(key)}=${item[key]}`);
    const differs = columns.map((key) => Prisma.sql`${Prisma.raw(key)} IS DISTINCT FROM ${item[key]}::text`);
    changed += await tx.$executeRaw(Prisma.sql`UPDATE contacts SET ${Prisma.join(sets)}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND (${Prisma.join(differs, ' OR ')})`);
  }
  const cleared = [...values].filter(([, value]) => value === null).map(([id]) => id);
  if (cleared.length) changed += await tx.$executeRaw`DELETE FROM contact_custom_values
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id = ANY(${cleared}::uuid[])`;
  const written = [...values].filter((entry): entry is [string, string] => entry[1] !== null);
  if (written.length) changed += await tx.$executeRaw`INSERT INTO contact_custom_values(account_id, contact_id, custom_field_id, value)
    SELECT ${accountId}::uuid, ${contactId}::uuid, v.id, v.value
      FROM unnest(${written.map(([id]) => id)}::uuid[], ${written.map(([, value]) => value)}::text[]) AS v(id, value)
    ON CONFLICT (contact_id, custom_field_id) DO UPDATE SET value=EXCLUDED.value
      WHERE contact_custom_values.value IS DISTINCT FROM EXCLUDED.value`;
  if (item.remove_tags) changed += await tx.$executeRaw`DELETE FROM contact_tags ct USING tags t
    WHERE ct.account_id=${accountId}::uuid AND ct.contact_id=${contactId}::uuid AND t.account_id=ct.account_id AND t.id=ct.tag_id
      AND lower(btrim(t.name)) IN (SELECT lower(name) FROM unnest(${item.remove_tags}::text[]) AS name)`;
  if (item.add_tags) {
    const added = await tx.$queryRaw<{ id: string }[]>`INSERT INTO contact_tags(account_id, contact_id, tag_id)
      SELECT ${accountId}::uuid, ${contactId}::uuid, id FROM unnest(${await tagIdsFor(tx, ctx, item.add_tags)}::uuid[]) AS id
      ON CONFLICT (contact_id, tag_id) DO NOTHING RETURNING tag_id::text AS id`;
    // Sequences set to "Exit when tagged" stop, as with the app's bulk tag.
    for (const tag of added) await exitSequencesFor(tx, { accountId, contactId, reason: 'tagged', tagId: tag.id });
    changed += added.length;
  }
  return changed ? 'updated' : 'unchanged';
}

/** Counts row `index` and moves on; after the last one the same statement finishes the job and empties its rows. True while rows are left. */
async function advance(tx: TenantTransaction, ctx: PassContext, index: number, outcome: RowOutcome): Promise<boolean> {
  const errors = typeof outcome === 'object' ? [{ index, code: outcome.error }] : [];
  const [job] = await tx.$queryRaw<{ status: string }[]>`UPDATE api_contact_jobs SET next_index=next_index+1,
      updated_count=updated_count+${outcome === 'updated' ? 1 : 0}::int, unchanged_count=unchanged_count+${outcome === 'unchanged' ? 1 : 0}::int,
      errors=errors || ${JSON.stringify(errors)}::jsonb,
      status=CASE WHEN next_index+1 >= total THEN 'done' ELSE 'running' END,
      items=CASE WHEN next_index+1 >= total THEN NULL ELSE items END,
      finished_at=CASE WHEN next_index+1 >= total THEN now() END
    WHERE account_id=${ctx.accountId}::uuid AND id=${ctx.jobId}::uuid AND next_index=${index} AND status IN ('queued','running')
    RETURNING status`;
  return job?.status !== 'done';
}

/** The next row, with its progress, in one transaction. False when the job has no more rows (or is gone). */
async function runNextRow(ctx: PassContext): Promise<boolean> {
  const scope = { accountId: ctx.accountId, role: 'owner' } as const;
  let index = -1;
  try {
    return await withTenant(scope, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
      // The lock keeps a second pass, and an erasure, out until this row is committed.
      const [job] = await tx.$queryRaw<{ next_index: number; item: BulkItem | null }[]>`SELECT next_index, items->next_index AS item
        FROM api_contact_jobs WHERE account_id=${ctx.accountId}::uuid AND id=${ctx.jobId}::uuid AND status IN ('queued','running') FOR UPDATE`;
      if (!job) return false;
      index = job.next_index;
      // Null: the contact was erased while the job waited.
      return advance(tx, ctx, index, job.item ? await applyRow(tx, ctx, job.item) : { error: 'not_found' });
    }, getWorkerPrisma());
  } catch (error) {
    // Values the database refuses (SQLSTATE 22 and 23) are this row's problem; anything else is tried again.
    if (index < 0 || !/^2[23]/.test(errorCode(error))) throw error;
    return withTenant(scope, (tx) => advance(tx, ctx, index, { error: 'not_saved' }), getWorkerPrisma());
  }
}

/** The `api.contacts_bulk` job: one pass of 50 rows, then the next pass is queued. A job already finished is a no-op. */
export async function handleContactsBulkJob(accountId: string, payload: Record<string, unknown>,
  attempt: { attempts: number; maxAttempts: number }, assertLease: () => void = () => {}): Promise<void> {
  const { jobId } = payload;
  if (typeof jobId !== 'string' || !UUID.test(jobId)) throw new Error('Invalid api.contacts_bulk contract');
  const scope = { accountId, role: 'owner' } as const;
  try {
    const auditUserId = await resolveAuditUserId(databaseAdmin(scope), accountId);
    const fields = await withTenant(scope, (tx) => tx.$queryRaw<PassContext['fields']>`SELECT id::text AS id, field_name, field_type, field_options
      FROM custom_fields WHERE account_id=${accountId}::uuid ORDER BY created_at, id`, getWorkerPrisma());
    const ctx = { accountId, jobId, auditUserId, fields };
    for (let done = 0; done < BULK_CONTACTS.pass; done++) {
      assertLease();
      if (!(await runNextRow(ctx))) return;
    }
    await withTenant(scope, async (tx) => {
      const [job] = await tx.$queryRaw<{ next_index: number }[]>`SELECT next_index FROM api_contact_jobs
        WHERE account_id=${accountId}::uuid AND id=${jobId}::uuid AND status='running'`;
      if (job) await queuePass(tx, accountId, jobId, job.next_index);
    }, getWorkerPrisma());
  } catch (error) {
    console.error('[api contacts bulk] pass failed', { jobId, code: errorCode(error) });
    // The last try: the job ends here, keeps its counts and loses its rows.
    if (attempt.attempts >= attempt.maxAttempts) await withTenant(scope, (tx) => tx.$executeRaw`UPDATE api_contact_jobs
      SET status='failed', items=NULL, finished_at=now()
      WHERE account_id=${accountId}::uuid AND id=${jobId}::uuid AND status IN ('queued','running')`, getWorkerPrisma());
    // Not the error itself: its message can carry the row's values.
    throw new Error('Bulk contact update pass failed');
  }
}
