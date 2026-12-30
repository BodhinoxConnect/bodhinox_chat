// CRM details beside the chat (v2.1-h): what a member sees of the linked record, and the two things they may ask for.
//
// Everything is read from the stored copy in crm_record_links; only the crm.sync job asks the CRM (record-refresh.ts). Every query runs as
// the app role in the member's own workspace and starts from the contact, so another workspace's contact is simply not there. Any member may
// open any contact of the workspace, so any member sees these fields; phone numbers in them are masked for a masked member.
import { createHash } from 'node:crypto';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { auditTx } from '@/lib/payments/ledger';
import { CrmRequestError, crmWorkerTx, type CrmActor } from './connection';
import { EMPTY_CORE, cleanValue, safeRecordUrl, type CrmCoreRow } from './panel-fields';
import {
  CRM_PANEL_ERRORS, CRM_PROVIDERS, type CrmConnectionStatus, type CrmDisplayField, type CrmLogStatus, type CrmPanelError, type CrmPanelRecord, type CrmProvider,
} from './providers';
import { anyCrmAvailable, crmAdapter, crmAvailable } from './registry';
import { queueCrmSyncTx } from './sync-queue';

/** A copy older than this is read again when a member opens the contact. */
const STALE_MS = 15 * 60_000;
/** A second job this soon after a good read calls nobody. */
export const JUST_SYNCED_MS = 20_000;
const REFRESH_ATTEMPTS = 3;
/** A row 'working' this long has lost its job (log.ts uses the same hour). */
const STUCK_MS = 60 * 60_000;

/**
 * crm_record_links.cached_fields. `phone` (v3.4-d): the contact's number (digits) under which the CRM finds this record and no other; null: it
 * does not; absent: not asked. A record can also be linked by an email address, which nobody proved is the customer's.
 */
export interface CachedFields { v: 1; core: CrmCoreRow; extra: Record<string, string | null>; error: CrmPanelError | null; tried_at: string | null; phone?: string | null }

/** Null for nothing stored, an older shape or anything else we did not write: it counts as never read. */
export function parseCached(value: unknown): CachedFields | null {
  if (!value || typeof value !== 'object') return null;
  const { v, core, extra, error, tried_at, phone } = value as Record<string, unknown>;
  if (v !== 1 || !core || typeof core !== 'object' || !extra || typeof extra !== 'object' || Array.isArray(extra)) return null;
  const row = core as Record<string, unknown>;
  return {
    v: 1,
    core: Object.fromEntries(Object.keys(EMPTY_CORE).map((key) => [key, cleanValue(row[key])])) as unknown as CrmCoreRow,
    extra: Object.fromEntries(Object.entries(extra).map(([name, field]) => [name, cleanValue(field)])),
    error: CRM_PANEL_ERRORS.find((code) => code === error) ?? null,
    tried_at: typeof tried_at === 'string' && Number.isFinite(Date.parse(tried_at)) ? tried_at : null,
    ...(phone === null || (typeof phone === 'string' && /^\d+$/.test(phone)) ? { phone } : {}),
  };
}

const missingField = (cached: CachedFields | null, chosen: CrmDisplayField[]) => !cached || chosen.some((field) => !Object.hasOwn(cached.extra, field.name));
/** Never read, older than 15 minutes, or an admin chose another field since. */
export const isStale = (cached: CachedFields | null, syncedAt: Date | null, chosen: CrmDisplayField[], now: Date): boolean =>
  !syncedAt || missingField(cached, chosen) || now.getTime() - syncedAt.getTime() > STALE_MS;
export const justSynced = (cached: CachedFields | null, syncedAt: Date | null, chosen: CrmDisplayField[], now: Date): boolean =>
  !!syncedAt && !missingField(cached, chosen) && now.getTime() - syncedAt.getTime() < JUST_SYNCED_MS;

const tenantOf = (actor: CrmActor) => ({ accountId: actor.accountId, userId: actor.userId, role: actor.role });

interface Row {
  connection_id: string; provider: CrmProvider; status: CrmConnectionStatus; external_account_id: string; external_label: string; display_fields: CrmDisplayField[];
  link_id: string | null; external_object: string | null; external_id: string | null; cached_fields: unknown; fields_synced_at: Date | null;
  push_status: CrmLogStatus | null; push_code: string | null; push_at: Date | null; has_phone: boolean; now: Date;
}

