// Meta ad account + Page connection (part a).
//
// Flow: startConnection checks the Login for Business popup's user token belongs
// to this app, makes it long-lived and stores it encrypted on the workspace's
// pending row; listChoices offers the
// ad accounts and Pages that token can see; finishConnection activates the
// chosen pair (after the cross-workspace Page check) and subscribes the Page to
// leadgen; disconnect gives up leadgen (the Page keeps what Instagram uses, see
// src/lib/meta/page-subscription.ts) and clears both tokens. Every write
// goes through the worker inside withTenant after the caller's admin check
// (the app role cannot read or write the token columns). Meta is never called
// inside an open transaction. Tokens never leave this module except to
// graph.ts calls; the DTO is built from an explicit column list that holds no
// token and no click id.
// Several logins (META_ADS_MULTI_LOGIN_ENABLED, backlog 62): a workspace may have more than one live connection, each
// with its own ad accounts and its own Pages (the first here, further ones in meta_ad_pages: pages.ts). At most one is 'pending'. An action names its login; it is never guessed
// (pickLogin). The same Facebook user signing in again renews its login instead of making a second one.
// The index meta_ad_connections_one_live still allows one per workspace: a later release drops it by a migration, before the
// switch goes on (docs/deployment/railway.md), because the code from before cannot connect without it.
import { requireIntegrationRoom } from '@/lib/billing/limits';
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { metaAdsConfig, metaAdsMultiLoginEnabled, missingScopes, type MetaAdsConfig } from './config';
import {
  exchangeLoginToken, getGrantedScopes, getOrCreateDataset, getTokenUserId, isMetaThrottle, isMetaTokenInvalid, listAdAccounts, listPages,
  metaErrorCode, type MetaPage,
} from './graph';
import { clearLimitNeedTx, currencyLimitsTx, handOverPrimaryTx, setPrimaryAdAccountTx } from './accounts';
import { releasePageFor, subscribePageFor } from '@/lib/meta/page-subscription';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

export interface MetaAdsActor {
  accountId: string;
  userId: string;
  role: AccountRole;
}

export type MetaAdConnectionStatus = 'pending' | 'active' | 'token_invalid' | 'disconnected';

/** Every column the app role may read (never user_token_enc or page_token_enc). */
export const CONNECTION_PUBLIC_COLUMNS = [
  'id', 'status', 'business_id', 'ad_account_id', 'ad_account_name', 'ad_account_currency', 'page_id', 'page_name',
  'token_expires_at', 'scopes', 'page_subscribed_at', 'capi_enabled', 'capi_dataset_id', 'capi_whatsapp_config_id',
  'capi_waba_id', 'capi_auto_purchase', 'capi_auto_lead', 'capi_deal_events', 'insights_synced_at', 'leads_synced_at', 'last_error_code',
  'connected_at', 'disconnected_at',
] as const;

export interface MetaAdConnectionRow {
  id: string;
  status: MetaAdConnectionStatus;
  business_id: string | null;
  ad_account_id: string | null;
  ad_account_name: string | null;
  ad_account_currency: string | null;
  page_id: string | null;
  page_name: string | null;
  token_expires_at: Date | null;
  scopes: string[];
  page_subscribed_at: Date | null;
  capi_enabled: boolean;
  capi_dataset_id: string | null;
  capi_whatsapp_config_id: string | null;
  capi_waba_id: string | null;
  capi_auto_purchase: boolean;
  capi_auto_lead: boolean;
  capi_deal_events: boolean;
  insights_synced_at: Date | null;
  leads_synced_at: Date | null;
  last_error_code: string | null;
  connected_at: Date | null;
  disconnected_at: Date | null;
}

