// Reads one linked record from the CRM into crm_record_links.cached_fields (v2.1-h). A read, so it needs no send intent and may be repeated.
// A failed try keeps the older values and says why; fields_synced_at moves only after a good read. Nothing is written to crm_sync_log.
// Logs hold the provider, the connection id and a code; never a value, name, number, address or token.
import { aiCrmReadEnabled } from '@/lib/ai/crm-reply-flags';
import { suspensionReason } from '@/lib/billing/suspension';
import { crmWorkerTx, withCrmSession } from './connection';
import { cleanValue, coreFieldNames, EMPTY_CORE, readCore } from './panel-fields';
import type { CrmConnectionStatus, CrmDisplayField, CrmPanelError, CrmProvider } from './providers';
import { justSynced, parseCached, type CachedFields } from './record-panel';
import type { JobTurn } from './sync-queue';
import { CrmError, type CrmAdapter, type CrmSession } from './types';

const GONE = ['record_missing', 'not_found'];

/** The record's values, and whether the chosen fields were refused. Null: the record is no longer in the CRM. */
async function readRecord(adapter: CrmAdapter, session: CrmSession, object: string, id: string, core: string[], chosen: string[]) {
  try {
    const values = await adapter.getRecord(session, object, id, [...new Set([...core, ...chosen])]);
    return values && { values, refused: false };
  } catch (error) {
    if (!(error instanceof CrmError) || error.kind !== 'rejected') throw error;
    if (GONE.includes(error.code)) return null;
    if (!chosen.length) throw error;
  }
  // Some CRMs refuse the whole read when one field is gone. The five rows are still worth having.
  const values = await adapter.getRecord(session, object, id, core);
  return values && { values, refused: true };
}

/**
 * v3.4-d: the number when the CRM finds exactly this record under it, else null: a record linked by an email address, a number several people
 * share, or a number that changed. The AI tells a customer nothing without it. A lookup that fails never costs the read.
 */
export async function foundByPhone(adapter: CrmAdapter, session: CrmSession, object: string, id: string, digits: string): Promise<string | null> {
  if (!digits) return null;
  try {
    const found = await adapter.findByPhone(session, `+${digits}`);
    return found && found !== 'possible' && !found.several && found.object === object && found.id === id ? digits : null;
  } catch (error) {
    if (!(error instanceof CrmError) || error.kind === 'auth') throw error;
    return null;
  }
}

export async function refreshRecord(input: { accountId: string; connectionId: string; linkId: string; provider: CrmProvider; turn: JobTurn }): Promise<void> {
  const { accountId, connectionId, linkId, provider, turn } = input;
  const found = await crmWorkerTx(accountId, async (tx) => {
    const [link] = await tx.$queryRaw<{ external_object: string; external_id: string; cached_fields: unknown; fields_synced_at: Date | null;
      status: CrmConnectionStatus; display_fields: CrmDisplayField[]; now: Date; ai_reads: boolean; digits: string | null }[]>`
      SELECT l.external_object, l.external_id, l.cached_fields, l.fields_synced_at, c.status, c.display_fields, now() AS now,
        c.ai_read_fields <> '[]'::jsonb AS ai_reads,
        -- A record that was in the CRM before and that "Send later changes" wrote to may hold the number only because we put it there.
        CASE WHEN l.origin='found' AND l.push_seq > 0 THEN '' ELSE p.phone_normalized END AS digits
      FROM crm_record_links l JOIN crm_connections c ON c.account_id=l.account_id AND c.id=l.connection_id
        JOIN contacts p ON p.account_id=l.account_id AND p.id=l.contact_id
      WHERE l.account_id=${accountId}::uuid AND l.connection_id=${connectionId}::uuid AND l.id=${linkId}::uuid`;
    return link && { ...link, paused: await suspensionReason(tx, accountId) };
  });
  if (!found || found.status !== 'active' || found.paused) return;
  if (justSynced(parseCached(found.cached_fields), found.fields_synced_at, found.display_fields, found.now)) return;

  const { external_object: object, external_id: id } = found;
  const core = coreFieldNames(provider, object), chosen = found.display_fields.map((field) => field.name);
  /** Keeps what was read before. A contact erased or merged meanwhile has no row any more, which is fine. */
  const failed = (error: CrmPanelError) => crmWorkerTx(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ cached_fields: unknown; now: Date }[]>`SELECT cached_fields, now() AS now FROM crm_record_links
      WHERE account_id=${accountId}::uuid AND id=${linkId}::uuid FOR UPDATE`;
    if (!row) return;
    const kept = parseCached(row.cached_fields) ?? { v: 1 as const, core: EMPTY_CORE, extra: {} };
    const next: CachedFields = { ...kept, error, tried_at: row.now.toISOString() };
    await tx.$executeRaw`UPDATE crm_record_links SET cached_fields=${JSON.stringify(next)}::jsonb WHERE account_id=${accountId}::uuid AND id=${linkId}::uuid`;
  });

  try {
    const read = await withCrmSession(accountId, connectionId, async (adapter, session) => {
      const record = await readRecord(adapter, session, object, id, core, chosen);
      return record && { ...record, described: (await adapter.describeRecord?.(session, object, record.values)) ?? {},
        // One more question, only for a connection with fields ticked for the AI.
        ...(aiCrmReadEnabled() && found.ai_reads ? { phone: await foundByPhone(adapter, session, object, id, found.digits ?? '') } : {}) };
    });
    if (!read) return await failed('record_missing');
    const fields = {
      v: 1 as const, core: readCore(provider, object, read.values, read.described),
      extra: Object.fromEntries(chosen.map((name) => [name, read.refused ? null : cleanValue(read.values[name])])),
      error: read.refused ? 'fields_refused' as const : null,
      ...(read.phone !== undefined ? { phone: read.phone } : {}),
    };
    await crmWorkerTx(accountId, async (tx) => {
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
      const next: CachedFields = { ...fields, tried_at: now.toISOString() };
      await tx.$executeRaw`UPDATE crm_record_links SET cached_fields=${JSON.stringify(next)}::jsonb, fields_synced_at=now()
        WHERE account_id=${accountId}::uuid AND id=${linkId}::uuid`;
    });
  } catch (error) {
    if (!(error instanceof CrmError)) throw error;
    console.warn('[crm] not read', { provider, kind: 'record_refresh', connectionId, code: error.code });
    if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && turn.attempts < turn.maxAttempts) throw error;
    await failed('unreachable');
  }
}
