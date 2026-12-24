// The "Bodhinox chat" link field (v2.1-k): once a contact is newly linked, the CRM record gets a link that opens the person's chat here.
//
// An admin turns it on by choosing a text field (crm_connections.chat_link_field; NULL = off). push-contact queues one crm.sync 'chat_link'
// job when it inserts a record link. The write runs through dispatchOnce, so it is never repeated by itself: a definite refusal leaves the
// intent 'failed' (the job may try again), an unclear answer leaves it 'unknown' for an admin in Needs review.
// Logs hold the provider, the connection id and a code; never the link, the number or a token.
import { suspensionReason } from '@/lib/billing/suspension';
import { openByPhoneUrl, openPhoneDigits } from '@/lib/inbox/open-by-phone';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { crmWorkerTx, withCrmSession } from './connection';
import { closeCrmLog, writeCrmLog, type LogRef } from './log';
import type { CrmConnectionStatus, CrmProvider } from './providers';
import { crmLogCode } from './push-contact';
import type { JobTurn } from './sync-queue';
import { CrmError, definitelyNotSent } from './types';

/** dispatchOnce puts the workspace id in front; Needs review reads the connection, contact and kind from it. */
export const chatLinkIntent = (connectionId: string, contactId: string) => `crm:${connectionId}:${contactId}:chat_link`;

export async function writeChatLink(input: {
  accountId: string; connectionId: string; contactId: string; provider: CrmProvider; status: CrmConnectionStatus; turn: JobTurn;
}): Promise<void> {
  const { accountId, connectionId, contactId } = input;
  const ref: LogRef = { accountId, connectionId, kind: 'chat_link', dedupeKey: `chat_link:${contactId}`, subjectId: contactId, contactId };
  const key = chatLinkIntent(connectionId, contactId);

  const found = await crmWorkerTx(accountId, async (tx) => {
    const [connection] = await tx.$queryRaw<{ chat_link_field: string | null }[]>`SELECT chat_link_field FROM crm_connections
      WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
    const [link] = await tx.$queryRaw<{ external_object: string; external_id: string }[]>`SELECT external_object, external_id FROM crm_record_links
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND contact_id=${contactId}::uuid`;
    const [contact] = await tx.$queryRaw<{ digits: string | null }[]>`SELECT phone_normalized AS digits FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`;
    return { field: connection?.chat_link_field ?? null, link, contact, intent, paused: await suspensionReason(tx, accountId) };
  });
  if (!found.link || !found.contact) return closeCrmLog(ref, 'contact_gone');
  if (input.status !== 'active') return writeCrmLog(ref, 'failed', 'reconnect_needed');
  if (found.paused) return writeCrmLog(ref, 'skipped', 'workspace_paused');
  if (!found.field) return writeCrmLog(ref, 'skipped', 'turned_off');
  // The same check /inbox/open makes: a number it could never open (a local or short number) gets no link at all.
  const digits = openPhoneDigits(found.contact.digits);
  if (!digits) return writeCrmLog(ref, 'skipped', 'no_phone');
  const { intent, link, field } = found;
  if (intent && (intent.status === 'unknown' || intent.status === 'dispatching')) {
    await writeCrmLog(ref, 'unknown', 'outcome_unknown');
    throw new UncertainDispatchError();
  }
  if (intent?.status === 'accepted') return writeCrmLog(ref, 'done', 'link_written', link.external_id);
  await writeCrmLog(ref, 'working');

  const url = openByPhoneUrl(digits);
  try {
    const refused: { error?: CrmError } = {};
    try {
      await dispatchOnce(accountId, key, async () => {
        try {
          await withCrmSession(accountId, connectionId, (adapter, session) =>
            adapter.updateRecord(session, link.external_object, link.external_id, { [field]: url }));
          return {};
        } catch (error) {
          if (!(error instanceof CrmError) || !definitelyNotSent(error)) throw error;
          refused.error = error;
          throw new NotDispatchedError(error.code);
        }
      }, { retryRejected: true });
    } catch (error) {
      throw error instanceof NotDispatchedError && refused.error ? refused.error : error;
    }
    await writeCrmLog(ref, 'done', 'link_written', link.external_id);
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.warn('[crm] outcome unknown', { provider: input.provider, kind: 'chat_link', connectionId });
      await writeCrmLog(ref, 'unknown', 'outcome_unknown');
      throw error;
    }
    if (!(error instanceof CrmError)) throw error;
    const code = crmLogCode(error);
    console.warn('[crm] not sent', { provider: input.provider, kind: 'chat_link', connectionId, code });
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && input.turn.attempts < input.turn.maxAttempts) throw error;
    await writeCrmLog(ref, 'failed', code);
  }
}