export interface MetaAdConnectionDto {
  id: string;
  status: MetaAdConnectionStatus;
  businessId: string | null;
  adAccountId: string | null;
  adAccountName: string | null;
  adAccountCurrency: string | null;
  pageId: string | null;
  pageName: string | null;
  tokenExpiresAt: string | null;
  scopes: string[];
  pageSubscribedAt: string | null;
  capiEnabled: boolean;
  capiDatasetId: string | null;
  capiWhatsappConfigId: string | null;
  capiAutoPurchase: boolean;
  capiAutoLead: boolean;
  /** Deals opened (Lead) and won (Purchase) are sent to Meta. */
  capiDealEvents: boolean;
  insightsSyncedAt: string | null;
  leadsSyncedAt: string | null;
  lastErrorCode: string | null;
  connectedAt: string | null;
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** The browser view of a connection: an explicit field list, never a token. */
export function toDto(row: MetaAdConnectionRow): MetaAdConnectionDto {
  return {
    id: row.id,
    status: row.status,
    businessId: row.business_id,
    adAccountId: row.ad_account_id,
    adAccountName: row.ad_account_name,
    adAccountCurrency: row.ad_account_currency,
    pageId: row.page_id,
    pageName: row.page_name,
    tokenExpiresAt: iso(row.token_expires_at),
    scopes: [...row.scopes],
    pageSubscribedAt: iso(row.page_subscribed_at),
    capiEnabled: row.capi_enabled,
    capiDatasetId: row.capi_dataset_id,
    capiWhatsappConfigId: row.capi_whatsapp_config_id,
    capiAutoPurchase: row.capi_auto_purchase,
    capiAutoLead: row.capi_auto_lead,
    capiDealEvents: row.capi_deal_events,
    insightsSyncedAt: iso(row.insights_synced_at),
    leadsSyncedAt: iso(row.leads_synced_at),
    lastErrorCode: row.last_error_code,
    connectedAt: iso(row.connected_at),
  };
}

export interface ActiveConnectionSecrets {
  id: string;
  adAccountId: string | null;
  pageId: string | null;
  scopes: string[];
  capiEnabled: boolean;
  capiDatasetId: string | null;
  capiWhatsappConfigId: string | null;
  capiWabaId: string | null;
  insightsSyncedAt: Date | null;
  leadsSyncedAt: Date | null;
  /** The meta_ad_pages row when pageId, pageToken and leadsSyncedAt are those of a further Page of the login; null for its first. */
  furtherPage: string | null;
  /** Decrypted; null when cleared. Server-side Graph calls only. */
  userToken: string | null;
  pageToken: string | null;
  /** The two as stored: only to see whether they are still the login's (markLoginInvalidTx). */
  userTokenEnc: string;
  pageTokenEnc: string;
}

/**
 * Whose login a call to Meta uses (backlog 62). A token only ever works on what its own login holds:
 * - `adAccountId`: the login that holds this ad account now (ads, changes, audiences, uploads, reports). After a
 *   reconnect that is the new login, so earlier ads of the same ad account stay usable;
 * - `connectionId`: exactly this login (leads and conversion events carry it);
 * - 'first': the oldest login, only for what belongs to no ad account (targeting search, the connected Page's forms).
 */
export type ConnectionOf = { adAccountId: string } | { connectionId: string | null } | 'first';

/** True for the live login that holds the ad account: its linked one, or its own while none is linked (syncedAdAccountsTx). */
export const holdsAdAccountSql = (accountId: string, adAccountId: string | null) => Prisma.sql`(
  EXISTS (SELECT 1 FROM meta_ad_accounts a WHERE a.account_id=${accountId}::uuid AND a.connection_id=meta_ad_connections.id
    AND a.ad_account_id=${adAccountId}::text)
  OR (meta_ad_connections.ad_account_id IS NOT DISTINCT FROM ${adAccountId}::text AND NOT EXISTS (SELECT 1 FROM meta_ad_accounts a
    WHERE a.account_id=${accountId}::uuid AND a.ad_account_id=${adAccountId}::text)))`;

/**
 * The workspace's `active` connection for this purpose with decrypted tokens, or null (never another one instead).
 * With `pageId` it speaks for that Page of the login, and is null when the login does not have it.
 * WORKER transactions only (the app role cannot read the token columns). Callers must
 * close the transaction before calling Meta.
 */
export async function loadActiveConnectionTx(tx: TenantTransaction, accountId: string, of: ConnectionOf,
  pageId: string | null = null): Promise<ActiveConnectionSecrets | null> {
  const which = of === 'first' ? Prisma.empty
    : 'connectionId' in of ? Prisma.sql`AND id=${of.connectionId}::uuid` : Prisma.sql`AND ${holdsAdAccountSql(accountId, of.adAccountId)}`;
  const rows = await tx.$queryRaw<{
    id: string; ad_account_id: string | null; page_id: string | null; scopes: string[]; capi_enabled: boolean;
    capi_dataset_id: string | null; capi_whatsapp_config_id: string | null; capi_waba_id: string | null;
    insights_synced_at: Date | null; leads_synced_at: Date | null; user_token_enc: string; page_token_enc: string;
  }[]>`SELECT id::text AS id, ad_account_id, page_id, scopes, capi_enabled, capi_dataset_id,
      capi_whatsapp_config_id::text AS capi_whatsapp_config_id, capi_waba_id, insights_synced_at, leads_synced_at,
      user_token_enc, page_token_enc
    FROM meta_ad_connections WHERE account_id=${accountId}::uuid AND status='active' ${which} ORDER BY created_at, id LIMIT 1`;
  const row = rows[0];
  if (!row) return null;
  let further: { id: string; page_id: string; page_token_enc: string; leads_synced_at: Date | null } | undefined;
  if (pageId && pageId !== row.page_id) {
    [further] = await tx.$queryRaw<NonNullable<typeof further>[]>`SELECT id::text AS id, page_id, page_token_enc, leads_synced_at FROM meta_ad_pages
      WHERE account_id=${accountId}::uuid AND connection_id=${row.id}::uuid AND page_id=${pageId}`;
    if (!further) return null;
  }
  const page = further ?? row;
  return {
    id: row.id,
    adAccountId: row.ad_account_id,
    furtherPage: further?.id ?? null,
    pageId: page.page_id,
    scopes: row.scopes,
    capiEnabled: row.capi_enabled,
    capiDatasetId: row.capi_dataset_id,
    capiWhatsappConfigId: row.capi_whatsapp_config_id,
    capiWabaId: row.capi_waba_id,
    insightsSyncedAt: row.insights_synced_at,
    leadsSyncedAt: page.leads_synced_at,
    userToken: row.user_token_enc ? decrypt(row.user_token_enc) : null,
    pageToken: page.page_token_enc ? decrypt(page.page_token_enc) : null,
    userTokenEnc: row.user_token_enc,
    pageTokenEnc: page.page_token_enc,
  };
}

/**
 * Meta refused a login's token: the admin must connect again. Only while that token is still the login's: a call begun with
 * the old one never ends a login that was renewed meanwhile. `pageTokenEnc` instead when it was the token of its first Page.
 */
export const markLoginInvalidTx = (tx: TenantTransaction, accountId: string, connectionId: string,
  used: { userTokenEnc: string } | { pageTokenEnc: string }, code: string | null) =>
  tx.$executeRaw`UPDATE meta_ad_connections SET status='token_invalid', last_error_code=${code}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid AND status='active'
      AND ${'userTokenEnc' in used ? Prisma.sql`user_token_enc=${used.userTokenEnc}` : Prisma.sql`page_token_enc=${used.pageTokenEnc}`}`;

/**
 * Runs a sync for every active login of the workspace, each with its own token (worker; `work` may call Meta). One that
 * fails does not stop the others; the first failure is thrown at the end, so the job retries.
 * shortcut: one job for all logins, one after the other; queue one per login when a workspace has many.
 */
export async function forEachActiveConnection(accountId: string, work: (connection: ActiveConnectionSecrets) => Promise<void>): Promise<void> {
  const worker = <T>(read: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, read, getWorkerPrisma());
  const ids = await worker((tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections
    WHERE account_id=${accountId}::uuid AND status='active' ORDER BY created_at, id`);
  const failures: unknown[] = [];
  for (const { id } of ids) {
    try {
      const connection = await worker((tx) => loadActiveConnectionTx(tx, accountId, { connectionId: id }));
      if (connection) await work(connection);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}


export interface ConnectionChoices {
  adAccounts: { id: string; name: string | null; currency: string | null }[];
  pages: { id: string; name: string | null }[];
}

export type MetaAdsErrorCode =
  | 'meta_ads_not_enabled' | 'forbidden' | 'invalid_request' | 'not_connected' | 'already_connected' | 'start_again' | 'page_in_use'
  | 'token_invalid' | 'invalid_choice' | 'invalid_number' | 'missing_scope' | 'revoke_failed' | 'meta_error' | 'rate_limited'
  | 'manage_not_enabled' | 'change_pending' | 'over_budget_cap' | 'limit_needed' | 'currency_not_supported' | 'end_date_passed' | 'no_scheduled_time' | 'pixel_not_available' | 'not_found' | 'name_taken' | 'limit_reached' | 'all_chats_only';

const STATUS: Record<MetaAdsErrorCode, number> = {
  meta_ads_not_enabled: 503, forbidden: 403, invalid_request: 400, not_connected: 404, already_connected: 409, start_again: 409,
  page_in_use: 409, token_invalid: 409, invalid_choice: 400, invalid_number: 400, missing_scope: 409,
  revoke_failed: 502, meta_error: 502, rate_limited: 429,
  manage_not_enabled: 503, change_pending: 409, over_budget_cap: 422, limit_needed: 422, currency_not_supported: 422, end_date_passed: 422, no_scheduled_time: 422, pixel_not_available: 422, not_found: 404, name_taken: 409, limit_reached: 409, all_chats_only: 403,
};

/** An expected failure with a fixed code (never Meta's message). */
export class MetaAdsError extends Error {
  readonly status: number;
  constructor(readonly code: MetaAdsErrorCode) {
    super(`Meta ads: ${code}`);
    this.name = 'MetaAdsError';
    this.status = STATUS[code];
  }
}

const META_ID = /^\d{1,32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_SELECT = Prisma.raw(CONNECTION_PUBLIC_COLUMNS.map((c) =>
  c === 'id' || c === 'capi_whatsapp_config_id' ? `${c}::text AS ${c}` : c).join(', '));

export function requireConfig(): MetaAdsConfig {
  const config = metaAdsConfig();
  if (!config) throw new MetaAdsError('meta_ads_not_enabled');
  return config;
}

export function requireAdmin(actor: MetaAdsActor): void {
  if (!hasMinRole(actor.role, 'admin')) throw new MetaAdsError('forbidden');
}

/** Writes and token reads run as the worker, scoped to the actor's workspace. */
export const asWorker = <T>(actor: MetaAdsActor, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: actor.accountId, userId: actor.userId, role: 'owner' }, work, getWorkerPrisma());

/** Maps a failed Graph call to a fixed code; only Meta's code[:subcode] is ever logged. */
export async function meta<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    console.error('[meta-ads] Graph call failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  return e.code === '23505' || e.meta?.code === '23505' || (typeof e.message === 'string' && e.message.includes('23505'));
}

export const audit = (tx: TenantTransaction, actor: MetaAdsActor, action: string, resourceId: string, metadata: Record<string, unknown>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,${action},${resourceId},${JSON.stringify(metadata)}::jsonb)`;

/** The workspace's live logins, oldest first; one that is still being connected comes last. */
const liveRowsTx = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<MetaAdConnectionRow[]>`SELECT ${PUBLIC_SELECT} FROM meta_ad_connections
    WHERE account_id=${accountId}::uuid AND status<>'disconnected' ORDER BY status='pending', created_at, id`;

/** The workspace's live logins (pending, active or token_invalid), read as the member's app role. The first is the workspace's connection. */
export async function listConnections(actor: MetaAdsActor): Promise<MetaAdConnectionDto[]> {
  return (await withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role },
    (tx) => liveRowsTx(tx, actor.accountId))).map(toDto);
}

/**
 * The login an admin action is for: the named one, or the only one there is. With several and no name it is refused, never
 * guessed. One that was never finished connecting does not count beside a connected one.
 */
export function pickLogin<T extends { id: string; status: string }>(live: T[], connectionId: string | null): T | null {
  if (connectionId) return live.find((row) => row.id === connectionId) ?? null;
  const connected = live.filter((row) => row.status !== 'pending');
  if (connected.length > 1) throw new MetaAdsError('invalid_request');
  return connected[0] ?? live[0] ?? null;
}

/** One connect (or change of the daily limit) at a time per workspace, until the transaction ends: "one login" and "one pending" hold without an index. Before any row lock. */
export const lockLoginsTx = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`meta-login:${accountId}`}, 0))`;

/** The workspace holding this Page for lead forms, as a login's first or a further Page. Held until the transaction ends, so two connects of one Page are decided one after the other. */
export async function lockPageOwnerTx(tx: TenantTransaction, pageId: string): Promise<string | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`meta-lead-page:${pageId}`}, 0))`;
  const [held] = await tx.$queryRaw<{ owner: string | null }[]>`SELECT crm_page_owner_account(${pageId})::text AS owner`;
  return held?.owner ?? null;
}

