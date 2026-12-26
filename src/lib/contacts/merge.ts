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
  deals: number;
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

interface MergedConsent {
  sms_opted_in_at: Date | null;
  sms_opted_out_at: Date | null;
  privacy_consent_at: Date | null;
  privacy_policy_version: string | null;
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
    // v1.1-i: crm_merge_contacts predates the SMS and privacy consent columns, so they are carried over here in the
    // same transaction, with its rule: an opt-out on either contact wins, a missing value is filled. Of two SMS opt-outs the later one
    // stays: the days without a new opt-in (sms/consent.ts) count from it.
    // Both are locked first, in the order of crm_merge_contacts: an opt-out that is saved until then is read here, a later one finds the kept contact.
    // Its order starts with the Instagram sender locks (same key text), as a first message of that person and a staff link do.
    if (apply) {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('igsid:' || s.ia || ':' || s.external_id)) FROM (
        SELECT DISTINCT lower(instagram_account_id::text) AS ia, external_id FROM contact_channel_identities
        WHERE account_id=${actor.accountId}::uuid AND contact_id IN (${keepId}::uuid, ${mergedId}::uuid) AND instagram_account_id IS NOT NULL ORDER BY 1, 2) s`);
      await tx.$queryRaw(Prisma.sql`SELECT 1 FROM contacts
        WHERE account_id=${actor.accountId}::uuid AND id IN (${keepId}::uuid, ${mergedId}::uuid) ORDER BY id FOR UPDATE`);
    }
    const [carry] = apply ? await tx.$queryRaw<MergedConsent[]>(Prisma.sql`
      SELECT sms_opted_in_at, sms_opted_out_at, privacy_consent_at, privacy_policy_version FROM contacts
      WHERE account_id=${actor.accountId}::uuid AND id=${mergedId}::uuid
        AND num_nonnulls(sms_opted_in_at, sms_opted_out_at, privacy_consent_at) > 0`) : [];
    const [row] = await tx.$queryRaw<{ result: { error?: string; counts?: unknown } }[]>(Prisma.sql`
      SELECT crm_merge_contacts(${keepId}::uuid, ${mergedId}::uuid, ${apply}) AS result`);
    if (carry && !row.result.error)
      await tx.$executeRaw(Prisma.sql`UPDATE contacts SET
          sms_opted_in_at=COALESCE(sms_opted_in_at, ${carry.sms_opted_in_at}::timestamptz),
          sms_opted_out_at=GREATEST(sms_opted_out_at, ${carry.sms_opted_out_at}::timestamptz),
          privacy_policy_version=CASE WHEN privacy_consent_at IS NULL THEN ${carry.privacy_policy_version}::text ELSE privacy_policy_version END,
          privacy_consent_at=COALESCE(privacy_consent_at, ${carry.privacy_consent_at}::timestamptz)
        WHERE account_id=${actor.accountId}::uuid AND id=${keepId}::uuid`);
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
