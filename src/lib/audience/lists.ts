// ============================================================
// Static contact lists: hand-picked contacts, unlike segments which
// are live filters. Runs in the caller's tenant transaction on the app
// role, so RLS decides read (any member) and write (agent and above).
// ============================================================

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ForbiddenError } from '@/lib/auth/errors';
import { checkPastedNumbers, PASTE_LIMITS } from '@/lib/broadcast-csv';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { AudienceFilterError, LIST_NOT_READY, type AudienceFilter } from './filter';
import { pageContacts, type ContactPage } from './segments';
import { loadPhoneMask, PHONE_MASKED_MESSAGE } from '@/lib/inbox/masking-apply';
import { gateLimit, requireContactRoom } from '@/lib/billing/limits';

export interface ContactList {
  id: string;
  name: string;
  member_count: number;
  created_at: string;
  /** v3.1-b: 'pending' while a frozen segment is being copied in, 'failed' when that could not finish; null = ready. */
  freeze_state: 'pending' | 'failed' | null;
}

export const MAX_LIST_CHANGE = 1000;
const DUPLICATE = 'A list with this name already exists';
const nameSchema = z.string().trim().min(1, 'Enter a list name').max(100, 'List names are at most 100 characters');
const changeSchema = z.object({
  add: z.array(z.string().uuid()).max(MAX_LIST_CHANGE).optional(),
  remove: z.array(z.string().uuid()).max(MAX_LIST_CHANGE).optional(),
}).strict().refine((c) => c.add?.length || c.remove?.length, 'Choose contacts to add or remove');

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new AudienceFilterError(parsed.error.issues[0]?.message ?? 'Invalid request');
  return parsed.data;
}

/** The filter that selects one list's members (lists reuse the audience engine). */
export const listFilter = (listId: string): AudienceFilter => ({ conditions: [{ field: 'list', op: 'in_any', listIds: [listId] }] });

/**
 * A list's state and size, over `contact_lists`; also what GET /api/v1/lists shows. A copy still 'pending' after 30 minutes
 * reads as failed (its worker died); the stored state stays, so a late job still fills the list. Archived contacts stay
 * members and are not counted: no list shows them and no campaign takes them (A07, 152).
 */
export const LIST_STATE_COLUMNS = `CASE WHEN freeze_state='pending' AND created_at < now() - interval '30 minutes' THEN 'failed' ELSE freeze_state END AS freeze_state,
      ((SELECT count(*) FROM contact_list_members m WHERE m.account_id=contact_lists.account_id AND m.list_id=contact_lists.id)
        - (SELECT count(*) FROM contacts c JOIN contact_list_members m ON m.account_id=c.account_id AND m.contact_id=c.id
          WHERE c.account_id=contact_lists.account_id AND c.archived_at IS NOT NULL AND m.list_id=contact_lists.id))::int AS member_count`;

export function listLists(ctx: TenantContext): Promise<ContactList[]> {
  return withTenant(ctx, (tx) => tx.$queryRaw<ContactList[]>`
    SELECT id::text, name, created_at, ${Prisma.raw(LIST_STATE_COLUMNS)}
    FROM contact_lists WHERE account_id=${ctx.accountId}::uuid ORDER BY name`);
}