async function pendingTx(tx: TenantTransaction, accountId: string): Promise<{ id: string; token: string; tokenEnc: string; scopes: string[] } | null> {
  const rows = await tx.$queryRaw<{ id: string; user_token_enc: string; scopes: string[] }[]>`
    SELECT id::text AS id, user_token_enc, scopes FROM meta_ad_connections
    WHERE account_id=${accountId}::uuid AND status='pending' LIMIT 1`;
  const row = rows[0];
  return row?.user_token_enc ? { id: row.id, token: decrypt(row.user_token_enc), tokenEnc: row.user_token_enc, scopes: row.scopes } : null;
}

/**
 * The live login of this Facebook user, or null. A login from before the user was stored is asked at Meta whose it is, once;
 * when Meta cannot say, it has to be connected again first, so one user never gets two logins.
 */
async function loginOfUser(actor: MetaAdsActor, config: MetaAdsConfig, userId: string): Promise<{ id: string; adAccountId: string | null; pageId: string | null } | null> {
  const rows = await asWorker(actor, (tx) => tx.$queryRaw<{
    id: string; meta_user_id: string | null; ad_account_id: string | null; page_id: string | null; user_token_enc: string;
  }[]>`SELECT id::text AS id, meta_user_id, ad_account_id, page_id, user_token_enc FROM meta_ad_connections
    WHERE account_id=${actor.accountId}::uuid AND status IN ('active','token_invalid') ORDER BY created_at, id`);
  for (const row of rows) {
    if (row.meta_user_id) continue;
    row.meta_user_id = row.user_token_enc ? await meta(() => getTokenUserId(config, decrypt(row.user_token_enc))) : null;
    const known = row.meta_user_id;
    if (!known) continue;
    await asWorker(actor, (tx) => tx.$executeRaw`UPDATE meta_ad_connections SET meta_user_id=${known}
      WHERE account_id=${actor.accountId}::uuid AND id=${row.id}::uuid AND meta_user_id IS NULL`);
  }
  const own = rows.find((row) => row.meta_user_id === userId);
  if (own) return { id: own.id, adAccountId: own.ad_account_id, pageId: own.page_id };
  if (rows.some((row) => !row.meta_user_id)) throw new MetaAdsError('token_invalid');
  return null;
}

