// Sends one new contact to the CRM (v2.1-d): look the person up, link when found, create once when not.
//
// The order matters. The send intent is read before any lookup: while an earlier create has an unclear outcome nothing is sent, because the
// record may already be there. A create runs through dispatchOnce, so it can never run twice by itself: every definite refusal leaves the
// intent 'failed' (the job may try again), and a timeout, a 5xx or an unreadable answer leaves it 'unknown' for an admin to decide.
// A person in the CRM whose number has no country code may be somebody else: unless the email finds them, nobody is linked or created and the
// log says so (possible_match).
// Logs hold the provider, the connection id and a code; never a name, number, email, address or token.
import { randomUUID } from 'node:crypto';
import { suspensionReason } from '@/lib/billing/suspension';
import type { TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { crmBackfillEnabled } from './config';
import { crmWorkerTx, withCrmSession } from './connection';
import { buildCrmValues, cleanEmail, hashCrmValues, type CrmContact } from './field-map';
import { closeCrmLog, writeCrmLog, type LogRef } from './log';
import type { CrmConnectionStatus, CrmFieldMapEntry, CrmLogCode, CrmProvider } from './providers';
import { crmAdapter } from './registry';
import { queueCrmSyncTx, type JobTurn } from './sync-queue';
import { CrmError, definitelyNotSent, type CrmRecord } from './types';

/** dispatchOnce puts the workspace id in front. The needs-review list reads the kind, connection and contact from it. */
export const contactPushIntent = (connectionId: string, contactId: string) => `crm:${connectionId}:${contactId}:contact_push`;

const REFUSALS: Record<string, CrmLogCode> = {
  already_exists: 'already_exists', not_allowed: 'not_allowed', rate_limited: 'rate_limited', blocked: 'blocked',
  unreachable: 'unreachable', bad_answer: 'unreachable', token_unavailable: 'unreachable',
  missing_required_field: 'missing_required_field', invalid_value: 'invalid_value', unverified_match: 'unverified_match',
  api_disabled: 'api_disabled', validation_rule: 'validation_rule', field_not_found: 'field_not_found',
};
export function crmLogCode(error: CrmError): CrmLogCode {
  return error.kind === 'auth' ? 'reconnect_needed' : REFUSALS[error.code] ?? 'rejected';
}

export async function pushContact(input: {
  accountId: string; connectionId: string; contactId: string; provider: CrmProvider; status: CrmConnectionStatus; push: boolean; fieldMap: unknown; turn: JobTurn;
}): Promise<void> {
  const { accountId, connectionId, contactId } = input;
  const ref: LogRef = { accountId, connectionId, kind: 'contact_push', dedupeKey: `contact_push:${contactId}`, subjectId: contactId, contactId };
  const map = (Array.isArray(input.fieldMap) ? input.fieldMap : []) as CrmFieldMapEntry[];
  const key = contactPushIntent(connectionId, contactId);
  const customValuesTx = async (tx: TenantTransaction) => map.length ? tx.$queryRaw<{ id: string; value: string | null }[]>`SELECT custom_field_id::text AS id, value
    FROM contact_custom_values WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id = ANY(${map.map((m) => m.custom_field_id)}::uuid[])` : [];

  const found = await crmWorkerTx(accountId, async (tx) => {
    const [contact] = await tx.$queryRaw<(CrmContact & { digits: string })[]>`SELECT name, email, company, city, phone, phone_normalized AS digits
      FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    if (!contact) return null;
    const custom = await customValuesTx(tx);
    const [link] = await tx.$queryRaw<{ external_id: string }[]>`SELECT external_id FROM crm_record_links
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND contact_id=${contactId}::uuid`;
    const [intent] = await tx.$queryRaw<{ status: string; result: { object?: unknown; id?: unknown } | null }[]>`SELECT status, result FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`;
    return { contact, custom, link, intent, paused: await suspensionReason(tx, accountId) };
  });
  if (!found) return closeCrmLog(ref, 'contact_gone');
  if (input.status !== 'active') return writeCrmLog(ref, 'failed', 'reconnect_needed');
  if (found.paused) return writeCrmLog(ref, 'skipped', 'workspace_paused');
  if (!input.push) return writeCrmLog(ref, 'skipped', 'turned_off');
  if (!found.contact.digits) return writeCrmLog(ref, 'skipped', 'no_phone');
  if (found.link) return writeCrmLog(ref, 'done', 'linked', found.link.external_id);
  const { intent } = found;
  if (intent && (intent.status === 'unknown' || intent.status === 'dispatching')) {
    await writeCrmLog(ref, 'unknown', 'outcome_unknown');
    throw new UncertainDispatchError();
  }
  await writeCrmLog(ref, 'working');

  const phone = `+${found.contact.digits}`;
  const contact: CrmContact = { ...found.contact, phone };
  const email = cleanEmail(contact.email);
  const customMap = (rows: { id: string; value: string | null }[]) =>
    new Map(rows.filter((c): c is { id: string; value: string } => c.value !== null).map((c) => [c.id, c.value]));
  const custom = customMap(found.custom);
  /**
   * An edit made while this push was under way queued nothing, because the contact had no link yet. The row lock waits for an edit that is
   * still being saved; one that starts after it finds the link.
   */
  const changedSinceReadTx = async (tx: TenantTransaction): Promise<boolean> => {
    const [now] = await tx.$queryRaw<(CrmContact & { digits: string | null })[]>`SELECT name, email, company, city, phone, phone_normalized AS digits
      FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR SHARE`;
    if (!now?.digits) return false;
    const core = crmAdapter(input.provider).coreFields;
    const before = buildCrmValues(core, contact, map, custom);
    const after = buildCrmValues(core, { ...now, phone: `+${now.digits}` }, map, customMap(await customValuesTx(tx)));
    return Object.entries(after).some(([target, value]) => before[target] !== value);
  };
  const link = async (record: CrmRecord, origin: 'found' | 'created', code: CrmLogCode) => {
    await crmWorkerTx(accountId, async (tx) => {
      // Selects from both rows: a connection or contact that is gone by now is simply not linked. This is the only writer of record links,
      // so a new link is the one place the chat-link field is queued (v2.1-k), in the same transaction.
      // left-b: the values as they are now are remembered (hashes only), so a later change sends just what changed.
      const linkId = randomUUID();
      const inserted = crmBackfillEnabled() ? await tx.$executeRaw`INSERT INTO crm_record_links(id, account_id, connection_id, contact_id, external_object, external_id, origin, pushed_hashes)
        SELECT ${linkId}::uuid, c.account_id, c.id, p.id, ${record.object}, ${record.id}, ${origin},
          ${JSON.stringify(hashCrmValues(linkId, buildCrmValues(crmAdapter(input.provider).coreFields, contact, map, custom)))}::jsonb
        FROM crm_connections c JOIN contacts p ON p.account_id=c.account_id AND p.id=${contactId}::uuid
        WHERE c.account_id=${accountId}::uuid AND c.id=${connectionId}::uuid
        ON CONFLICT (connection_id, contact_id) DO NOTHING` : await tx.$executeRaw`INSERT INTO crm_record_links(account_id, connection_id, contact_id, external_object, external_id, origin)
        SELECT c.account_id, c.id, p.id, ${record.object}, ${record.id}, ${origin}
        FROM crm_connections c JOIN contacts p ON p.account_id=c.account_id AND p.id=${contactId}::uuid
        WHERE c.account_id=${accountId}::uuid AND c.id=${connectionId}::uuid
        ON CONFLICT (connection_id, contact_id) DO NOTHING`;
      await tx.$executeRaw`UPDATE crm_connections SET last_synced_at=now() WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
      if (inserted > 0) {
        const [settings] = await tx.$queryRaw<{ chat_link_field: string | null; push_contact_changes: boolean }[]>`SELECT chat_link_field, push_contact_changes FROM crm_connections
          WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
        if (settings?.chat_link_field) await queueCrmSyncTx(tx, { accountId, connectionId, kind: 'chat_link', subjectId: contactId,
          dedupeKey: `crm:chat_link:${connectionId}:${contactId}` });
        if (settings?.push_contact_changes && crmBackfillEnabled() && await changedSinceReadTx(tx)) {
          // The contacts trigger's own key and time, so a further change in these 10 seconds is the same job.
          const window = Math.floor(Date.now() / 10_000);
          await queueCrmSyncTx(tx, { accountId, connectionId, kind: 'contact_update', subjectId: contactId,
            dedupeKey: `crm:${connectionId}:contact_update:${contactId}:${window}`, runAt: new Date((window + 1) * 10_000) });
        }
      }
    });
    await writeCrmLog(ref, 'done', code, record.id);
  };

  // An earlier attempt created the record and stopped before it was linked.
  const saved = intent?.status === 'accepted' ? intent.result : null;
  if (typeof saved?.id === 'string' && typeof saved.object === 'string') return link({ object: saved.object, id: saved.id }, 'created', 'created');

  try {
    const existing = await withCrmSession(accountId, connectionId, async (adapter, session) => {
      const byPhone = await adapter.findByPhone(session, phone);
      if (byPhone && byPhone !== 'possible') return byPhone;
      return (email ? await adapter.findByEmail(session, email) : null) ?? byPhone;
    });
    if (existing && existing !== 'possible') return await link(existing, 'found', existing.several ? 'several_matches' : 'linked');
    // An admin said the unclear create did arrive, but the CRM does not show the person: never create on that.
    if (intent?.status === 'accepted') return await writeCrmLog(ref, 'done', 'marked_sent');
    if (existing === 'possible') return await writeCrmLog(ref, 'skipped', 'possible_match');

    const refused: { error?: CrmError } = {};
    let created: CrmRecord;
    try {
      created = await dispatchOnce(accountId, key, async () => {
        try {
          return await withCrmSession(accountId, connectionId, (adapter, session) =>
            adapter.createRecord(session, buildCrmValues(adapter.coreFields, contact, map, custom)));
        } catch (error) {
          if (!(error instanceof CrmError) || !definitelyNotSent(error)) throw error;
          refused.error = error;
          throw new NotDispatchedError(error.code);
        }
      }, { retryRejected: true });
    } catch (error) {
      throw error instanceof NotDispatchedError && refused.error ? refused.error : error;
    }
    await link(created, 'created', 'created');
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.warn('[crm] outcome unknown', { provider: input.provider, kind: 'contact_push', connectionId });
      await writeCrmLog(ref, 'unknown', 'outcome_unknown');
      throw error;
    }
    if (!(error instanceof CrmError)) throw error;
    if (error.code === 'already_exists' && email) {
      const same = await withCrmSession(accountId, connectionId, (adapter, session) => adapter.findByEmail(session, email)).catch((e: unknown) => {
        if (e instanceof CrmError) return null;
        throw e;
      });
      if (same) return link(same, 'found', 'linked');
    }
    const code = crmLogCode(error);
    console.warn('[crm] not sent', { provider: input.provider, kind: 'contact_push', connectionId, code });
    // Worth another attempt later; the last one leaves the reason in the log.
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && input.turn.attempts < input.turn.maxAttempts) throw error;
    await writeCrmLog(ref, 'failed', code);
  }
}
