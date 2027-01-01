// Sequence subscriptions (Stage 5, 5H): how a contact enters and leaves a
// sequence. Called by the flow engine's Actions step (subscribe_sequence,
// unsubscribe_sequence) and its `sequence` condition (5B), by Instagram
// opt-out (5D: endSequencesForContact), by members on the Sequences page, and
// (batch 7) by an event feed through exitSequencesFor ("Exit when").
//
// Every function takes a tenant transaction of `accountId` (an app session or
// the worker); RLS keeps it to the workspace, and the composite foreign keys
// refuse another workspace's contact or sequence. Subscribing is idempotent:
// an active subscription is left as it is; an ended one starts again from the
// first message. Unsubscribing ends it at once: the worker never sends to an
// ended subscription, and a send already claimed does not reopen it.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { ChannelAccess } from '@/lib/inbox/channel-access';
import { instagramConfig } from '@/lib/instagram/config';
import type { SequenceDelayUnit } from '@/types';
import { dueAt } from './schedule';
import type { SequenceExitReason } from './whatsapp';

export type SubscribeResult = 'subscribed' | 'already_subscribed' | 'unavailable';

/**
 * Subscribes the contact. 'unavailable' when the sequence is archived or not in
 * this workspace, or the contact is not. Instagram and WhatsApp sequences alike.
 */
