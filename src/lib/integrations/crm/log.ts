// crm_sync_log: what was sent to a CRM and how it ended (v2.1-d). Ids and codes only.
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { NeedsReviewError, resolveNeedsReview } from '@/lib/needs-review/review';
import { voiceAgentEnabled } from '@/lib/voice/flag';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { crmBackfillEnabled, crmChatLogEnabled } from './config';
import { crmConnectionRow, CrmRequestError, crmWorkerTx, type CrmActor } from './connection';
import type { CrmLogCode, CrmLogPage, CrmLogStatus, CrmProvider, CrmSyncKind } from './providers';
import { crmAdapter, crmAvailable } from './registry';
import { queueCrmSyncTx } from './sync-queue';

export const CRM_LOG_PAGE_SIZE = 25;
/** A row 'working' this long has lost its job. */
const STUCK_HOURS = 1;

export interface LogRef { accountId: string; connectionId: string; kind: CrmSyncKind; dedupeKey: string; subjectId: string; contactId: string | null }

/**
 * Writes the row's current state; one row per connection and dedupe key, however often the job runs. Does nothing when the connection is
 * gone. Without a contact (deleted meanwhile) only a row that exists is updated.
 */
export async function writeCrmLog(ref: LogRef, status: CrmLogStatus, code: CrmLogCode | null = null, externalId: string | null = null): Promise<void> {
  await crmWorkerTx(ref.accountId, async (tx) => {
    const settled = status !== 'working';
    await tx.$executeRaw`
      INSERT INTO crm_sync_log(account_id, connection_id, kind, dedupe_key, subject_id, contact_id, status, code, external_id, settled_at)
      SELECT c.account_id, c.id, ${ref.kind}, ${ref.dedupeKey}, ${ref.subjectId}::uuid, p.id, ${status}, ${code}, ${externalId},
        CASE WHEN ${settled} THEN now() END
      FROM crm_connections c JOIN contacts p ON p.account_id=c.account_id AND p.id=${ref.contactId}::uuid
      WHERE c.account_id=${ref.accountId}::uuid AND c.id=${ref.connectionId}::uuid
      ON CONFLICT (connection_id, dedupe_key) DO UPDATE SET status=EXCLUDED.status, code=EXCLUDED.code,
        external_id=COALESCE(EXCLUDED.external_id, crm_sync_log.external_id), settled_at=EXCLUDED.settled_at`;
  });
}

/** The contact was deleted or merged before it was sent: close a row an earlier attempt left open. */
export async function closeCrmLog(ref: LogRef, code: CrmLogCode): Promise<void> {
  await crmWorkerTx(ref.accountId, (tx) => tx.$executeRaw`UPDATE crm_sync_log SET status='skipped', code=${code}, settled_at=now()
    WHERE account_id=${ref.accountId}::uuid AND connection_id=${ref.connectionId}::uuid AND dedupe_key=${ref.dedupeKey} AND status<>'done'`);
}

const tenantOf = (actor: CrmActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });
type Row = {
  id: string; kind: CrmSyncKind; status: CrmLogStatus; code: string | null; external_id: string | null; contact_id: string | null; contact_name: string | null;
  external_object: string | null; created_at: Date; updated_at: Date; stuck: boolean; total: number;
};

/**
 * Skipped while the workspace was paused, or over a possible match, counts too: nothing else would ever send that contact. So does a chat
 * whose contact was not linked (v2.1-i): it can be sent once the contact is. The job checks every condition again.
 */
export const canRetry = (row: { status: CrmLogStatus; code: string | null; stuck: boolean }) => row.status === 'failed' || row.status === 'unknown'
  || (row.status === 'working' && row.stuck)
  || (row.status === 'skipped' && (row.code === 'workspace_paused' || row.code === 'possible_match' || row.code === 'not_linked'));

/** One page, newest first. The route has checked the admin role; the table's own policy asks for it too. */
export async function listCrmLog(actor: CrmActor, provider: CrmProvider, page: number): Promise<CrmLogPage> {
  const safePage = Number.isSafeInteger(page) && page > 0 ? Math.min(page, 10_000) : 0;
  // The API address (a region for LeadSquared) builds record links. The app role may not read it, so it comes through the worker; it
  // never reaches the browser.
  const [base] = await crmWorkerTx(actor.accountId, (tx) => tx.$queryRaw<{ api_base: string | null }[]>`
    SELECT api_base FROM crm_connections WHERE account_id=${actor.accountId}::uuid AND provider=${provider}`);
  return withTenant(tenantOf(actor), async (tx) => {
    const connection = await crmConnectionRow(tx, actor.accountId, provider);
    if (!connection) throw new CrmRequestError('not_connected');
    const rows = await tx.$queryRaw<Row[]>`
      SELECT g.id::text AS id, g.kind, g.status, g.code, g.external_id, c.id::text AS contact_id, c.name AS contact_name, l.external_object,
        g.created_at, g.updated_at, g.updated_at < now() - make_interval(hours => ${STUCK_HOURS}::int) AS stuck, count(*) OVER ()::int AS total
      FROM crm_sync_log g
      LEFT JOIN contacts c ON c.account_id=g.account_id AND c.id=g.contact_id
      LEFT JOIN crm_record_links l ON l.account_id=g.account_id AND l.connection_id=g.connection_id AND l.contact_id=g.contact_id AND l.external_id=g.external_id
      WHERE g.account_id=${actor.accountId}::uuid AND g.connection_id=${connection.id}::uuid
      ORDER BY g.created_at DESC, g.id DESC LIMIT ${CRM_LOG_PAGE_SIZE} OFFSET ${safePage * CRM_LOG_PAGE_SIZE}`;
    const adapter = crmAdapter(provider);
    return {
      items: rows.map((row) => ({
        id: row.id, kind: row.kind, status: row.status, code: row.code,
        contact: row.contact_id ? { id: row.contact_id, name: row.contact_name } : null,
        record_url: row.external_id && row.external_object
          ? adapter.recordUrl({ externalAccountId: connection.external_account_id, externalLabel: connection.external_label, apiBase: base?.api_base ?? null },
            row.external_object, row.external_id) : null,
        created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(), can_retry: canRetry(row),
      })),
      total: rows[0]?.total ?? 0, page: safePage, page_size: CRM_LOG_PAGE_SIZE,
    };
  });
}