/** The same Facebook user signed in again: its login gets the new tokens and works on, with the same Pages and ad accounts. */
async function renewLogin(actor: MetaAdsActor, login: { id: string; adAccountId: string | null; pageId: string | null }, token: string,
  scopes: string[]): Promise<MetaAdConnectionDto> {
  const [adAccounts, pages] = await meta(() => Promise.all([listAdAccounts(token), listPages(token)]));
  const page = pages.find((p) => p.id === login.pageId);
  // The user lost the Page or the ad account: the stored login stays as it is.
  if (!page || !adAccounts.some((a) => a.id === login.adAccountId)) throw new MetaAdsError('invalid_choice');
  // A further Page the user lost keeps its row and shows Meta's error at its next sync.
  const further: { id: string; page: MetaPage }[] = [];
  const [row] = await asWorker(actor, async (tx) => {
    const rows = await tx.$queryRaw<MetaAdConnectionRow[]>`UPDATE meta_ad_connections SET status='active', user_token_enc=${encrypt(token)},
        page_token_enc=${encrypt(page.accessToken)}, scopes=${scopes}::text[], last_error_code=NULL, updated_at=now()
      WHERE account_id=${actor.accountId}::uuid AND id=${login.id}::uuid AND status IN ('active','token_invalid')
      RETURNING ${PUBLIC_SELECT}`;
    if (!rows[0]) return rows;
    for (const own of pages) {
      const [kept] = await tx.$queryRaw<{ id: string }[]>`UPDATE meta_ad_pages SET page_token_enc=${encrypt(own.accessToken)}, page_name=${own.name},
          last_error_code=NULL
        WHERE account_id=${actor.accountId}::uuid AND connection_id=${login.id}::uuid AND page_id=${own.id} RETURNING id::text AS id`;
      if (kept) further.push({ id: kept.id, page: own });
    }
    await audit(tx, actor, 'meta_ads.reconnect', login.id, { adAccountId: login.adAccountId, pageId: login.pageId });
    return rows;
  });
  if (!row) throw new MetaAdsError('not_connected');
  for (const own of further) await subscribeFurtherPage(actor, own.id, scopes, own.page);
  return toDto(await subscribeLeads(actor, row, scopes, page));
}