/** Refuses when the plan has no room for one more list. */
export const requireListRoom = (tx: TenantTransaction, accountId: string) => gateLimit(tx, accountId, 'lists', async () =>
  (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM contact_lists WHERE account_id=${accountId}::uuid AND archived_at IS NULL`)[0].n);

export async function createList(ctx: TenantContext, input: unknown): Promise<ContactList> {
  const name = parse(nameSchema, (input as { name?: unknown } | null)?.name);
  return withTenant(ctx, async (tx) => {
    await requireListRoom(tx, ctx.accountId);
    const rows = await tx.$queryRaw<ContactList[]>`
      INSERT INTO contact_lists(account_id,user_id,name) VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${name})
      ON CONFLICT (account_id,name) DO NOTHING RETURNING id::text, name, created_at, 0 AS member_count, NULL::text AS freeze_state`;
    if (!rows[0]) throw new AudienceFilterError(DUPLICATE);
    return rows[0];
  });
}

const pasteSchema = z.object({
  text: z.string().min(1, 'No valid numbers found').max(PASTE_LIMITS.chars, 'This text is too long'),
  /** Read into numbers written without '+'; without one those are not valid. */
  defaultCountryCode: z.string().regex(/^[1-9]\d{0,2}$/, 'Enter a country code, such as 91').nullish(),
  consentConfirmed: z.literal(true, { error: 'Confirm that these people agreed to get WhatsApp messages from you' }),
  name: nameSchema.optional(),
}).strict();

export interface PastedListResult {
  list: ContactList;
  counts: { pasted: number; completed: number; duplicates: number; invalid: number; new_contacts: number; opted_out: number };
}

/**
 * "Paste numbers" (ie-b): up to 500 pasted numbers become contacts (new ones only) and one ordinary list, all or
 * nothing. Opted-out and blocked people stay in the list and are counted; the campaign rules leave them out.
 * The consent tick is recorded in the audit log, with counts and never a number.
 */
export async function createPastedList(ctx: TenantContext, input: unknown, now = new Date()): Promise<PastedListResult> {
  const { text, defaultCountryCode, name } = parse(pasteSchema, input);
  const checked = checkPastedNumbers(text, defaultCountryCode ?? null);
  if (checked.tooMany) throw new AudienceFilterError(`Paste at most ${PASTE_LIMITS.numbers} numbers`);
  if (!checked.numbers.length) throw new AudienceFilterError('No valid numbers found');
  const base = name ?? `Pasted numbers ${now.toISOString().slice(0, 16).replace('T', ' ')}`;

  return withTenant(ctx, async (tx) => {
    // Like an import: no contact webhooks, and never for a member who may not see numbers.
    await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
    if (await loadPhoneMask(tx, ctx)) throw new ForbiddenError(PHONE_MASKED_MESSAGE);
    const numbers = JSON.stringify(checked.numbers);
    const existing = new Set((await tx.$queryRaw<{ phone: string }[]>`
      SELECT phone_normalized AS phone FROM contacts WHERE account_id=${ctx.accountId}::uuid
        AND phone_normalized IN (SELECT value FROM jsonb_array_elements_text(${numbers}::jsonb))`).map((row) => row.phone));
    const fresh = checked.numbers.filter((number) => !existing.has(number));
    let newContacts = 0;
    if (fresh.length) {
      await requireContactRoom(tx, ctx.accountId, fresh.length);
      // Sorted, so overlapping imports take the unique index's locks in one order.
      newContacts = await tx.$executeRaw`INSERT INTO contacts(account_id,user_id,phone)
        SELECT ${ctx.accountId}::uuid, ${ctx.userId}::uuid, '+' || x.phone
        FROM jsonb_array_elements_text(${JSON.stringify(fresh)}::jsonb) AS x(phone) ORDER BY x.phone
        ON CONFLICT (account_id, phone_normalized) WHERE phone_normalized <> '' DO NOTHING`;
    }
    await requireListRoom(tx, ctx.accountId);
    let list: ContactList | undefined;
    // Two pastes in one minute, or a name already taken: "Name (2)" up to "Name (9)".
    for (let n = 1; n <= 9 && !list; n++) {
      const suffix = n === 1 ? '' : ` (${n})`;
      [list] = await tx.$queryRaw<ContactList[]>`
        INSERT INTO contact_lists(account_id,user_id,name)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${base.slice(0, 100 - suffix.length) + suffix})
        ON CONFLICT (account_id,name) DO NOTHING RETURNING id::text, name, created_at, 0 AS member_count, NULL::text AS freeze_state`;
    }
    if (!list) throw new AudienceFilterError(DUPLICATE);
    const members = await tx.$executeRaw`
      INSERT INTO contact_list_members(account_id,list_id,contact_id)
      SELECT c.account_id, ${list.id}::uuid, c.id FROM contacts c WHERE c.account_id=${ctx.accountId}::uuid
        AND c.phone_normalized IN (SELECT value FROM jsonb_array_elements_text(${numbers}::jsonb))
      ON CONFLICT DO NOTHING`;
    const [{ n: optedOut }] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM contact_list_members m JOIN contacts c ON c.account_id=m.account_id AND c.id=m.contact_id
      WHERE m.account_id=${ctx.accountId}::uuid AND m.list_id=${list.id}::uuid AND (c.opted_out_at IS NOT NULL OR c.blocked_at IS NOT NULL)`;
    const metadata = { list_id: list.id, numbers: checked.numbers.length, new_contacts: newContacts, consent_confirmed: true };
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'lists.pasted',${list.id},${JSON.stringify(metadata)}::jsonb)`;
    return {
      list: { ...list, member_count: members },
      counts: { pasted: checked.numbers.length, completed: checked.completed, duplicates: checked.duplicates, invalid: checked.invalid,
        new_contacts: newContacts, opted_out: optedOut },
    };
  });
}

/** Returns false when the id is not a list of this account. */
export async function deleteList(ctx: TenantContext, id: string): Promise<boolean> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      DELETE FROM contact_lists WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid RETURNING id::text`;
    return rows.length > 0;
  });
}

/**
 * Locks a list whose members are about to change; false when it is not this account's. A list a frozen segment is still
 * being copied into, or whose copy failed (v3.1-b), is refused without waiting for the copy, which holds the row.
 */
export async function lockListForChange(tx: TenantTransaction, accountId: string, id: string): Promise<boolean> {
  const locked = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM contact_lists WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND freeze_state IS NULL FOR UPDATE`;
  if (locked.length) return true;
  const unready = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM contact_lists WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND freeze_state IS NOT NULL`;
  if (unready.length) throw new AudienceFilterError(LIST_NOT_READY);
  return false;
}

/**
 * Add and/or remove contacts. Only contacts of this account are added;
 * duplicates are ignored. Returns null when the list is not this account's.
 */
export async function changeListMembers(
  ctx: TenantContext,
  id: string,
  input: unknown,
): Promise<{ added: number; removed: number } | null> {
  const change = parse(changeSchema, input);
  return withTenant(ctx, async (tx) => {
    if (!await lockListForChange(tx, ctx.accountId, id)) return null;
    const added = change.add?.length
      ? await tx.$executeRaw`
          INSERT INTO contact_list_members(account_id,list_id,contact_id)
          SELECT c.account_id, ${id}::uuid, c.id FROM contacts c
          WHERE c.account_id=${ctx.accountId}::uuid
            AND c.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(change.add)}::jsonb))
          ON CONFLICT DO NOTHING`
      : 0;
    const removed = change.remove?.length
      ? await tx.$executeRaw`
          DELETE FROM contact_list_members WHERE account_id=${ctx.accountId}::uuid AND list_id=${id}::uuid
            AND contact_id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(change.remove)}::jsonb))`
      : 0;
    await tx.$executeRaw`UPDATE contact_lists SET updated_at=now() WHERE id=${id}::uuid`;
    return { added, removed };
  });
}

/** One page of a list's contacts; null when the list is not this account's. */
export async function listContacts(ctx: TenantContext, id: string, page: ContactPage) {
  return withTenant(ctx, async (tx) => {
    const list = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM contact_lists WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
    return list[0] ? pageContacts(tx, ctx.accountId, listFilter(id), { ...page, maskPhones: await loadPhoneMask(tx, ctx) }) : null;
  });
}