export async function subscribeInTx(tx: TenantTransaction, accountId: string, contactId: string, sequenceId: string,
  now: Date = new Date()): Promise<SubscribeResult> {
  const [target] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT true AS ok FROM sequences q
    JOIN contacts c ON c.account_id = q.account_id AND c.id = ${contactId}::uuid
    WHERE q.account_id = ${accountId}::uuid AND q.id = ${sequenceId}::uuid AND q.status <> 'archived'`;
  if (!target) return 'unavailable';
  const due = await firstDue(tx, accountId, sequenceId, now);
  // No row back: a running subscription was left as it is.
  const rows = await tx.$queryRaw<{ ok: number }[]>(Prisma.sql`
    INSERT INTO sequence_subscriptions(account_id, sequence_id, contact_id, subscribed_at, next_position, next_due_at, status)
    VALUES(${accountId}::uuid, ${sequenceId}::uuid, ${contactId}::uuid, ${now}, 0, ${due}, 'active')
    ON CONFLICT (account_id, sequence_id, contact_id) DO UPDATE SET
      status = 'active', subscribed_at = EXCLUDED.subscribed_at, next_position = 0, next_due_at = EXCLUDED.next_due_at,
      claimed_at = NULL, ended_at = NULL, exit_reason = NULL
    WHERE sequence_subscriptions.status IN ('completed','unsubscribed')
    RETURNING 1 AS ok`);
  return rows.length ? 'subscribed' : 'already_subscribed';
}

/** The chat an Instagram sequence writes in: the contact's most recently active one. (WhatsApp: pickConversation.) */
export async function instagramSequenceChat(tx: TenantTransaction, accountId: string, contactId: string):
  Promise<{ id: string; channel: string; instagram_account_id: string | null } | null> {
  const [row] = await tx.$queryRaw<{ id: string; channel: string; instagram_account_id: string | null }[]>`
    SELECT id::text AS id, channel, instagram_account_id::text AS instagram_account_id FROM conversations
    WHERE account_id = ${accountId}::uuid AND contact_id = ${contactId}::uuid AND channel = 'instagram'
    ORDER BY last_message_at DESC NULLS LAST, created_at DESC LIMIT 1`;
  return row ?? null;
}

/** The first message (lowest position) is due its delay after now; no message yet: waits until one is added. */
async function firstDue(tx: TenantTransaction, accountId: string, sequenceId: string, now: Date): Promise<Date | null> {
  const [first] = await tx.$queryRaw<{ delay_amount: number; delay_unit: SequenceDelayUnit }[]>`
    SELECT delay_amount, delay_unit FROM sequence_messages
    WHERE account_id = ${accountId}::uuid AND sequence_id = ${sequenceId}::uuid ORDER BY position LIMIT 1`;
  return first ? dueAt(now, { amount: first.delay_amount, unit: first.delay_unit }) : null;
}

/** Why many-at-once leaves a person out; the first that applies. `joined_before`: is in this sequence, or was at any time;
 * `no_access`: the chat it would write in is on a channel the member may not use. */
export const SEQUENCE_LEFT_OUT = ['archived', 'blocked', 'opted_out', 'joined_before', 'no_address', 'no_access'] as const;
export type SequenceLeftOut = Record<(typeof SEQUENCE_LEFT_OUT)[number], number>;

/**
 * Many contacts into one sequence (A07, 172), for contacts/bulk.ts, which holds their rows. Unlike subscribeInTx it never starts an
 * ended subscription again, so one click never sends the same messages twice. `preview` only counts. Null when the sequence is
 * archived, not in this workspace, or on Instagram while that is off here. Starts no flow and sends no webhook. `access`: the channels of
 * the member who asks; the rule for one contact (store.ts), for all of them at once.
 */
export async function subscribeManyInTx(tx: TenantTransaction, accountId: string, contactIds: readonly string[], sequenceId: string,
  { preview = false, now = new Date(), access }: { preview?: boolean; now?: Date; access?: ChannelAccess } = {}): Promise<{ joined: number; leftOut: SequenceLeftOut } | null> {
  // Held, so archiving the sequence waits; a count needs no lock.
  const [sequence] = await tx.$queryRaw<{ channel: string }[]>(Prisma.sql`SELECT channel FROM sequences
    WHERE account_id = ${accountId}::uuid AND id = ${sequenceId}::uuid AND status <> 'archived' ${preview ? Prisma.empty : Prisma.sql`FOR SHARE`}`);
  if (!sequence || (sequence.channel === 'instagram' && !instagramConfig())) return null;
  const instagram = sequence.channel === 'instagram';
  const address = instagram
    ? Prisma.sql`EXISTS (SELECT 1 FROM conversations v WHERE v.account_id = c.account_id AND v.contact_id = c.id AND v.channel = 'instagram' AND v.instagram_account_id IS NOT NULL)`
    : Prisma.sql`(c.phone_normalized <> '' OR c.wa_user_id IS NOT NULL)`;
  // The chat as in instagramSequenceChat and pickConversation. No chat: no rule, as nothing is written.
  const elsewhere = !access?.restricted ? Prisma.sql`false` : instagram
    ? Prisma.sql`(SELECT (v.instagram_account_id = ANY(${[...access.instagram]}::uuid[])) IS NOT TRUE FROM conversations v
        WHERE v.account_id = c.account_id AND v.contact_id = c.id AND v.channel = 'instagram' ORDER BY v.last_message_at DESC NULLS LAST, v.created_at DESC LIMIT 1)`
    : Prisma.sql`(SELECT (v.whatsapp_config_id = ANY(${[...access.whatsapp]}::uuid[])) IS NOT TRUE FROM conversations v
        WHERE v.account_id = c.account_id AND v.contact_id = c.id AND v.channel = 'whatsapp'
        ORDER BY (SELECT max(m.created_at) FROM messages m WHERE m.account_id = v.account_id AND m.conversation_id = v.id AND m.sender_type = 'customer') DESC NULLS LAST,
          v.created_at DESC LIMIT 1)`;
  const people = await tx.$queryRaw<{ id: string; reason: keyof SequenceLeftOut | null }[]>(Prisma.sql`
    SELECT c.id::text AS id, CASE WHEN c.archived_at IS NOT NULL THEN 'archived' WHEN c.blocked_at IS NOT NULL THEN 'blocked'
      WHEN c.opted_out_at IS NOT NULL OR (${instagram} AND c.instagram_opted_out_at IS NOT NULL) THEN 'opted_out'
      WHEN EXISTS (SELECT 1 FROM sequence_subscriptions s WHERE s.account_id = c.account_id AND s.sequence_id = ${sequenceId}::uuid AND s.contact_id = c.id) THEN 'joined_before'
      WHEN NOT ${address} THEN 'no_address' WHEN ${elsewhere} THEN 'no_access' END AS reason
    FROM contacts c WHERE c.account_id = ${accountId}::uuid AND c.id = ANY(${[...contactIds]}::uuid[])`);
  const leftOut = Object.fromEntries(SEQUENCE_LEFT_OUT.map((reason) => [reason, people.filter((p) => p.reason === reason).length])) as SequenceLeftOut;
  const joining = people.filter((p) => !p.reason).map((p) => p.id);
  if (preview || !joining.length) return { joined: joining.length, leftOut };
  const joined = await tx.$executeRaw`
    INSERT INTO sequence_subscriptions(account_id, sequence_id, contact_id, subscribed_at, next_position, next_due_at, status)
    SELECT ${accountId}::uuid, ${sequenceId}::uuid, id, ${now}, 0, ${await firstDue(tx, accountId, sequenceId, now)}, 'active' FROM unnest(${joining}::uuid[]) AS id
    ON CONFLICT (account_id, sequence_id, contact_id) DO NOTHING`;
  // A flow or a member was faster for some of them.
  leftOut.joined_before += joining.length - joined;
  return { joined, leftOut };
}

/** Ends the contact's subscription. True when one was running. */
export async function unsubscribeInTx(tx: TenantTransaction, accountId: string, contactId: string, sequenceId: string): Promise<boolean> {
  const ended = await tx.$executeRaw`UPDATE sequence_subscriptions
    SET status = 'unsubscribed', ended_at = now(), next_due_at = NULL, claimed_at = NULL
    WHERE account_id = ${accountId}::uuid AND sequence_id = ${sequenceId}::uuid AND contact_id = ${contactId}::uuid
      AND status IN ('active','sending')`;
  return ended > 0;
}

/** Ends every running subscription of the contact, or of several (Instagram opt-out, block, archive). Returns how many ended. */
export async function endSequencesForContact(tx: TenantTransaction, accountId: string, contactId: string | readonly string[]): Promise<number> {
  return tx.$executeRaw`UPDATE sequence_subscriptions
    SET status = 'unsubscribed', ended_at = now(), next_due_at = NULL, claimed_at = NULL
    WHERE account_id = ${accountId}::uuid AND contact_id = ANY(${typeof contactId === 'string' ? [contactId] : contactId}::uuid[])
      AND status IN ('active','sending')`;
}

/** What happened to the contact, as the event paths name it ('bought' is stored as exit_reason 'purchased'). */
export type SequenceExitEvent = 'replied' | 'tagged' | 'bought';
const EXIT_REASON: Record<SequenceExitEvent, SequenceExitReason> = { replied: 'replied', tagged: 'tagged', bought: 'purchased' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Exit when", pushed by the event paths: the inbound message path (replied),
 * the tag writers (tagged) and the order.paid event dispatch (bought). Stops
 * the contact's running subscriptions whose sequence exits on that event
 * (exit_on_reply, exit_on_tag_id equal to `tagId`, exit_on_purchase) and that
 * began at or before `at` (default now: an event from before joining never
 * ends a later subscription). The subscription ends as completed with its
 * exit_reason. A subscription mid-send ('sending') is left to the worker: its
 * claimed send must settle (or be reconciled), and the worker's own check
 * before the next step ends it. `contactId` may list several contacts (bulk tagging). The
 * worker checks the same rules before every step, so this is the fast path,
 * not the only one. Runs in the caller's transaction, scoped to `accountId`.
 * Returns how many ended.
 */
export async function exitSequencesFor(tx: TenantTransaction, input: {
  accountId: string; contactId: string | readonly string[]; reason: SequenceExitEvent; tagId?: string | null; at?: Date;
}): Promise<number> {
  const { accountId, reason } = input;
  const contactIds = (typeof input.contactId === 'string' ? [input.contactId] : [...input.contactId]).filter((id) => UUID.test(id));
  if (!contactIds.length || !UUID.test(accountId)) return 0;
  if (reason === 'tagged' && !(input.tagId && UUID.test(input.tagId))) return 0;
  const rule = reason === 'replied' ? Prisma.sql`q.exit_on_reply`
    : reason === 'bought' ? Prisma.sql`q.exit_on_purchase`
    : Prisma.sql`q.exit_on_tag_id = ${input.tagId}::uuid`;
  return tx.$executeRaw(Prisma.sql`UPDATE sequence_subscriptions s
    SET status = 'completed', ended_at = now(), next_due_at = NULL, claimed_at = NULL, exit_reason = ${EXIT_REASON[reason]}
    FROM sequences q
    WHERE s.account_id = ${accountId}::uuid AND s.contact_id = ANY(${contactIds}::uuid[]) AND s.status = 'active'
      AND s.subscribed_at <= COALESCE(${input.at ?? null}::timestamptz, now())
      AND q.account_id = s.account_id AND q.id = s.sequence_id AND ${rule}`);
}

/** The `sequence` condition: whether the contact has a running subscription to the sequence. */
export async function contactInSequence(tx: TenantTransaction, accountId: string, contactId: string, sequenceId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT true AS ok FROM sequence_subscriptions
    WHERE account_id = ${accountId}::uuid AND sequence_id = ${sequenceId}::uuid AND contact_id = ${contactId}::uuid
      AND status IN ('active','sending')`;
  return rows.length > 0;
}

/** The same calls from server code that has no transaction (the flow engine): the worker connection, owner scope. */
export const sequenceSubscriptions = {
  subscribe: (accountId: string, contactId: string, sequenceId: string) =>
    withTenant({ accountId, role: 'owner' }, (tx) => subscribeInTx(tx, accountId, contactId, sequenceId), getWorkerPrisma()),
  unsubscribe: (accountId: string, contactId: string, sequenceId: string) =>
    withTenant({ accountId, role: 'owner' }, (tx) => unsubscribeInTx(tx, accountId, contactId, sequenceId), getWorkerPrisma()),
  isSubscribed: (accountId: string, contactId: string, sequenceId: string) =>
    withTenant({ accountId, role: 'owner' }, (tx) => contactInSequence(tx, accountId, contactId, sequenceId), getWorkerPrisma()),
};