/**
 * Checks the login's token, makes it long-lived and stores (or refreshes) the workspace's pending connection. With several
 * logins on, a user who already has a live login renews that one: the answer is then 'active', with nothing left to choose.
 */
export async function startConnection(actor: MetaAdsActor, loginToken: string): Promise<MetaAdConnectionDto> {
  const config = requireConfig();
  requireAdmin(actor);
  if (typeof loginToken !== 'string' || !loginToken.trim() || loginToken.length > 4096) throw new MetaAdsError('invalid_request');
  const several = metaAdsMultiLoginEnabled();
  const connected = (rows: MetaAdConnectionRow[]) => rows.some((row) => row.status !== 'pending');
  if (!several && connected(await asWorker(actor, (tx) => liveRowsTx(tx, actor.accountId)))) throw new MetaAdsError('already_connected');
  const { accessToken, userId = null } = await meta(() => exchangeLoginToken(config, loginToken.trim()));
  const scopes = (await meta(() => getGrantedScopes(accessToken))).slice(0, 100);
  if (several) {
    if (!userId) throw new MetaAdsError('meta_error');
    const own = await loginOfUser(actor, config, userId);
    if (own) return renewLogin(actor, own, accessToken, scopes);
  }
  const tokenEnc = encrypt(accessToken);
  const rows = await asWorker(actor, async (tx) => {
    await lockLoginsTx(tx, actor.accountId);
    // A new connection takes a slot of the plan's integrations; refreshing the pending one does not.
    // Re-read here: the rows read before the Meta calls may have changed meanwhile.
    const live = await liveRowsTx(tx, actor.accountId);
    if (!several && connected(live)) return [];
    if (several && (await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections WHERE account_id=${actor.accountId}::uuid
      AND status IN ('active','token_invalid') AND meta_user_id=${userId} LIMIT 1`).length) return [];
    const pending = live.find((row) => row.status === 'pending');
    if (pending) return tx.$queryRaw<MetaAdConnectionRow[]>`UPDATE meta_ad_connections SET
      connected_by=${actor.userId}::uuid, user_token_enc=${tokenEnc}, scopes=${scopes}::text[], meta_user_id=${userId},
      page_token_enc='', business_id=NULL, ad_account_id=NULL, ad_account_name=NULL, ad_account_currency=NULL,
      page_id=NULL, page_name=NULL, last_error_code=NULL, updated_at=now()
      WHERE account_id=${actor.accountId}::uuid AND id=${pending.id}::uuid AND status='pending'
      RETURNING ${PUBLIC_SELECT}`;
    await requireIntegrationRoom(tx, actor.accountId);
    return tx.$queryRaw<MetaAdConnectionRow[]>`
      INSERT INTO meta_ad_connections(account_id, connected_by, status, user_token_enc, scopes, meta_user_id)
      VALUES(${actor.accountId}::uuid, ${actor.userId}::uuid, 'pending', ${tokenEnc}, ${scopes}::text[], ${userId})
      RETURNING ${PUBLIC_SELECT}`;
  }).catch((error) => {
    // The indexes: one pending login, one login per Facebook user, and while meta_ad_connections_one_live exists one login at all.
    if (isUniqueViolation(error)) return [];
    throw error;
  });
  if (!rows[0]) throw new MetaAdsError('already_connected');
  return toDto(rows[0]);
}

/** Ad accounts and Pages the pending connection's user can choose from. */
export async function listChoices(actor: MetaAdsActor): Promise<ConnectionChoices> {
  requireConfig();
  requireAdmin(actor);
  const pending = await asWorker(actor, (tx) => pendingTx(tx, actor.accountId));
  if (!pending) throw new MetaAdsError('not_connected');
  const [adAccounts, pages] = await meta(() => Promise.all([listAdAccounts(pending.token), listPages(pending.token)]));
  return {
    adAccounts: adAccounts.map((a) => ({ id: a.id, name: a.name, currency: a.currency })),
    pages: pages.map((p) => ({ id: p.id, name: p.name })),
  };
}

/** Completes the pending connection with the chosen ad account and Page. */
export async function finishConnection(actor: MetaAdsActor, input: { adAccountId: string; pageId: string }): Promise<MetaAdConnectionDto> {
  requireConfig();
  requireAdmin(actor);
  if (!META_ID.test(input.adAccountId) || !META_ID.test(input.pageId)) throw new MetaAdsError('invalid_choice');
  const pending = await asWorker(actor, (tx) => pendingTx(tx, actor.accountId));
  if (!pending) throw new MetaAdsError('not_connected');
  // Re-check the choice server side against what this token can actually see.
  const [adAccounts, pages] = await meta(() => Promise.all([listAdAccounts(pending.token), listPages(pending.token)]));
  const account = adAccounts.find((a) => a.id === input.adAccountId);
  const page = pages.find((p) => p.id === input.pageId);
  if (!account || !page) throw new MetaAdsError('invalid_choice');

  const owner = await getWorkerPrisma().$queryRaw<{ owner: string | null }[]>`
    SELECT crm_page_owner_account(${page.id})::text AS owner`;
  if (owner[0]?.owner && owner[0].owner !== actor.accountId) throw new MetaAdsError('page_in_use');

  let row: MetaAdConnectionRow | null;
  try {
    row = await asWorker(actor, async (tx) => {
      await lockLoginsTx(tx, actor.accountId);
      // Begun while several logins were on, and switched off since.
      if (!metaAdsMultiLoginEnabled() && (await liveRowsTx(tx, actor.accountId)).some((live) => live.id !== pending.id))
        throw new MetaAdsError('already_connected');
      // Another admin signed in, finished or disconnected during the Meta calls: one person's token never gets another one's Page token.
      const [same] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections
        WHERE account_id=${actor.accountId}::uuid AND id=${pending.id}::uuid AND status='pending' AND user_token_enc=${pending.tokenEnc} FOR UPDATE`;
      if (!same) throw new MetaAdsError('start_again');
      // Again under the lock: another login, of any workspace, may have taken the Page meanwhile.
      if (await lockPageOwnerTx(tx, page.id)) throw new MetaAdsError('page_in_use');
      // The daily budget cap is one number per currency (setBudgetCap). A further login takes over the number of its own
      // currency; while only other currencies have one it starts with none and budget_cap_needed: nothing new is spent
      // until it gets its own. The number also stays when the same ad account is connected again; with no other login,
      // another ad account starts without one.
      const currency = account.currency;
      const limits = await currencyLimitsTx(tx, actor.accountId);
      const taken = currency ? limits.find((l) => l.currency === currency)?.cap ?? null : null;
      const cap = Prisma.sql`COALESCE(${taken === null ? null : String(taken)}::bigint,
        CASE WHEN ${!limits.length}::boolean THEN max_daily_budget_minor END, (SELECT old.max_daily_budget_minor FROM meta_ad_connections old
          WHERE old.account_id=${actor.accountId}::uuid AND old.status='disconnected' AND old.ad_account_id=${account.id}
            AND old.ad_account_currency IS NOT DISTINCT FROM ${currency}::text
          ORDER BY old.disconnected_at DESC NULLS LAST LIMIT 1))`;
      const rows = await tx.$queryRaw<(MetaAdConnectionRow & { max_daily_budget_minor: bigint | null })[]>`UPDATE meta_ad_connections SET
          status='active', business_id=${account.businessId}, ad_account_id=${account.id}, ad_account_name=${account.name},
          ad_account_currency=${account.currency}, page_id=${page.id}, page_name=${page.name},
          page_token_enc=${encrypt(page.accessToken)}, connected_at=now(), last_error_code=NULL, updated_at=now(),
          max_daily_budget_minor=${cap}, budget_cap_needed=(${cap} IS NULL
            AND ${limits.some((l) => l.cap !== null || l.needed)}::boolean)
        WHERE account_id=${actor.accountId}::uuid AND id=${pending.id}::uuid AND status='pending'
        RETURNING ${PUBLIC_SELECT}, max_daily_budget_minor`;
      if (!rows[0]) return null;
      // The chosen ad account is the primary one; more can be added from Settings > Ads.
      await setPrimaryAdAccountTx(tx, actor.accountId, {
        connectionId: rows[0].id, adAccountId: account.id, name: account.name, currency: account.currency,
        businessId: account.businessId, userId: actor.userId,
      });
      await audit(tx, actor, 'meta_ads.connect', rows[0].id, {
        adAccountId: account.id, pageId: page.id,
        ...(rows[0].max_daily_budget_minor == null ? {} : { maxDailyBudget: Number(rows[0].max_daily_budget_minor) }),
      });
      return rows[0];
    });
  } catch (error) {
    // The partial unique index is the race backstop for the Page check above.
    if (isUniqueViolation(error)) throw new MetaAdsError('page_in_use');
    throw error;
  }
  if (!row) throw new MetaAdsError('start_again');

  return toDto(await subscribeLeads(actor, row, pending.scopes, page));
}

/**
 * Subscribing after the commit means a refused Page never gets a subscription. A failed subscribe keeps the connection (the
 * lead backfill still runs) and records Meta's code for the admin.
 */
async function subscribeLeads(actor: MetaAdsActor, row: MetaAdConnectionRow, scopes: string[], page: MetaPage): Promise<MetaAdConnectionRow> {
  if (missingScopes(scopes, 'leads').length) return row;
  const { subscribed, errorCode } = await subscribePageLeads(actor, page);
  const updated = await asWorker(actor, (tx) => tx.$queryRaw<MetaAdConnectionRow[]>`UPDATE meta_ad_connections SET
      page_subscribed_at=CASE WHEN ${subscribed} THEN now() ELSE page_subscribed_at END,
      last_error_code=${errorCode}, updated_at=now()
    WHERE account_id=${actor.accountId}::uuid AND id=${row.id}::uuid AND status='active'
    RETURNING ${PUBLIC_SELECT}`);
  return updated[0] ?? row;
}

async function subscribePageLeads(actor: MetaAdsActor, page: MetaPage): Promise<{ subscribed: boolean; errorCode: string | null }> {
  try {
    await subscribePageFor(actor.accountId, { pageId: page.id, pageToken: page.accessToken }, 'leads');
    return { subscribed: true, errorCode: null };
  } catch (error) {
    const errorCode = metaErrorCode(error);
    console.error('[meta-ads] Page leadgen subscribe failed', errorCode ?? 'unknown');
    return { subscribed: false, errorCode };
  }
}

/** subscribeLeads for a further Page (its meta_ad_pages row). */
export async function subscribeFurtherPage(actor: MetaAdsActor, id: string, scopes: string[], page: MetaPage): Promise<void> {
  if (missingScopes(scopes, 'leads').length) return;
  const { subscribed, errorCode } = await subscribePageLeads(actor, page);
  await asWorker(actor, (tx) => tx.$executeRaw`UPDATE meta_ad_pages SET
      subscribed_at=CASE WHEN ${subscribed} THEN now() ELSE subscribed_at END, last_error_code=${errorCode}
    WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid`);
}

/** Meta says this user may not manage the Page (any more), or the Page is gone: codes 10, 100 and 200 to 299. Trying again cannot help. */
const pageLost = (error: unknown) => error instanceof MetaApiError && error.code !== null && error.httpStatus < 500 && !isMetaThrottle(error)
  && (error.code === 10 || error.code === 100 || (error.code >= 200 && error.code < 300));

/** Gives up one Page's lead webhook; `endingId` is its row. A dead token or a Page the user lost is no reason to keep it, no answer from Meta is. */
export async function releaseLeads(actor: MetaAdsActor, pageId: string, tokenEnc: string, endingId: string): Promise<void> {
  try {
    await releasePageFor(actor.accountId, { pageId, pageToken: decrypt(tokenEnc) }, 'leads', endingId);
  } catch (error) {
    console.error('[meta-ads] Page unsubscribe failed', metaErrorCode(error) ?? 'unknown');
    if (!isMetaTokenInvalid(error) && !pageLost(error)) throw new MetaAdsError('revoke_failed');
  }
}

/**
 * Gives up the lead webhook of its Pages, clears the tokens and marks the connection
 * disconnected. If Meta cannot be reached the connection is kept and the admin
 * retries (502 revoke_failed); a Page given up before that is stored as such and not asked about again (its leads come with
 * the hourly sync while the login stays). A pending or token_invalid connection is
 * disconnected without a Meta call (that token cannot revoke anything).
 * Works while the feature is off or unconfigured, so an admin can always clear
 * the stored tokens: the Page unsubscribe is then skipped (the page webhook
 * ignores deliveries while disabled) and the audit records unsubscribeSkipped.
 * Returns null when there is nothing to disconnect. With several logins only the named one ends (pickLogin).
 */
export async function disconnect(actor: MetaAdsActor, connectionId: string | null = null): Promise<MetaAdConnectionDto | null> {
  requireAdmin(actor);
  const current = pickLogin(await asWorker(actor, (tx) => tx.$queryRaw<{
    id: string; status: MetaAdConnectionStatus; page_id: string | null; page_token_enc: string; page_subscribed_at: Date | null;
  }[]>`SELECT id::text AS id, status, page_id, page_token_enc, page_subscribed_at FROM meta_ad_connections
    WHERE account_id=${actor.accountId}::uuid AND status<>'disconnected' ORDER BY created_at, id`), connectionId);
  if (!current) return null;
  let unsubscribeSkipped = false;
  if (current.status === 'active') {
    const subscribed = await asWorker(actor, (tx) => tx.$queryRaw<{ id: string; page_id: string; page_token_enc: string }[]>`
      SELECT id::text AS id, page_id, page_token_enc FROM meta_ad_pages
      WHERE account_id=${actor.accountId}::uuid AND connection_id=${current.id}::uuid AND subscribed_at IS NOT NULL ORDER BY added_at, id`);
    if (current.page_subscribed_at && current.page_id && current.page_token_enc)
      subscribed.unshift({ id: current.id, page_id: current.page_id, page_token_enc: current.page_token_enc });
    if (!metaAdsConfig()) unsubscribeSkipped = subscribed.length > 0;
    else for (const page of subscribed) {
      await releaseLeads(actor, page.page_id, page.page_token_enc, page.id);
      await asWorker(actor, (tx) => page.id === current.id
        ? tx.$executeRaw`UPDATE meta_ad_connections SET page_subscribed_at=NULL, updated_at=now() WHERE account_id=${actor.accountId}::uuid AND id=${page.id}::uuid AND status='active'`
        : tx.$executeRaw`UPDATE meta_ad_pages SET subscribed_at=NULL WHERE account_id=${actor.accountId}::uuid AND id=${page.id}::uuid`);
    }
  }
  const row = await asWorker(actor, async (tx) => {
    await lockLoginsTx(tx, actor.accountId);
    // The trigger meta_ad_pages_end removes its further Pages with their tokens.
    const rows = await tx.$queryRaw<MetaAdConnectionRow[]>`UPDATE meta_ad_connections SET
        status='disconnected', user_token_enc='', page_token_enc='', meta_user_id=NULL, page_subscribed_at=NULL, capi_enabled=false,
        disconnected_at=now(), updated_at=now()
      WHERE account_id=${actor.accountId}::uuid AND id=${current.id}::uuid AND status<>'disconnected'
      RETURNING ${PUBLIC_SELECT}`;
    if (rows[0]) {
      await handOverPrimaryTx(tx, actor.accountId, rows[0].id);
      await clearLimitNeedTx(tx, actor.accountId);
      await audit(tx, actor, 'meta_ads.disconnect', rows[0].id,
        unsubscribeSkipped ? { previousStatus: current.status, unsubscribeSkipped: true } : { previousStatus: current.status });
    }
    return rows[0] ?? null;
  });
  return row ? toDto(row) : null;
}

export interface CapiSettingsInput {
  capiEnabled?: boolean;
  capiAutoPurchase?: boolean;
  capiAutoLead?: boolean;
  capiDealEvents?: boolean;
  capiWhatsappConfigId?: string | null;
}

/**
 * Updates the Conversions API settings of one active login (pickLogin). Enabling CAPI
 * needs a WhatsApp number of this workspace (its WABA owns the dataset) and the
 * whatsapp_business_manage_events grant. The dataset is looked up or created on
 * Meta outside any transaction, then stored with the settings in one write.
 */
export async function updateCapiSettings(actor: MetaAdsActor, input: CapiSettingsInput, connectionId: string | null = null): Promise<MetaAdConnectionDto> {
  requireConfig();
  requireAdmin(actor);
  const configId = input.capiWhatsappConfigId;
  if (configId !== undefined && configId !== null && !UUID.test(configId)) throw new MetaAdsError('invalid_number');

  const current = await asWorker(actor, async (tx) => {
    const row = pickLogin(await tx.$queryRaw<{
      id: string; status: MetaAdConnectionStatus; scopes: string[]; capi_enabled: boolean; capi_whatsapp_config_id: string | null;
      capi_dataset_id: string | null; capi_waba_id: string | null; user_token_enc: string;
    }[]>`SELECT id::text AS id, status, scopes, capi_enabled, capi_whatsapp_config_id::text AS capi_whatsapp_config_id,
        capi_dataset_id, capi_waba_id, user_token_enc
      FROM meta_ad_connections WHERE account_id=${actor.accountId}::uuid AND status<>'disconnected' ORDER BY created_at, id`, connectionId);
    if (!row) return null;
    const numberId = configId !== undefined ? configId : row.capi_whatsapp_config_id;
    const [number] = numberId ? await tx.$queryRaw<{ waba_id: string | null }[]>`
      SELECT waba_id FROM whatsapp_config WHERE account_id=${actor.accountId}::uuid AND id=${numberId}::uuid` : [];
    return { row, numberId, number: number ?? null };
  });
  if (!current) throw new MetaAdsError('not_connected');
  const { row, numberId, number } = current;
  if (row.status === 'token_invalid') throw new MetaAdsError('token_invalid');
  if (row.status !== 'active') throw new MetaAdsError('not_connected');
  if (numberId && !number) throw new MetaAdsError('invalid_number');

  const enabled = input.capiEnabled ?? row.capi_enabled;
  const numberWaba = number?.waba_id && META_ID.test(number.waba_id) ? number.waba_id : null;
  // A dataset belongs to one WABA: keep it only while the number stays on that WABA.
  let datasetId = numberWaba && numberWaba === row.capi_waba_id ? row.capi_dataset_id : null;
  let wabaId = datasetId ? row.capi_waba_id : null;
  if (enabled) {
    if (!numberId || !numberWaba) throw new MetaAdsError('invalid_number');
    if (missingScopes(row.scopes, 'capi').length) throw new MetaAdsError('missing_scope');
    if (!datasetId) {
      const token = row.user_token_enc ? decrypt(row.user_token_enc) : null;
      if (!token) throw new MetaAdsError('token_invalid');
      datasetId = await meta(() => getOrCreateDataset(numberWaba, token));
      wabaId = numberWaba;
    }
  }

  const updated = await asWorker(actor, async (tx) => {
    const rows = await tx.$queryRaw<MetaAdConnectionRow[]>`UPDATE meta_ad_connections SET
        capi_enabled=${enabled}, capi_auto_purchase=COALESCE(${input.capiAutoPurchase ?? null}::boolean, capi_auto_purchase),
        capi_auto_lead=COALESCE(${input.capiAutoLead ?? null}::boolean, capi_auto_lead),
        capi_deal_events=COALESCE(${input.capiDealEvents ?? null}::boolean, capi_deal_events),
        capi_whatsapp_config_id=${numberId ?? null}::uuid, capi_dataset_id=${datasetId}, capi_waba_id=${wabaId}, updated_at=now()
      WHERE account_id=${actor.accountId}::uuid AND id=${row.id}::uuid AND status='active'
      RETURNING ${PUBLIC_SELECT}`;
    if (rows[0]) {
      await audit(tx, actor, 'meta_ads.capi_update', rows[0].id, {
        capiEnabled: rows[0].capi_enabled, capiAutoPurchase: rows[0].capi_auto_purchase, capiAutoLead: rows[0].capi_auto_lead,
        capiDealEvents: rows[0].capi_deal_events, numberChanged: (numberId ?? null) !== row.capi_whatsapp_config_id,
      });
    }
    return rows[0] ?? null;
  });
  if (!updated) throw new MetaAdsError('not_connected');
  return toDto(updated);
}
