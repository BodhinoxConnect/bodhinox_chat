// Sends a changed contact to the CRM record it is linked to (left-b, "Send later changes").
//
// The contacts trigger queues it for linked contacts of a connection that takes later changes. Only the six core details and the admin's own
// field map are written, and of those only what changed since we last sent it (crm_record_links.pushed_hashes): the CRM stays the owner of
// everything else. A value cleared here is never sent, so it blanks nothing in the CRM.
// Every update has its own send key, numbered by push_seq, and runs through dispatchOnce: it is never repeated by itself. An unclear answer
// stays 'unknown' and stops further updates of that contact until an admin decides under Needs review.
// Logs hold the provider, the connection id and a code; never a value or its hash.
import { suspensionReason } from '@/lib/billing/suspension';
import { dispatchOnce, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { crmWorkerTx, withCrmSession } from './connection';
import { buildCrmValues, diffCrmValues, hashCrmValues, type CrmContact } from './field-map';
import { closeCrmLog, writeCrmLog, type LogRef } from './log';
import type { CrmConnectionStatus, CrmFieldMapEntry, CrmProvider } from './providers';
import { crmLogCode } from './push-contact';
import { crmAdapter } from './registry';
import { queueCrmSyncTx, type JobTurn } from './sync-queue';
import { CrmError, definitelyNotSent } from './types';

type Hashes = Record<string, string>;

/** dispatchOnce puts the workspace id in front; Needs review reads the connection, contact and kind from it. */
export const contactUpdateIntent = (connectionId: string, contactId: string, seq: number) => `crm:${connectionId}:${contactId}:contact_update:${seq}`;

export async function pushContactUpdate(input: {
  accountId: string; connectionId: string; contactId: string; provider: CrmProvider; status: CrmConnectionStatus; turn: JobTurn;
}): Promise<void> {
  const { accountId, connectionId, contactId } = input;
  const ref: LogRef = { accountId, connectionId, kind: 'contact_update', dedupeKey: `contact_update:${contactId}`, subjectId: contactId, contactId };

  const found = await crmWorkerTx(accountId, async (tx) => {
    const [connection] = await tx.$queryRaw<{ push_contact_changes: boolean; field_map: unknown }[]>`SELECT push_contact_changes, field_map FROM crm_connections
      WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
    const [link] = await tx.$queryRaw<{ id: string; external_object: string; external_id: string; origin: string; pushed_hashes: Hashes | null; push_seq: number }[]>`
      SELECT id::text AS id, external_object, external_id, origin, pushed_hashes, push_seq FROM crm_record_links
      WHERE account_id=${accountId}::uuid AND connection_id=${connectionId}::uuid AND contact_id=${contactId}::uuid`;
    const [contact] = await tx.$queryRaw<(CrmContact & { digits: string | null })[]>`SELECT name, email, company, city, phone, phone_normalized AS digits
      FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    const map = (Array.isArray(connection?.field_map) ? connection.field_map : []) as CrmFieldMapEntry[];
    const custom = map.length ? await tx.$queryRaw<{ id: string; value: string | null }[]>`SELECT custom_field_id::text AS id, value FROM contact_custom_values
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id = ANY(${map.map((m) => m.custom_field_id)}::uuid[])` : [];
    const [intent] = link ? await tx.$queryRaw<{ status: string; result: { sent?: Hashes } | null }[]>`SELECT status, result FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${contactUpdateIntent(connectionId, contactId, link.push_seq)}`}` : [];
    return { on: connection?.push_contact_changes === true, link, contact, map, custom, intent, paused: await suspensionReason(tx, accountId) };
  });
  const { link, contact, intent } = found;
  if (!link || !contact) return closeCrmLog(ref, 'contact_gone');
  if (input.status !== 'active') return writeCrmLog(ref, 'failed', 'reconnect_needed');
  if (found.paused) return writeCrmLog(ref, 'skipped', 'workspace_paused');
  if (!found.on) return writeCrmLog(ref, 'skipped', 'turned_off');
  if (intent && (intent.status === 'unknown' || intent.status === 'dispatching')) {
    await writeCrmLog(ref, 'unknown', 'outcome_unknown');
    throw new UncertainDispatchError();
  }

  const { coreFields: core, lastNameRequired } = crmAdapter(input.provider);
  const custom = new Map(found.custom.filter((c): c is { id: string; value: string } => c.value !== null).map((c) => [c.id, c.value]));
  const values = buildCrmValues(core, { ...contact, phone: contact.digits ? `+${contact.digits}` : '' }, found.map, custom);
  // The name goes out only when it is safe to write over the one the CRM shows:
  // - not on a record the CRM already had: names here also come from WhatsApp and Instagram profiles, without a person deciding;
  // - not without a letter in it: a contact without a name, or named by its number, would put the phone number there;
  // - not when the last name went away: an empty half is never sent, so the CRM would show the new first name with the old last name.
  const nameFields = [core.first_name, core.last_name];
  const lostLastName = !values[core.last_name] && core.last_name in (link.pushed_hashes ?? {});
  if (link.origin === 'found' || !/\p{L}/u.test(contact.name ?? '') || lostLastName) for (const target of nameFields) delete values[target];
  const hashes = hashCrmValues(link.id, values);

  /**
   * Remembers what arrived and moves on to the next send key. `sent` is missing when an admin said the unclear update did arrive: then what
   * it held is not known. Whatever still differs goes out under the next key.
   */
  const settle = async (sent: Hashes | undefined) => {
    const known = sent || link.pushed_hashes ? { ...link.pushed_hashes, ...sent } : null;
    const kept = known && Object.fromEntries(Object.entries(known).filter(([target]) => target in values || nameFields.includes(target)));
    await crmWorkerTx(accountId, async (tx) => {
      const moved = await tx.$executeRaw`UPDATE crm_record_links SET pushed_hashes=${kept ? JSON.stringify(kept) : null}::jsonb, push_seq=push_seq + 1
        WHERE account_id=${accountId}::uuid AND id=${link.id}::uuid AND push_seq=${link.push_seq}`;
      await tx.$executeRaw`UPDATE crm_connections SET last_synced_at=now() WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
      if (moved && Object.keys(diffCrmValues(values, hashes, kept)).length) await queueCrmSyncTx(tx, { accountId, connectionId, kind: 'contact_update',
        subjectId: contactId, dedupeKey: `crm:${connectionId}:contact_update:${contactId}:s${link.push_seq + 1}` });
    });
    await writeCrmLog(ref, 'done', 'updated', link.external_id);
  };
  // An earlier attempt was accepted and stopped before it was remembered. Settled first: the contact may have changed back since.
  if (intent?.status === 'accepted') return settle(intent.result?.sent);

  // A record the CRM already had, linked before changes were remembered: this is the starting point, and nothing is written over it.
  if (!link.pushed_hashes && link.origin === 'found') {
    await crmWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE crm_record_links SET pushed_hashes=${JSON.stringify(hashes)}::jsonb
      WHERE account_id=${accountId}::uuid AND id=${link.id}::uuid AND pushed_hashes IS NULL`);
    return writeCrmLog(ref, 'skipped', 'starting_point');
  }
  const changed = diffCrmValues(values, hashes, link.pushed_hashes);
  if (!Object.keys(changed).length) return writeCrmLog(ref, 'done', 'nothing_new', link.external_id);
  // The two halves of a name go together: the CRM may hold a single name as the last name.
  if (core.first_name in changed || core.last_name in changed)
    for (const target of nameFields) if (values[target]) changed[target] = values[target];
  const sentHashes = Object.fromEntries(Object.keys(changed).map((target) => [target, hashes[target]]));
  // A record we made for somebody with one name (or none) has it as the last name, where these CRMs insist on one.
  if (lastNameRequired && link.origin === 'created' && changed[core.first_name] && !values[core.last_name]) {
    changed[core.last_name] = changed[core.first_name];
    delete changed[core.first_name];
  }
  // Until the answer is known, nobody knows what these fields hold in the CRM: an empty hash matches nothing, so when an admin settles an
  // unclear update the value goes out again, also when the contact has changed back to the one sent before.
  if (link.pushed_hashes) {
    const open = Object.fromEntries(Object.keys(sentHashes).map((target) => [target, '']));
    await crmWorkerTx(accountId, (tx) => tx.$executeRaw`UPDATE crm_record_links SET pushed_hashes=pushed_hashes || ${JSON.stringify(open)}::jsonb
      WHERE account_id=${accountId}::uuid AND id=${link.id}::uuid AND push_seq=${link.push_seq} AND pushed_hashes IS NOT NULL`);
  }
  await writeCrmLog(ref, 'working');

  try {
    const refused: { error?: CrmError } = {};
    let result: { sent?: Hashes };
    try {
      result = await dispatchOnce(accountId, contactUpdateIntent(connectionId, contactId, link.push_seq), async () => {
        try {
          await withCrmSession(accountId, connectionId, (adapter, session) => adapter.updateRecord(session, link.external_object, link.external_id, changed));
          return { sent: sentHashes };
        } catch (error) {
          if (!(error instanceof CrmError) || !definitelyNotSent(error)) throw error;
          refused.error = error;
          throw new NotDispatchedError(error.code);
        }
      }, { retryRejected: true });
    } catch (error) {
      throw error instanceof NotDispatchedError && refused.error ? refused.error : error;
    }
    await settle(result.sent);
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.warn('[crm] outcome unknown', { provider: input.provider, kind: 'contact_update', connectionId });
      await writeCrmLog(ref, 'unknown', 'outcome_unknown');
      throw error;
    }
    if (!(error instanceof CrmError)) throw error;
    const code = crmLogCode(error);
    console.warn('[crm] not sent', { provider: input.provider, kind: 'contact_update', connectionId, code });
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && input.turn.attempts < input.turn.maxAttempts) throw error;
    await writeCrmLog(ref, 'failed', code);
  }
}
