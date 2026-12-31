// Writes one accepted proposal of the AI to the CRM (v3.4-e): one field of the record the contact is linked to.
//
// Nothing is taken from the job but the proposal's id: the field, the value and the record come from our own rows. Everything is checked
// again here: the switches, the connection, the workspace, the link, the admin's list and, for "apply without asking", the phone proof of
// v3.4-d. A check that somebody can put right sends the proposal back to waiting with nothing sent. The field is read fresh; when it is no
// longer the value the member saw, nothing is written.
// The write runs through dispatchOnce under the proposal's id, so it is never repeated by itself: an unclear answer stays 'unknown' until an
// admin settles it under Needs review.
// Logs hold the provider, the connection id and a code; never a value or a field's content.
import { aiCrmWriteEnabled } from '@/lib/ai/crm-reply-flags';
import { suspensionReason } from '@/lib/billing/suspension';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { currentAiField, fitValue, restorableValue, sameCrmValue, type CrmAiFieldType } from './ai-write-fields';
import { crmWorkerTx, withCrmSession } from './connection';
import { closeCrmLog, writeCrmLog, type LogRef } from './log';
import { ownNumberChat, provingDigits, type ProposalCode, type ProposalStatus } from './proposal-store';
import { isCrmProvider, type CrmConnectionStatus } from './providers';
import { crmLogCode } from './push-contact';
import { JUST_SYNCED_MS } from './record-panel';
import { foundByPhone } from './record-refresh';
import { crmAdapter, crmAvailable } from './registry';
import { queueCrmSyncTx, type JobTurn } from './sync-queue';
import { CrmError, definitelyNotSent } from './types';

/** dispatchOnce puts the workspace id in front; the CRM log and Needs review read the connection, the proposal and the kind from it. */
export const proposalIntent = (connectionId: string, proposalId: string) => `crm:${connectionId}:${proposalId}:ai_update`;

interface Row {
  contact_id: string; message_gone: boolean; external_id: string; field: string; field_type: CrmAiFieldType; new_value: string; old_value: string | null; status: ProposalStatus;
  auto: boolean; provider: string; connection: CrmConnectionStatus; ai_write_fields: unknown; field_map: unknown; chat_link_field: string | null;
  link_id: string | null; external_object: string | null; linked_id: string | null; digits: string | null; own_number: boolean;
}

