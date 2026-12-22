// ie-g: pulling enquiries from IndiaMART and storing them.
//
// One job per workspace asks for the time since the last good pull (with 5 minutes of overlap), stores each enquiry once, matches or creates
// the buyer's contact and tags it "IndiaMART". The row of the connection is the clock: a pull claims the next 10 minutes under a row lock
// before it calls, so two workers or a repeated job never ask twice; a refusal moves the clock further and leaves pulled_until alone, so
// the next good pull covers the gap. The call runs outside any transaction. Nothing is logged about a lead, a key or an answer.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { matchLeadContactTx } from '@/lib/meta-ads/leads';
import { exitSequencesFor } from '@/lib/sequences/subscriptions';
import { decrypt } from '@/lib/whatsapp/encryption';
import { fetchIndiamartLeads, nextPullDelayMs, type IndiamartFailure, type IndiamartLead } from './api';
import {
  FIRST_LOOKBACK_MS, indiamartEnabled, MAX_LOOKBACK_MS, MAX_WINDOW_MS, MIN_CALL_GAP_MS, MIN_WINDOW_MS, OVERLAP_MS, PULL_INTERVAL_MS, type IndiamartPullErrorCode,
} from './config';
import { queueIndiamartFollowupTx } from './followup-queue';

export const INDIAMART_TAG = 'IndiaMART';

const inTenant = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** Puts the "IndiaMART" tag on the contact: the source marker (contacts have no source column). A missing tag is created. */
async function ensureIndiamartTagTx(tx: TenantTransaction, accountId: string, contactId: string): Promise<void> {
  const find = async () => (await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM tags WHERE account_id=${accountId}::uuid AND lower(btrim(name))=lower(${INDIAMART_TAG}) AND archived_at IS NULL
    ORDER BY created_at, id LIMIT 1`)[0]?.id;
  // Audit user: the default number's owner, else the account owner (as matchLeadContactTx).
  const tagId = await find() ?? (await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO tags(account_id,user_id,name)
    SELECT a.id, COALESCE((SELECT user_id FROM whatsapp_config WHERE account_id=a.id AND is_default LIMIT 1), a.owner_user_id), ${INDIAMART_TAG}
    FROM accounts a WHERE a.id=${accountId}::uuid RETURNING id::text AS id`)[0].id;
  const added = await tx.$executeRaw`INSERT INTO contact_tags(account_id,contact_id,tag_id)
    VALUES(${accountId}::uuid,${contactId}::uuid,${tagId}::uuid) ON CONFLICT (contact_id, tag_id) DO NOTHING`;
  // Sequences set to "Exit when tagged" stop, as for an imported tag.
  if (added) await exitSequencesFor(tx, { accountId, contactId, reason: 'tagged', tagId });
}

/**
 * Stores one enquiry and its contact; true when it was new. One already stored, or erased (a tombstone), is left alone before any contact
 * is matched or created, so the overlap of two pulls never brings back a deleted contact. A contact is never opted in to anything.
 */
export async function storeIndiamartLeadTx(tx: TenantTransaction, accountId: string, connectionId: string, lead: IndiamartLead): Promise<boolean> {
  const known = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM indiamart_leads WHERE account_id=${accountId}::uuid AND unique_query_id=${lead.uniqueQueryId}`;
  if (known.length) return false;
  const contactId = await matchLeadContactTx(tx, accountId, { phone: lead.phone, name: lead.name, email: lead.email });
  if (contactId) {
    if (lead.company || lead.city) {
      await tx.$executeRaw`UPDATE contacts SET company=COALESCE(NULLIF(company,''),${lead.company}), city=COALESCE(NULLIF(city,''),${lead.city})
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid
          AND ((COALESCE(company,'')='' AND ${lead.company}::text IS NOT NULL) OR (COALESCE(city,'')='' AND ${lead.city}::text IS NOT NULL))`;
    }
    await ensureIndiamartTagTx(tx, accountId, contactId);
  }
  const [stored] = await tx.$queryRaw<{ id: string; query_time: Date | null; query_type: string | null; contact_id: string | null }[]>`
    INSERT INTO indiamart_leads(account_id,connection_id,unique_query_id,query_type,query_time,sender_name,sender_phone,sender_email,
      sender_company,sender_city,sender_state,country_iso,subject,product_name,message,contact_id)
    VALUES(${accountId}::uuid,${connectionId}::uuid,${lead.uniqueQueryId},${lead.queryType},${lead.queryTime},${lead.name},${lead.phone},
      ${lead.email},${lead.company},${lead.city},${lead.state},${lead.countryIso},${lead.subject},${lead.product},${lead.message},${contactId}::uuid)
    ON CONFLICT (account_id, unique_query_id) DO NOTHING
    RETURNING id::text AS id, query_time, query_type, contact_id::text AS contact_id`;
  if (!stored) return false;
  await queueIndiamartFollowupTx(tx, accountId, stored);
  return true;
}

interface Claim { id: string; credentials_enc: string; pulled_until: Date | null; failure_count: number; last_error_code: string | null }

/** Claims the next 10 minutes of this workspace's key, or null when no pull is due. */
const claimTx = async (tx: TenantTransaction, accountId: string): Promise<Claim | null> => {
  const [row] = await tx.$queryRaw<(Claim & { status: string; due: boolean })[]>`
    SELECT id::text AS id, credentials_enc, pulled_until, failure_count, last_error_code, status, next_pull_at <= now() AS due
    FROM indiamart_connections WHERE account_id=${accountId}::uuid FOR UPDATE`;
  if (!row || row.status !== 'active' || !row.due) return null;
  await tx.$executeRaw`UPDATE indiamart_connections
    SET next_pull_at=now() + ${PULL_INTERVAL_MS}::float8 * interval '1 millisecond', last_pull_at=now()
    WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
  return row;
};