/** The contact with each connection of the workspace; null when the contact is not in this workspace. */
async function contactRows(tx: TenantTransaction, accountId: string, contactId: string): Promise<Row[] | null> {
  const [contact] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
  if (!contact) return null;
  return tx.$queryRaw<Row[]>`
    SELECT c.id::text AS connection_id, c.provider, c.status, c.external_account_id, c.external_label, c.display_fields,
      l.id::text AS link_id, l.external_object, l.external_id, l.cached_fields, l.fields_synced_at,
      g.status AS push_status, g.code AS push_code, g.updated_at AS push_at, COALESCE(p.phone_normalized, '') <> '' AS has_phone, now() AS now
    FROM contacts p
    JOIN crm_connections c ON c.account_id=p.account_id
    LEFT JOIN crm_record_links l ON l.account_id=p.account_id AND l.connection_id=c.id AND l.contact_id=p.id
    LEFT JOIN crm_sync_log g ON g.account_id=p.account_id AND g.connection_id=c.id AND g.kind='contact_push' AND g.dedupe_key='contact_push:' || p.id::text
    WHERE p.account_id=${accountId}::uuid AND p.id=${contactId}::uuid`;
}

const openRow = (rows: Row[] | null, provider: CrmProvider): Row | null => rows?.find((row) => row.provider === provider) ?? null;

/** One entry per connected CRM that is switched on here. Null: no such contact in this workspace. */
export async function getCrmPanel(actor: CrmActor, contactId: string): Promise<CrmPanelRecord[] | null> {
  // Switched off: no query at all.
  if (!anyCrmAvailable()) return [];
  // LeadSquared's record links need its region, which is part of the API address. The app role may not read that column, so it comes
  // through the worker, as in log.ts; it never reaches the browser.
  const [lsq] = crmAvailable('leadsquared') ? await crmWorkerTx(actor.accountId, (tx) => tx.$queryRaw<{ api_base: string | null }[]>`
    SELECT api_base FROM crm_connections WHERE account_id=${actor.accountId}::uuid AND provider='leadsquared'`) : [];
  return withTenant(tenantOf(actor), async (tx) => {
    const rows = await contactRows(tx, actor.accountId, contactId);
    if (!rows) return null;
    const shown = rows.filter((row) => crmAvailable(row.provider)).sort((a, b) => CRM_PROVIDERS.indexOf(a.provider) - CRM_PROVIDERS.indexOf(b.provider));
    if (!shown.length) return [];
    const masked = await loadPhoneMask(tx, tenantOf(actor));
    const text = (value: string | null) => (value && masked ? maskPhonesInText(value) : value);
    return shown.map((row): CrmPanelRecord => {
      const cached = row.link_id ? parseCached(row.cached_fields) : null;
      const core = cached?.core ?? EMPTY_CORE;
      const account = { externalAccountId: row.external_account_id, externalLabel: row.external_label, apiBase: row.provider === 'leadsquared' ? lsq?.api_base ?? null : null };
      return {
        provider: row.provider, connection: row.status, linked: !!row.link_id,
        name: text(core.name), owner: text(core.owner), stage: text(core.stage), company: text(core.company), last_activity: core.last_activity,
        extra: row.display_fields.flatMap(({ name, label }) => {
          const value = text(cached && Object.hasOwn(cached.extra, name) ? cached.extra[name] : null);
          return value ? [{ label, value }] : [];
        }),
        url: row.external_object && row.external_id ? safeRecordUrl(row.provider, crmAdapter(row.provider).recordUrl(account, row.external_object, row.external_id)) : null,
        error: cached?.error ?? null, synced_at: row.fields_synced_at?.toISOString() ?? null, tried_at: cached?.tried_at ?? null,
        stale: !!row.link_id && isStale(cached, row.fields_synced_at, row.display_fields, row.now),
        push: row.push_status && row.push_at ? { status: stuck(row) ? 'failed' : row.push_status, code: row.push_code, updated_at: row.push_at.toISOString() } : null,
        has_phone: row.has_phone, can_act: row.status === 'active' && hasMinRole(actor.role, 'agent'),
      };
    });
  });
}
const stuck = (row: Row) => row.push_status === 'working' && !!row.push_at && row.now.getTime() - row.push_at.getTime() > STUCK_MS;