interface RetryRow { id: string; connection_id: string; kind: CrmSyncKind; dedupe_key: string; subject_id: string; status: CrmLogStatus; code: string | null; stuck: boolean; updated_at: Date; stamp: string; intent_id: string | null }
async function lockRow(tx: TenantTransaction, actor: CrmActor, connectionId: string, id: string): Promise<RetryRow | null> {
  const [row] = await tx.$queryRaw<RetryRow[]>`
    SELECT g.id::text AS id, g.connection_id::text AS connection_id, g.kind, g.dedupe_key, g.subject_id::text AS subject_id, g.status, g.code, g.updated_at, g.updated_at::text AS stamp,
      g.updated_at < now() - make_interval(hours => ${STUCK_HOURS}::int) AS stuck,
      (SELECT i.id::text FROM outbound_intents i WHERE i.account_id=g.account_id
        AND i.idempotency_key = g.account_id::text || ':crm:' || g.connection_id::text || ':' || g.subject_id::text || ':' || g.kind
          -- left-b: every update has a number; an unclear one keeps the link's current number until it is settled.
          || CASE WHEN g.kind = 'contact_update' THEN ':' || (SELECT l.push_seq::text FROM crm_record_links l WHERE l.account_id=g.account_id
            AND l.connection_id=g.connection_id AND l.contact_id=g.subject_id) ELSE '' END) AS intent_id
    FROM crm_sync_log g
    WHERE g.account_id=${actor.accountId}::uuid AND g.connection_id=${connectionId}::uuid AND g.id=${id}::uuid FOR UPDATE OF g`;
  return row ?? null;
}

/** ca2-e: a call's kind is the table that holds it; one that is gone counts as a WhatsApp call. */
async function callKindOn(tx: TenantTransaction, accountId: string, callId: string): Promise<boolean> {
  if (callingEnabled() === voiceAgentEnabled()) return callingEnabled();
  const [row] = await tx.$queryRaw<{ voice: boolean }[]>`SELECT EXISTS (SELECT 1 FROM voice_calls WHERE account_id=${accountId}::uuid AND id=${callId}::uuid) AS voice`;
  return row?.voice ? voiceAgentEnabled() : callingEnabled();
}

/**
 * An admin's "Try again". An unclear outcome goes through the Needs review list's own "send again", which frees the send intent first; the
 * job then looks the person up before it creates anything. Null: no such row here. Throws not_retryable when there is nothing to try.
 */
export async function retryCrmLog(actor: CrmActor, provider: CrmProvider, id: string): Promise<true | null> {
  const { accountId } = actor;
  const row = await withTenant(tenantOf(actor), async (tx) => {
    const connection = await crmConnectionRow(tx, accountId, provider);
    const found = connection ? await lockRow(tx, actor, connection.id, id) : null;
    if (!connection || !found) return null;
    if (!crmAvailable(provider)) throw new CrmRequestError('not_enabled');
    // v2.1-i: with the switch off the job would do nothing and leave the row working.
    if ((found.kind === 'chat_log' || found.kind === 'ai_summary') && !crmChatLogEnabled()) throw new CrmRequestError('not_enabled');
    // v2.1-j: the same for a call while calls of its kind (WhatsApp, or AI phone calls) are off.
    if (found.kind === 'call_log' && !await callKindOn(tx, accountId, found.subject_id)) throw new CrmRequestError('not_enabled');
    // left-b: the same for a later change while its switch is off.
    if (found.kind === 'contact_update' && !crmBackfillEnabled()) throw new CrmRequestError('not_enabled');
    if (connection.status !== 'active') throw new CrmRequestError('reconnect_needed');
    if (!canRetry(found)) throw new CrmRequestError('not_retryable');
    return found;
  });
  if (!row) return null;
  let queued = false;
  if (row.status === 'unknown' && row.intent_id) {
    try {
      queued = (await resolveNeedsReview({ accountId, userId: actor.userId, role: actor.role }, row.intent_id, 'send_again')).requeued;
    } catch (error) {
      if (error instanceof NeedsReviewError) throw new CrmRequestError('not_retryable');
      throw error;
    }
  }
  await withTenant(tenantOf(actor), async (tx) => {
    // The second of two clicks finds the row working again and queues nothing.
    const claimed = await tx.$executeRaw`UPDATE crm_sync_log SET status='working', code=NULL, settled_at=NULL
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status=${row.status} AND updated_at=${row.stamp}::timestamptz`;
    if (!queued) {
      if (!claimed) throw new CrmRequestError('not_retryable');
      // An admin's Try again on a contact send is an explicit request, like Add: it runs even with "Send new contacts" off.
      await queueCrmSyncTx(tx, { accountId, connectionId: row.connection_id, kind: row.kind, subjectId: row.subject_id,
        dedupeKey: `crm-retry:${row.id}:${row.updated_at.getTime()}`, ...(row.kind === 'contact_push' ? { manual: true as const } : {}) });
    }
  });
  return true;
}
