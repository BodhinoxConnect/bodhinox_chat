// Contact merge (batch 7). An admin or owner picks the contact to keep; the
// other is merged into it in ONE transaction by crm_merge_contacts
// (prisma/migrations/20261207020000_contact_merge): both contacts are locked
// in id order, every row that points at the merged contact moves (unique
// clashes resolved, WhatsApp conversations on the same number folded into
// one), blank fields are filled, the stricter consent wins, the merged
// contact is deleted and one audit row is written. Runs on the app role inside
// the caller's tenant transaction; the function reads the workspace and role
// from the tenant settings, never from an argument.
import { Prisma } from '@prisma/client';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { withTenant } from '@/lib/db/tenant';
import { chatDeletePending, lockChatsForMove } from '@/lib/inbox/chat-delete-guard';
import { repeatsEndedByMerge, tellMaker } from '@/lib/inbox/repeat-stops';

export type MergeErrorCode =
  | 'forbidden' | 'not_found' | 'invalid_request' | 'phone_conflict' | 'identity_conflict' | 'contact_busy';

const STATUS: Record<MergeErrorCode, number> = {
  forbidden: 403, not_found: 404, invalid_request: 400, phone_conflict: 409, identity_conflict: 409, contact_busy: 409,
};

export class MergeError extends Error {
  readonly status: number;
  constructor(readonly code: MergeErrorCode) {
    super(`Contact merge: ${code}`);
    this.name = 'MergeError';
    this.status = STATUS[code];
  }
}

export interface MergeActor {
  accountId: string;
  userId: string;
  role: AccountRole;
}

/** What moves from the merged contact to the kept one (counts only). */
export interface MergeCounts {
  conversations: number;
  messages: number;
  tags: number;
  notes: number;
  orders: number;
  /** The merge route leaves it out for a member without the area Deals. */
  deals?: number;
  appointments: number;
  payments: number;
  formAnswers: number;
  sequences: number;
  customValues: number;
  identities: number;
  lists: number;
  tasks: number;
  /** WhatsApp conversations folded into the kept contact's conversation on the same number. */
  combinedConversations: number;
}