export async function pushProposal(input: { accountId: string; connectionId: string; proposalId: string; turn: JobTurn }): Promise<void> {
  const { accountId, connectionId, proposalId, turn } = input;
  const key = proposalIntent(connectionId, proposalId);
  const found = await crmWorkerTx(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`
      SELECT a.contact_id::text AS contact_id, a.message_id IS NULL AND a.undo_of IS NULL AS message_gone, a.external_id, a.field, a.field_type, a.new_value, a.old_value,
        -- Somebody accepted it again after its job was lost: a person decided.
        a.status, a.auto AND a.decided_by IS NULL AS auto,
        c.provider, c.status AS connection, c.ai_write_fields, c.field_map, c.chat_link_field,
        l.id::text AS link_id, l.external_object, l.external_id AS linked_id, ${provingDigits} AS digits, ${ownNumberChat} AS own_number
      FROM ai_crm_proposals a
        JOIN crm_connections c ON c.account_id=a.account_id AND c.id=a.connection_id
        JOIN contacts p ON p.account_id=a.account_id AND p.id=a.contact_id
        JOIN conversations v ON v.account_id=a.account_id AND v.id=a.conversation_id AND v.contact_id=a.contact_id
        LEFT JOIN crm_record_links l ON l.account_id=a.account_id AND l.connection_id=a.connection_id AND l.contact_id=a.contact_id
      WHERE a.account_id=${accountId}::uuid AND a.connection_id=${connectionId}::uuid AND a.id=${proposalId}::uuid`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`;
    return row && { row, intent, paused: await suspensionReason(tx, accountId) };
  });
  // Deleted meanwhile, or decided another way.
  if (!found || !isCrmProvider(found.row.provider) || (found.row.status !== 'queued' && found.row.status !== 'unknown')) return;
  const { row, intent } = found, { provider } = found.row;
  const ref: LogRef = { accountId, connectionId, kind: 'ai_update', dedupeKey: `ai_update:${proposalId}`, subjectId: proposalId, contactId: row.contact_id };

  /** Ends or parks the proposal. Values of a message the customer deleted meanwhile are kept only for what was written or may have been. */
  const end = async (status: ProposalStatus, code: ProposalCode | null = null, oldValue?: string | null) => {
    await crmWorkerTx(accountId, async (tx) => {
      const waiting = status === 'waiting', final = waiting || status === 'failed' || status === 'changed_meanwhile';
      // An undo never had a message; it is told apart by undo_of.
      await tx.$executeRaw`UPDATE ai_crm_proposals SET
          status=CASE WHEN ${waiting}::boolean AND message_id IS NULL AND undo_of IS NULL THEN 'dismissed' ELSE ${status}::text END, code=${code}::text, updated_at=now(),
          new_value=CASE WHEN ${final}::boolean AND message_id IS NULL AND undo_of IS NULL THEN NULL ELSE new_value END,
          old_value=CASE WHEN ${final}::boolean AND message_id IS NULL AND undo_of IS NULL THEN NULL WHEN ${oldValue !== undefined}::boolean THEN ${oldValue ?? null}::text ELSE old_value END,
          auto=auto AND NOT ${waiting}::boolean,
          decided_by=CASE WHEN ${waiting}::boolean THEN NULL ELSE decided_by END, decided_at=CASE WHEN ${waiting}::boolean THEN NULL ELSE decided_at END,
          applied_at=CASE WHEN ${status}::text='applied' THEN now() END
        WHERE account_id=${accountId}::uuid AND id=${proposalId}::uuid AND status IN ('queued','unknown')`;
    });
  };
  /** Nothing was sent. A log row exists only after an earlier try. */
  const stop = async (status: 'waiting' | 'failed' | 'changed_meanwhile', code: ProposalCode | null) => {
    await end(status, code);
    await closeCrmLog(ref, code === 'workspace_paused' || code === 'reconnect_needed' || code === 'turned_off' ? code : 'nothing_new');
  };
  const applied = async (oldValue?: string | null) => {
    await end('applied', null, oldValue);
    await crmWorkerTx(accountId, async (tx) => {
      await tx.$executeRaw`UPDATE crm_connections SET last_synced_at=now() WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
      // The copy beside the chat. Not at once: a copy read a moment ago would count as fresh.
      if (row.link_id) await queueCrmSyncTx(tx, { accountId, connectionId, kind: 'record_refresh', subjectId: row.link_id, maxAttempts: 3,
        dedupeKey: `crm:${connectionId}:record_refresh:${row.link_id}:p${proposalId}`, runAt: new Date(Date.now() + JUST_SYNCED_MS) });
    });
    await writeCrmLog(ref, 'done', 'updated', row.external_id);
  };
  const unclear = async () => {
    await end('unknown', 'outcome_unknown');
    await writeCrmLog(ref, 'unknown', 'outcome_unknown');
  };

  // An earlier try arrived and stopped before it was remembered, or an admin said the unclear one did. Also while the switch is off.
  if (intent?.status === 'accepted') return applied();
  if (intent && (intent.status === 'unknown' || intent.status === 'dispatching')) {
    await unclear();
    throw new UncertainDispatchError();
  }
  if (!aiCrmWriteEnabled() || !crmAvailable(provider)) return stop('waiting', 'turned_off');
  if (row.connection !== 'active') return stop('waiting', 'reconnect_needed');
  if (found.paused) return stop('waiting', 'workspace_paused');
  // Nobody accepted it, and the customer deleted or edited the message meanwhile: dismissed.
  if (row.auto && row.message_gone) return stop('waiting', null);
  // Unlinked, or linked to another record (two contacts merged): the value the member saw is not this record's.
  if (!row.link_id || !row.external_object || row.linked_id !== row.external_id) return stop('failed', 'not_linked');
  const field = currentAiField(provider, crmAdapter(provider).coreFields, row.field, row);
  // A choice only while it is still one of the CRM's options, also for an undo.
  if (!field || field.type !== row.field_type || fitValue(field, row.new_value) !== row.new_value) return stop('failed', 'not_listed');
  if (row.auto && (!field.auto || !row.own_number)) return stop('waiting', 'not_proven');

  const object = row.external_object;
  try {
    const fresh = await withCrmSession(accountId, connectionId, async (adapter, session) => ({
      values: await adapter.getRecord(session, object, row.external_id, [row.field]),
      proven: !row.auto || await foundByPhone(adapter, session, object, row.external_id, row.digits ?? '') !== null,
    }));
    if (!fresh.values) return await stop('failed', 'record_missing');
    if (!fresh.proven) return await stop('waiting', 'not_proven');
    const now = restorableValue(row.field_type, fresh.values[row.field]);
    // Somebody wrote the same value there, or an unclear try did arrive (its send record is gone after "send again"). In the first case there
    // is nothing of ours to put back.
    if (now !== undefined && sameCrmValue(row.field_type, now, row.new_value)) return await applied(intent || row.status === 'unknown' ? undefined : row.new_value);
    if (now === undefined || !sameCrmValue(row.field_type, now, row.old_value)) return await stop('changed_meanwhile', null);

    await writeCrmLog(ref, 'working');
    const refused: { error?: CrmError } = {};
    try {
      await dispatchOnce(accountId, key, async () => {
        // The contact may have been erased while the CRM answered. Also restarts the hour after which a queued one counts as lost.
        const kept = await crmWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE ai_crm_proposals SET updated_at=now(), old_value=${now}
          WHERE account_id=${accountId}::uuid AND id=${proposalId}::uuid AND status IN ('queued','unknown')`);
        if (!kept) throw new NotDispatchedError('gone');
        try {
          await withCrmSession(accountId, connectionId, (adapter, session) => adapter.updateRecord(session, object, row.external_id, { [row.field]: row.new_value }));
          return { sent: true };
        } catch (error) {
          if (!(error instanceof CrmError) || !definitelyNotSent(error)) throw error;
          refused.error = error;
          throw new NotDispatchedError(error.code);
        }
      }, { retryRejected: true });
    } catch (error) {
      if (error instanceof NotDispatchedError && !refused.error) return await closeCrmLog(ref, 'contact_gone');
      throw error instanceof NotDispatchedError ? refused.error : error;
    }
    await applied();
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.warn('[crm] outcome unknown', { provider, kind: 'ai_update', connectionId });
      await unclear();
      throw error;
    }
    if (!(error instanceof CrmError)) throw error;
    const code = crmLogCode(error);
    console.warn('[crm] not sent', { provider, kind: 'ai_update', connectionId, code });
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && turn.attempts < turn.maxAttempts) throw error;
    // A sign-in or a CRM that does not answer can be put right; a refused value cannot.
    const later = error.kind === 'auth' || error.kind === 'rate_limited' || error.kind === 'unavailable';
    await end(later ? 'waiting' : 'failed', code);
    await writeCrmLog(ref, 'failed', code);
  }
}