export interface Queued { queued: boolean; requested_at?: string }
/** The start of the time window `now` is in: a second request in the same window is the same job. */
const windowStart = (now: Date, ms: number) => new Date(Math.floor(now.getTime() / ms) * ms);
const MANUAL_WINDOW_MS = 30_000;

/** What queueRecordRefreshTx needs of a linked record. */
export type RefreshRow = Pick<Row, 'connection_id' | 'display_fields' | 'cached_fields' | 'fields_synced_at' | 'now'> & { link_id: string };

/**
 * By itself a CRM that does not answer is asked once per 15 minutes; another choice of fields is another question. Also for the AI's reply
 * (v3.4-d), with the same key: a member who opens the contact and a message in the same window are one job. `fresh` false: queued before.
 */
export async function queueRecordRefreshTx(tx: TenantTransaction, accountId: string, row: RefreshRow, windowMs?: number): Promise<{ fresh: boolean; window: Date }> {
  const choice = createHash('sha256').update(JSON.stringify(row.display_fields.map((field) => field.name))).digest('hex').slice(0, 8);
  const window = windowStart(row.now, windowMs ?? STALE_MS);
  const fresh = await queueCrmSyncTx(tx, {
    accountId, connectionId: row.connection_id, kind: 'record_refresh', subjectId: row.link_id, maxAttempts: REFRESH_ATTEMPTS,
    dedupeKey: `crm:${row.connection_id}:record_refresh:${row.link_id}:${windowMs ? `m${window.getTime()}` : `a${window.getTime()}:${choice}`}`,
  });
  return { fresh, window };
}

/** Null: no such contact, or nothing connected for this CRM. The job is queued before the caller is told so. */
export async function queueRecordRefresh(actor: CrmActor, contactId: string, provider: CrmProvider, auto: boolean): Promise<Queued | null> {
  return withTenant(tenantOf(actor), async (tx) => {
    const row = openRow(await contactRows(tx, actor.accountId, contactId), provider);
    if (!row) return null;
    if (!row.link_id) throw new CrmRequestError('not_linked');
    if (row.status !== 'active') throw new CrmRequestError('reconnect_needed');
    const cached = parseCached(row.cached_fields);
    if (auto ? !isStale(cached, row.fields_synced_at, row.display_fields, row.now) : justSynced(cached, row.fields_synced_at, row.display_fields, row.now))
      return { queued: false };
    const { fresh, window } = await queueRecordRefreshTx(tx, actor.accountId, { ...row, link_id: row.link_id }, auto ? undefined : MANUAL_WINDOW_MS);
    // When the window's job is there already it may have finished: an answer since the window began is the one asked for.
    return { queued: true, requested_at: (fresh ? row.now : window).toISOString() };
  });
}

/** "Add to <CRM>": the same job as for a new contact, so the person is looked up first and can never be created twice. */
export async function queueManualPush(actor: CrmActor, contactId: string, provider: CrmProvider): Promise<(Queued & { linked: boolean }) | null> {
  return withTenant(tenantOf(actor), async (tx) => {
    const row = openRow(await contactRows(tx, actor.accountId, contactId), provider);
    if (!row) return null;
    if (row.link_id) return { linked: true, queued: false };
    if (row.status !== 'active') throw new CrmRequestError('reconnect_needed');
    if (!row.has_phone) throw new CrmRequestError('no_phone');
    if (row.push_status === 'unknown') throw new CrmRequestError('needs_review');
    if (row.push_status === 'working' && row.push_at && !stuck(row)) return { linked: false, queued: true, requested_at: row.push_at.toISOString() };
    const window = windowStart(row.now, MANUAL_WINDOW_MS);
    const fresh = await queueCrmSyncTx(tx, {
      accountId: actor.accountId, connectionId: row.connection_id, kind: 'contact_push', subjectId: contactId, manual: true,
      dedupeKey: `crm:${row.connection_id}:contact_push:${contactId}:m${window.getTime()}`,
    });
    if (fresh) await auditTx(tx, actor.accountId, actor.userId, 'integrations.crm_contact_add', contactId, { provider });
    return { linked: false, queued: true, requested_at: (fresh ? row.now : window).toISOString() };
  });
}