const COUNT_KEYS: (keyof MergeCounts)[] = ['conversations', 'messages', 'tags', 'notes', 'orders', 'deals', 'appointments',
  'payments', 'formAnswers', 'sequences', 'customValues', 'identities', 'lists', 'tasks', 'combinedConversations'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFUSALS = new Set<MergeErrorCode>(['not_found', 'invalid_request', 'phone_conflict', 'identity_conflict', 'contact_busy']);

function counts(raw: unknown): MergeCounts {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(COUNT_KEYS.map((key) => [key, Number(source[key] ?? 0)])) as unknown as MergeCounts;
}

interface Carried {
  source: string | null;
  first_message_text: string | null;
  opted_out_at: Date | null;
  opt_out_source: string | null;
  by_member: boolean;
  messenger_opted_in_at: Date | null;
  messenger_opted_out_at: Date | null;
  sms_opted_in_at: Date | null;
  sms_opted_out_at: Date | null;
  privacy_consent_at: Date | null;
  privacy_policy_version: string | null;
  messages_removed_at: Date | null;
}

async function run(actor: MergeActor, keepId: string, mergedId: string, apply: boolean): Promise<MergeCounts> {
  if (!hasMinRole(actor.role, 'admin')) throw new MergeError('forbidden');
  if (typeof keepId !== 'string' || typeof mergedId !== 'string' || !UUID.test(keepId) || !UUID.test(mergedId))
    throw new MergeError('not_found');
  if (keepId.toLowerCase() === mergedId.toLowerCase()) throw new MergeError('invalid_request');
  // A long conversation moves many messages; give it more than the default 30 s.
  const result = await withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, async (tx) => {
    // v1.2-c: fields and tags moving between the two contacts are housekeeping, not webhook events.
    await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
    // A01 225: a chat waiting to be cleared or deleted is not merged: its job would remove messages that moved into it, or
    // miss the ones that moved away. The locks come first, so a request made while the merge runs is refused instead. Asked
    // before the merge function locks rows the job needs too, and once more after it, for a chat that came meanwhile.
    const chatIds = async () => (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text AS id FROM conversations
      WHERE account_id=${actor.accountId}::uuid AND contact_id IN (${keepId}::uuid, ${mergedId}::uuid)`)).map((row) => row.id);
    const chatsBefore = await chatIds();
    if (apply) await lockChatsForMove(tx, chatsBefore);
    if (await chatDeletePending(tx, actor.accountId, chatsBefore)) throw new MergeError('contact_busy');
    // Website chat (v1.2-w2): a visitor only ever reads the one chat it wrote, so two contacts that
    // each have a visitor or a web chat on the same widget are not merged (preview and apply).
    const [clash] = await tx.$queryRaw<{ clash: boolean }[]>(Prisma.sql`
      SELECT EXISTS(SELECT 1 FROM web_visitors a JOIN web_visitors b
          ON b.account_id=a.account_id AND b.web_widget_id=a.web_widget_id
        WHERE a.account_id=${actor.accountId}::uuid AND a.contact_id=${keepId}::uuid AND b.contact_id=${mergedId}::uuid)
      OR EXISTS(SELECT 1 FROM conversations a JOIN conversations b
          ON b.account_id=a.account_id AND b.web_widget_id=a.web_widget_id AND b.channel='webchat'
        WHERE a.account_id=${actor.accountId}::uuid AND a.channel='webchat'
          AND a.contact_id=${keepId}::uuid AND b.contact_id=${mergedId}::uuid) AS clash`);
    if (clash?.clash) throw new MergeError('identity_conflict');
    // A04 (218): where the merge folds two chats that each have a live repeat into one, the kept chat's goes on and the other ends.
    const endedRepeats = apply ? await repeatsEndedByMerge(tx, actor.accountId, keepId, mergedId) : [];
    // v1.1-i: crm_merge_contacts predates the SMS, privacy and Messenger consent columns, the source (S7b) and the first message (S7c), so they are carried over here in the
    // same transaction, with its rule: an opt-out on either contact wins, a missing value is filled. Of two SMS opt-outs the later one
    // stays: the days without a new opt-in (sms/consent.ts) count from it. Messenger follows the function's rule for Instagram.
    // Both are locked first, in the order of crm_merge_contacts: an opt-out that is saved until then is read here, a later one finds the kept contact.
    // Its order starts with the Instagram sender locks (same key text), as a first message of that person and a staff link do.
    if (apply) {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('igsid:' || s.ia || ':' || s.external_id)) FROM (
        SELECT DISTINCT lower(instagram_account_id::text) AS ia, external_id FROM contact_channel_identities
        WHERE account_id=${actor.accountId}::uuid AND contact_id IN (${keepId}::uuid, ${mergedId}::uuid) AND instagram_account_id IS NOT NULL ORDER BY 1, 2) s`);
      // v2.3-f: then the Messenger sender locks (lockMessengerSender's key text).
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('msgr:' || s.page || ':' || s.external_id)) FROM (
        SELECT DISTINCT lower(messenger_page_id::text) AS page, external_id FROM contact_channel_identities
        WHERE account_id=${actor.accountId}::uuid AND contact_id IN (${keepId}::uuid, ${mergedId}::uuid) AND messenger_page_id IS NOT NULL ORDER BY 1, 2) s`);
      await tx.$queryRaw(Prisma.sql`SELECT 1 FROM contacts
        WHERE account_id=${actor.accountId}::uuid AND id IN (${keepId}::uuid, ${mergedId}::uuid) ORDER BY id FOR UPDATE`);
    }
    // Messenger (v2.3-f): two people who each wrote to the same Facebook Page have two Page-scoped ids, so an answer could reach
    // the wrong one. Asked under the locks above, for a link that came meanwhile; crm_merge_contacts knows only Instagram's rule.
    const [samePage] = await tx.$queryRaw<{ clash: boolean }[]>(Prisma.sql`
      WITH pages AS (
        SELECT contact_id, messenger_page_id FROM contact_channel_identities WHERE account_id=${actor.accountId}::uuid
          AND contact_id IN (${keepId}::uuid, ${mergedId}::uuid) AND messenger_page_id IS NOT NULL
        UNION SELECT contact_id, messenger_page_id FROM conversations WHERE account_id=${actor.accountId}::uuid
          AND contact_id IN (${keepId}::uuid, ${mergedId}::uuid) AND messenger_page_id IS NOT NULL
      ) SELECT EXISTS(SELECT 1 FROM pages GROUP BY messenger_page_id HAVING count(*) > 1) AS clash`);
    if (samePage?.clash) throw new MergeError('identity_conflict');
    // S7a: the function keeps the kept contact's opt-out source. A member's opt-out gives way to the other contact's own STOP,
    // and of two members' opt-outs the earlier time counts, so a STOP written after it is still found (bulk.ts). An opt-in for
    // many contacts may clear the result only when it could have cleared each opt-out before.
    const byMember = (c: Prisma.Sql) => Prisma.sql`COALESCE(${c}.opt_out_source='agent' AND ${c}.opt_out_by_member_at=${c}.opted_out_at, false)`;
    const [carry] = apply ? await tx.$queryRaw<Carried[]>(Prisma.sql`
      SELECT m.source, m.first_message_text, m.opted_out_at, m.opt_out_source, m.messenger_opted_in_at, m.messenger_opted_out_at, m.sms_opted_in_at, m.sms_opted_out_at, m.privacy_consent_at,
        m.privacy_policy_version, m.messages_removed_at, ${byMember(Prisma.raw('m'))} AND (k.opted_out_at IS NULL OR ${byMember(Prisma.raw('k'))}) AS by_member
      FROM contacts m JOIN contacts k ON k.account_id=m.account_id AND k.id=${keepId}::uuid
      WHERE m.account_id=${actor.accountId}::uuid AND m.id=${mergedId}::uuid
        AND num_nonnulls(m.source, m.first_message_text, m.opted_out_at, m.messenger_opted_in_at, m.messenger_opted_out_at, m.sms_opted_in_at, m.sms_opted_out_at, m.privacy_consent_at, m.messages_removed_at) > 0`) : [];
    const [row] = await tx.$queryRaw<{ result: { error?: string; counts?: unknown } }[]>(Prisma.sql`
      SELECT crm_merge_contacts(${keepId}::uuid, ${mergedId}::uuid, ${apply}) AS result`);
    if (!row.result.error && await chatDeletePending(tx, actor.accountId, [...chatsBefore, ...await chatIds()])) throw new MergeError('contact_busy');
    // The customer noted on an unclear send or on a file has no foreign key, so the merge function does not see it.
    if (apply && !row.result.error) {
      await tx.$executeRaw`UPDATE outbound_intents SET contact_id=${keepId}::uuid
        WHERE account_id=${actor.accountId}::uuid AND contact_id=${mergedId}::uuid`;
      await tx.$executeRaw`UPDATE media_objects SET contact_id=${keepId}::uuid
        WHERE account_id=${actor.accountId}::uuid AND contact_id=${mergedId}::uuid`;
    }
    if (carry && !row.result.error)
      await tx.$executeRaw(Prisma.sql`UPDATE contacts SET
          messenger_opted_in_at=COALESCE(messenger_opted_in_at, ${carry.messenger_opted_in_at}::timestamptz),
          messenger_opted_out_at=COALESCE(messenger_opted_out_at, ${carry.messenger_opted_out_at}::timestamptz),
          source=COALESCE(NULLIF(source, ''), ${carry.source}::text),
          first_message_text=COALESCE(first_message_text, ${carry.first_message_text}::text),
          opt_out_source=CASE WHEN opt_out_source='agent' AND ${carry.opted_out_at}::timestamptz IS NOT NULL
            THEN ${carry.opt_out_source}::text ELSE opt_out_source END,
          opt_out_by_member_at=CASE WHEN ${carry.opted_out_at}::timestamptz IS NULL THEN opt_out_by_member_at
            WHEN ${carry.by_member}::boolean THEN LEAST(opted_out_at, ${carry.opted_out_at}::timestamptz) END,
          opted_out_at=CASE WHEN opt_out_source='agent' THEN LEAST(opted_out_at, ${carry.opted_out_at}::timestamptz) ELSE opted_out_at END,
          sms_opted_in_at=COALESCE(sms_opted_in_at, ${carry.sms_opted_in_at}::timestamptz),
          sms_opted_out_at=GREATEST(sms_opted_out_at, ${carry.sms_opted_out_at}::timestamptz),
          messages_removed_at=GREATEST(messages_removed_at, ${carry.messages_removed_at}::timestamptz),
          privacy_policy_version=CASE WHEN privacy_consent_at IS NULL THEN ${carry.privacy_policy_version}::text ELSE privacy_policy_version END,
          privacy_consent_at=COALESCE(privacy_consent_at, ${carry.privacy_consent_at}::timestamptz)
        WHERE account_id=${actor.accountId}::uuid AND id=${keepId}::uuid`);
    if (!row.result.error) for (const ended of endedRepeats) await tellMaker(tx, actor.accountId, ended, 'merged');
    return row.result;
  }, undefined, { timeoutMs: 120_000 });
  if (result.error) {
    const code = result.error as MergeErrorCode;
    throw new MergeError(REFUSALS.has(code) ? code : 'invalid_request');
  }
  return counts(result.counts);
}

/** Checks the merge and counts what would move; changes nothing. */
export function previewMerge(actor: MergeActor, keepId: string, mergedId: string): Promise<MergeCounts> {
  return run(actor, keepId, mergedId, false);
}

/** Merges `mergedId` into `keepId` (admin/owner). Returns what moved. */
export function mergeContacts(actor: MergeActor, keepId: string, mergedId: string): Promise<MergeCounts> {
  return run(actor, keepId, mergedId, true);
}
