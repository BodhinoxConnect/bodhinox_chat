// v2.3-b: who may get an SMS. One rule, written once in SQL: sendSms reads it in the transaction just before each send, and an audience
// count uses the same text, so the two cannot differ.
//   promotional               an SMS opt-in on record, no SMS opt-out, no workspace-wide opt-out (opted_out_at), not blocked
//   service, transactional    not blocked
// An SMS opt-out is changed only here (and by import and merge, which only ever keep or add one). A member can opt a person in again only
// SMS_OPT_OUT_LOCK_DAYS after the opt-out (TRAI amendment of February 2025). contact_consent_events is written by the trigger.
import { Prisma } from '@prisma/client';
import { setConsentSource, withConsentSource } from '@/lib/contacts/consent-events';
import { recordContactActivity } from '@/lib/contacts/profile';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { SMS_OPT_OUT_LOCK_DAYS } from './config';
import type { SmsCategory, SmsRefusal } from './types';

/** SQL: why the contact `c` (the alias of contacts) may not get an SMS of this category (a value or a column), or NULL. A category nobody knows counts as promotional. */
export const smsRefusalSql = (category: Prisma.Sql): Prisma.Sql => Prisma.sql`CASE
  WHEN c.blocked_at IS NOT NULL THEN 'contact_blocked'
  WHEN ${category} IN ('service_implicit', 'transactional') THEN NULL
  WHEN c.sms_opted_out_at IS NOT NULL OR c.opted_out_at IS NOT NULL THEN 'opted_out'
  WHEN c.sms_opted_in_at IS NULL THEN 'no_consent' END`;

/** The rule for one person, or null when the SMS may go. A contact that is not in this workspace is 'no_consent'. */
export async function smsRefusal(tx: TenantTransaction, accountId: string, contactId: string, category: SmsCategory): Promise<SmsRefusal | null> {
  const [row] = await tx.$queryRaw<{ refusal: SmsRefusal | null }[]>`SELECT ${smsRefusalSql(Prisma.sql`${category}::text`)} AS refusal
    FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid`;
  return row ? row.refusal : 'no_consent';
}

/**
 * Records an opt-out: 'form' for the person's own link, 'system' for the provider's answer. Keeps the first time; true when it changed.
 * `find` reads whose opt-out it is, in this transaction. A merge can take that contact away in between, so it is asked once more; null
 * means that the contact is gone. Throws when the opt-out could not be saved, so nobody is told it was.
 */
export async function recordSmsOptOut(tx: TenantTransaction, accountId: string, find: () => Promise<string | null>, source: 'form' | 'system'): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const contactId = await find();
    if (!contactId) return false;
    if (await withConsentSource(tx, source, () => tx.$executeRaw`UPDATE contacts SET sms_opted_out_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND sms_opted_out_at IS NULL`)) return true;
    const already = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    if (already.length) return false;
  }
  throw new Error('SMS opt-out not saved');
}

export type SmsConsentFields = { sms_opted_in_at: string | null; sms_opted_out_at: string | null };

/**
 * A member records a contact's SMS consent by hand (agent and up, checked by the route and by row-level security), with an audit row and a
 * timeline row of ids and the new state. 'locked': the person opted out less than SMS_OPT_OUT_LOCK_DAYS ago. There is no way to only clear
 * an opt-out: that would open a way around the wait.
 */
export async function setSmsConsentByMember(tenant: TenantContext & { userId: string }, contactId: string, state: 'opted_in' | 'opted_out'):
  Promise<'not_found' | 'locked' | { changed: boolean; contact: SmsConsentFields }> {
  const { accountId, userId } = tenant;
  return withTenant(tenant, async (tx) => {
    const [now] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT COALESCE(sms_opted_out_at > now() - make_interval(days => ${SMS_OPT_OUT_LOCK_DAYS}::int), false) AS locked
      FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`;
    if (!now) return 'not_found';
    if (state === 'opted_in' && now.locked) return 'locked';
    await setConsentSource(tx, 'agent');
    const changed = state === 'opted_out'
      ? await tx.$executeRaw`UPDATE contacts SET sms_opted_out_at=now(), updated_at=now()
          WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND sms_opted_out_at IS NULL`
      : await tx.$executeRaw`UPDATE contacts SET sms_opted_out_at=NULL, sms_opted_in_at=now(), updated_at=now()
          WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND (sms_opted_out_at IS NOT NULL OR sms_opted_in_at IS NULL)`;
    if (changed) {
      await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
        VALUES(${accountId}::uuid, ${userId}::uuid, 'contact.consent_changed', ${contactId}, ${JSON.stringify({ channel: 'sms', state })}::jsonb)`;
      await recordContactActivity(tx, tenant, contactId, 'consent_changed', { channel: 'sms', state });
    }
    const [row] = await tx.$queryRaw<{ sms_opted_in_at: Date | null; sms_opted_out_at: Date | null }[]>`
      SELECT sms_opted_in_at, sms_opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    return { changed: changed > 0, contact: { sms_opted_in_at: row.sms_opted_in_at?.toISOString() ?? null, sms_opted_out_at: row.sms_opted_out_at?.toISOString() ?? null } };
  });
}