const ERROR_CODE: Record<IndiamartFailure, IndiamartPullErrorCode> = {
  key_invalid: 'key_invalid', throttled: 'rate_limited', blocked: 'rate_limited', retry: 'unreachable', bad_request: 'unexpected_answer',
  too_large: 'too_many_at_once',
};
/** This many enquiries refused in a row is the database being away, not a bad row. */
const MAX_STORE_FAILURES = 10;

/** Handler for indiamart.pull. A refusal is recorded on the connection and the job ends normally: the back-off is not a job retry. */
export async function handleIndiamartPullJob(accountId: string): Promise<void> {
  if (!indiamartEnabled()) return;
  const claim = await inTenant(accountId, (tx) => claimTx(tx, accountId));
  if (!claim) return;
  // The key may be replaced, or the workspace disconnected, while the call runs: only the connection as claimed is written to.
  const mark = (code: IndiamartPullErrorCode) => inTenant(accountId, (tx) => tx.$executeRaw`
    UPDATE indiamart_connections SET status='key_invalid', last_error_code=${code}
    WHERE account_id=${accountId}::uuid AND id=${claim.id}::uuid AND credentials_enc=${claim.credentials_enc}`);
  let key: string;
  try {
    key = decrypt(claim.credentials_enc);
  } catch {
    await mark('key_unreadable');
    return;
  }

  const now = Date.now();
  const from = Math.min(claim.pulled_until?.getTime() ?? now - FIRST_LOOKBACK_MS, now) - OVERLAP_MS;
  const start = Math.max(from, now - MAX_LOOKBACK_MS);
  // A long gap is caught up a day (and the overlap) at a time, so an answer stays small; after one that was still
  // too large, for half the time (then a quarter, and so on).
  const window = claim.last_error_code === ERROR_CODE.too_large ? Math.max(MAX_WINDOW_MS / 2 ** claim.failure_count, MIN_WINDOW_MS) : MAX_WINDOW_MS;
  const end = Math.min(now, start + window + OVERLAP_MS);
  const answer = await fetchIndiamartLeads(key, new Date(start), new Date(end));

  if (answer.kind === 'key_invalid') {
    await mark('key_invalid');
    return;
  }
  if (answer.kind !== 'leads' && answer.kind !== 'empty') {
    const delay = nextPullDelayMs(answer.kind, claim.failure_count);
    await inTenant(accountId, (tx) => tx.$executeRaw`
      UPDATE indiamart_connections SET next_pull_at=now() + ${delay}::float8 * interval '1 millisecond',
        failure_count=LEAST(failure_count + 1, 1000), last_error_code=${ERROR_CODE[answer.kind as IndiamartFailure]}
      WHERE account_id=${accountId}::uuid AND id=${claim.id}::uuid AND credentials_enc=${claim.credentials_enc}`);
    return;
  }

  let added = 0, failed = 0, inARow = 0;
  let failure: unknown;
  for (const lead of answer.kind === 'leads' ? answer.leads : []) {
    let stored: boolean | null;
    try {
      stored = await inTenant(accountId, async (tx) => {
        const live = await tx.$queryRaw<unknown[]>`SELECT 1 FROM indiamart_connections WHERE account_id=${accountId}::uuid AND id=${claim.id}::uuid`;
        return live.length ? storeIndiamartLeadTx(tx, accountId, claim.id, lead) : null;
      });
      inARow = 0;
    } catch (error) {
      // One enquiry the database refuses does not hold up the others.
      failure = error;
      failed += 1;
      inARow += 1;
      if (inARow >= MAX_STORE_FAILURES) break;
      continue;
    }
    if (stored === null) return; // disconnected meanwhile
    if (stored) added += 1;
  }
  if (failed) {
    // pulled_until stays, so the next pull reads the same time again; the card says so, and the job fails with the database's error.
    await inTenant(accountId, (tx) => tx.$executeRaw`
      UPDATE indiamart_connections SET failure_count=LEAST(failure_count + 1, 1000), last_error_code='not_stored',
        last_lead_at=CASE WHEN ${added > 0} THEN now() ELSE last_lead_at END
      WHERE account_id=${accountId}::uuid AND id=${claim.id}::uuid AND credentials_enc=${claim.credentials_enc}`).catch(() => undefined);
    throw failure;
  }
  const behind = end < now;
  await inTenant(accountId, (tx) => tx.$executeRaw`
    UPDATE indiamart_connections SET pulled_until=${new Date(end)}, failure_count=0, last_error_code=NULL,
      last_lead_at=CASE WHEN ${added > 0} THEN now() ELSE last_lead_at END,
      next_pull_at=CASE WHEN ${behind} THEN now() + ${MIN_CALL_GAP_MS}::float8 * interval '1 millisecond' ELSE next_pull_at END
    WHERE account_id=${accountId}::uuid AND id=${claim.id}::uuid AND credentials_enc=${claim.credentials_enc}`);
}
