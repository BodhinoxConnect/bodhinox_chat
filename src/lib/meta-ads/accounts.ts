// The ad accounts a workspace reports on and manages (ads module, part D).
//
// One Facebook login (meta_ad_connections) can see several ad accounts. The
// one chosen when connecting is the primary; admins add more from the ones the
// same login can see, up to MAX_AD_ACCOUNTS. The worker syncs every linked ad
// account; reports and the campaign tree filter by one or show them all.
//
// Writes run as the worker after the route's session, CSRF and admin checks
// (members only read). Meta is called outside any transaction, and only to
// re-check that an added ad account is one this login can see.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { hasMinRole } from '@/lib/auth/roles';
import { decrypt } from '@/lib/whatsapp/encryption';
import { metaAdsConfig, metaAdsMultiLoginEnabled } from './config';
import { lockLoginsTx, MetaAdsError, pickLogin, type MetaAdsActor } from './connection';
import { isMetaThrottle, isMetaTokenInvalid, listAdAccounts as graphAdAccounts, metaErrorCode } from './graph';

export const MAX_AD_ACCOUNTS = 10;
const META_ID = /^\d{1,32}$/;

export interface LinkedAdAccount {
  adAccountId: string;
  name: string | null;
  currency: string | null;
  isPrimary: boolean;
  /** The login it came with; only while several logins are on or there are several. */
  connectionId?: string;
  insightsSyncedAt: string | null;
  lastErrorCode: string | null;
}

export interface AvailableAdAccount { adAccountId: string; name: string | null; currency: string | null }

const worker = <T>(actor: MetaAdsActor, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: actor.accountId, userId: actor.userId, role: 'owner' }, work, getWorkerPrisma());

/**
 * The ad account ids a connection syncs: its linked ones, primary first; the
 * connection's own ad account when none is linked yet (a row written before
 * the accounts table existed is backfilled by the migration, so this is a
 * safety net).
 */
export async function syncedAdAccountsTx(tx: TenantTransaction, accountId: string,
  connection: { id: string; adAccountId: string | null }): Promise<string[]> {
  const rows = await tx.$queryRaw<{ ad_account_id: string }[]>`SELECT ad_account_id FROM meta_ad_accounts
    WHERE account_id=${accountId}::uuid AND connection_id=${connection.id}::uuid
    ORDER BY is_primary DESC, added_at, ad_account_id`;
  const ids = rows.map((r) => r.ad_account_id).filter((id) => META_ID.test(id));
  if (ids.length) return ids;
  return connection.adAccountId && META_ID.test(connection.adAccountId) ? [connection.adAccountId] : [];
}

/**
 * The currency of a linked ad account; of the primary one while an object's ad account is not known yet. Null when
 * there is none. Every path that sends money to Meta checks it with moneyMatchesMeta (currency.ts).
 */
export async function adAccountCurrencyTx(tx: TenantTransaction, accountId: string, adAccountId: string | null): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ currency: string | null }[]>`SELECT currency FROM meta_ad_accounts
    WHERE account_id=${accountId}::uuid AND CASE WHEN ${adAccountId}::text IS NULL THEN is_primary ELSE ad_account_id=${adAccountId}::text END
    LIMIT 1`;
  return row?.currency ?? null;
}

/** A login's own daily limit as stored: the number and whether it still needs one. */
export interface LoginLimit { id: string; max_daily_budget_minor: bigint | null; budget_cap_needed: boolean }

/** The daily limit of one currency. `main`: a login's main ad account has it. `needed`: no number while the workspace has any. */
export interface CurrencyLimit { currency: string | null; cap: bigint | null; needed: boolean; main: boolean }

/**
 * The daily limit per currency of the live logins. The number of a login's main currency is stored with the login; one that
 * only further ad accounts have (listed while several logins are on) is stored with each of those.
 */
export const currencyLimitsTx = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<CurrencyLimit[]>`
  WITH live AS (SELECT id, ad_account_currency AS currency, max_daily_budget_minor AS cap, budget_cap_needed AS needed, created_at FROM meta_ad_connections
    WHERE account_id=${accountId}::uuid AND status IN ('active','token_invalid')),
  numbers AS (SELECT currency, min(cap) AS cap, bool_or(needed) AS needed, true AS main, min(created_at) AS since FROM live GROUP BY currency
    UNION ALL
    SELECT a.currency, min(a.max_daily_budget_minor), false, false, min(a.added_at) FROM meta_ad_accounts a JOIN live ON live.id=a.connection_id
      WHERE a.account_id=${accountId}::uuid AND ${metaAdsMultiLoginEnabled()}::boolean
        AND NOT EXISTS (SELECT 1 FROM live own WHERE own.currency IS NOT DISTINCT FROM a.currency) GROUP BY a.currency)
  SELECT currency, cap, main, (cap IS NULL AND bool_or(cap IS NOT NULL OR needed) OVER ()) AS needed FROM numbers ORDER BY main DESC, since, currency`;

/**
 * The daily limit for what this ad account spends. The number belongs to a currency (setBudgetCap), so it is the one of the
 * ad account's own currency, never the login's when that is another one; without a number for it while the workspace has any,
 * it is `needed` and nothing new may be spent. While several logins are off: the login's own number, as before.
 * Call it after the login's row is locked where a limit set at the same moment must not be missed.
 */
export async function spendLimitTx(tx: TenantTransaction, accountId: string, adAccountId: string | null, login: LoginLimit): Promise<{ cap: bigint | null; needed: boolean }> {
  if (!metaAdsMultiLoginEnabled()) return { cap: login.max_daily_budget_minor, needed: login.budget_cap_needed };
  const [spending] = await tx.$queryRaw<{ currency: string | null }[]>`
    SELECT CASE WHEN a.ad_account_id IS NULL THEN c.ad_account_currency ELSE a.currency END AS currency FROM meta_ad_connections c
      LEFT JOIN meta_ad_accounts a ON a.account_id=c.account_id AND a.ad_account_id=${adAccountId}::text
    WHERE c.account_id=${accountId}::uuid AND c.id=${login.id}::uuid`;
  const limits = await currencyLimitsTx(tx, accountId);
  const own = limits.find((l) => l.currency === (spending?.currency ?? null));
  return own ? { cap: own.cap, needed: own.needed } : { cap: null, needed: limits.some((l) => l.cap !== null || l.needed) };
}

/**
 * After a login or a further ad account went, under lockLoginsTx: when the last daily limit went with it, no currency waits
 * for one of its own any more. A limit that is left keeps every other currency waiting.
 */
export async function clearLimitNeedTx(tx: TenantTransaction, accountId: string): Promise<void> {
  if ((await currencyLimitsTx(tx, accountId)).some((l) => l.cap !== null)) return;
  await tx.$executeRaw`UPDATE meta_ad_connections SET budget_cap_needed=false, updated_at=now()
    WHERE account_id=${accountId}::uuid AND status<>'disconnected' AND budget_cap_needed`;
}

const liveConnections = (accountId: string) => Prisma.sql`SELECT id FROM meta_ad_connections
  WHERE account_id=${accountId}::uuid AND status<>'disconnected'`;

/**
 * Inside finishConnection's transaction: the chosen ad account becomes the
 * only primary, unless another live login already has the workspace's primary one: then that stays.
 * Rows of an earlier, ended connection go (a reconnect starts clean).
 * An ad account another live login holds is refused: it always belongs to one login.
 */
export async function setPrimaryAdAccountTx(tx: TenantTransaction, accountId: string, input: {
  connectionId: string; adAccountId: string; name: string | null; currency: string | null; businessId: string | null; userId: string;
}): Promise<void> {
  await tx.$executeRaw`DELETE FROM meta_ad_accounts WHERE account_id=${accountId}::uuid AND connection_id <> ${input.connectionId}::uuid
    AND connection_id NOT IN (${liveConnections(accountId)})`;
  const [other] = await tx.$queryRaw<{ ad_account_id: string }[]>`SELECT ad_account_id FROM meta_ad_accounts
    WHERE account_id=${accountId}::uuid AND is_primary AND connection_id <> ${input.connectionId}::uuid LIMIT 1`;
  if (!other) await tx.$executeRaw`UPDATE meta_ad_accounts SET is_primary=false
    WHERE account_id=${accountId}::uuid AND is_primary AND ad_account_id <> ${input.adAccountId}`;
  const linked = await tx.$executeRaw`INSERT INTO meta_ad_accounts(account_id, connection_id, ad_account_id, name, currency, business_id, is_primary, added_by)
    VALUES(${accountId}::uuid, ${input.connectionId}::uuid, ${input.adAccountId}, ${input.name}, ${input.currency},
      ${input.businessId}, ${!other}, ${input.userId}::uuid)
    ON CONFLICT (account_id, ad_account_id) DO UPDATE SET connection_id=EXCLUDED.connection_id, name=EXCLUDED.name,
      currency=EXCLUDED.currency, business_id=EXCLUDED.business_id, is_primary=EXCLUDED.is_primary,
      max_daily_budget_minor=CASE WHEN meta_ad_accounts.currency IS NOT DISTINCT FROM EXCLUDED.currency THEN meta_ad_accounts.max_daily_budget_minor END
      WHERE meta_ad_accounts.connection_id=EXCLUDED.connection_id`;
  if (!linked) throw new MetaAdsError('invalid_choice');
}

/** Inside disconnect's transaction: a workspace with another login keeps a primary ad account, the main one of the oldest login left. */
export async function handOverPrimaryTx(tx: TenantTransaction, accountId: string, endedId: string): Promise<void> {
  const [next] = await tx.$queryRaw<{ ad_account_id: string }[]>`SELECT a.ad_account_id FROM meta_ad_connections c
    JOIN meta_ad_accounts a ON a.account_id=c.account_id AND a.connection_id=c.id AND a.ad_account_id=c.ad_account_id
    WHERE c.account_id=${accountId}::uuid AND c.id <> ${endedId}::uuid AND c.status IN ('active','token_invalid')
    ORDER BY c.created_at, c.id LIMIT 1`;
  if (!next) return;
  const was = await tx.$executeRaw`UPDATE meta_ad_accounts SET is_primary=false
    WHERE account_id=${accountId}::uuid AND connection_id=${endedId}::uuid AND is_primary`;
  if (was) await tx.$executeRaw`UPDATE meta_ad_accounts SET is_primary=true
    WHERE account_id=${accountId}::uuid AND ad_account_id=${next.ad_account_id}`;
}

const dto = (r: {
  connection_id: string; ad_account_id: string; name: string | null; currency: string | null; is_primary: boolean;
  insights_synced_at: Date | null; last_error_code: string | null;
}, several: boolean): LinkedAdAccount => ({
  adAccountId: r.ad_account_id, name: r.name, currency: r.currency, isPrimary: r.is_primary,
  insightsSyncedAt: r.insights_synced_at?.toISOString() ?? null, lastErrorCode: r.last_error_code,
  ...(several ? { connectionId: r.connection_id } : {}),
});

/** The linked ad accounts of every live login, primary first. Any member; app-role read. */
export async function listLinkedAdAccounts(actor: MetaAdsActor): Promise<LinkedAdAccount[]> {
  return withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, async (tx) => {
    const rows = await tx.$queryRaw<Parameters<typeof dto>[0][]>`
      SELECT a.connection_id::text AS connection_id, a.ad_account_id, a.name, a.currency, a.is_primary, a.insights_synced_at, a.last_error_code
      FROM meta_ad_accounts a JOIN meta_ad_connections c ON c.account_id = a.account_id AND c.id = a.connection_id
      WHERE a.account_id=${actor.accountId}::uuid AND c.status IN ('active','token_invalid')
      ORDER BY a.is_primary DESC, a.added_at, a.ad_account_id`;
    const several = metaAdsMultiLoginEnabled() || new Set(rows.map((r) => r.connection_id)).size > 1;
    return rows.map((r) => dto(r, several));
  });
}

function requireAdmin(actor: MetaAdsActor): void {
  if (!metaAdsConfig()) throw new MetaAdsError('meta_ads_not_enabled');
  if (!hasMinRole(actor.role, 'admin')) throw new MetaAdsError('forbidden');
}

async function activeToken(actor: MetaAdsActor, connectionId: string | null): Promise<{ id: string; token: string }> {
  const row = pickLogin(await worker(actor, (tx) => tx.$queryRaw<{ id: string; status: string; user_token_enc: string }[]>`
    SELECT id::text AS id, status, user_token_enc FROM meta_ad_connections
    WHERE account_id=${actor.accountId}::uuid AND status<>'disconnected' ORDER BY created_at, id`), connectionId);
  if (!row) throw new MetaAdsError('not_connected');
  if (row.status === 'token_invalid') throw new MetaAdsError('token_invalid');
  if (row.status !== 'active' || !row.user_token_enc) throw new MetaAdsError('not_connected');
  return { id: row.id, token: decrypt(row.user_token_enc) };
}

async function seeAdAccounts(token: string) {
  try {
    return await graphAdAccounts(token);
  } catch (error) {
    console.error('[meta-ads] ad account list failed', metaErrorCode(error) ?? (error instanceof Error ? error.name : 'unknown'));
    if (isMetaTokenInvalid(error)) throw new MetaAdsError('token_invalid');
    if (isMetaThrottle(error)) throw new MetaAdsError('rate_limited');
    throw new MetaAdsError('meta_error');
  }
}

/** Ad accounts this login can see that no login has linked yet (admin). */
export async function listAvailableAdAccounts(actor: MetaAdsActor, connectionId: string | null = null): Promise<AvailableAdAccount[]> {
  requireAdmin(actor);
  const { token } = await activeToken(actor, connectionId);
  const [seen, linked] = await Promise.all([seeAdAccounts(token), listLinkedAdAccounts(actor)]);
  const have = new Set(linked.map((a) => a.adAccountId));
  return seen.filter((a) => !have.has(a.id)).map((a) => ({ adAccountId: a.id, name: a.name, currency: a.currency }));
}

const queueSyncsTx = (tx: TenantTransaction, accountId: string, key: string) => tx.$executeRaw`
  INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts) VALUES
    ('meta.insights_sync',${accountId}::uuid,'{"full":true}'::jsonb,${`meta-insights-account:${key}`},3),
    ('meta.ad_objects_sync',${accountId}::uuid,'{}'::jsonb,${`meta-ad-objects-account:${key}`},3)
  ON CONFLICT(dedupe_key) DO NOTHING`;

/** Links another ad account the login can see, then syncs it (admin). */
export async function addAdAccount(actor: MetaAdsActor, adAccountId: string, connectionId: string | null = null): Promise<LinkedAdAccount[]> {
  requireAdmin(actor);
  if (!META_ID.test(adAccountId)) throw new MetaAdsError('invalid_choice');
  const connection = await activeToken(actor, connectionId);
  const account = (await seeAdAccounts(connection.token)).find((a) => a.id === adAccountId);
  if (!account) throw new MetaAdsError('invalid_choice');
  await worker(actor, async (tx) => {
    // Locks the connection row: concurrent adds count the same rows.
    const live = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections
      WHERE account_id=${actor.accountId}::uuid AND id=${connection.id}::uuid AND status='active' FOR UPDATE`;
    if (!live[0]) throw new MetaAdsError('not_connected');
    const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM meta_ad_accounts
      WHERE account_id=${actor.accountId}::uuid AND connection_id=${connection.id}::uuid AND ad_account_id <> ${adAccountId}`;
    if (Number(n) >= MAX_AD_ACCOUNTS) throw new MetaAdsError('invalid_choice');
    // A login that ended no longer holds it.
    await tx.$executeRaw`DELETE FROM meta_ad_accounts WHERE account_id=${actor.accountId}::uuid AND ad_account_id=${adAccountId}
      AND connection_id NOT IN (${liveConnections(actor.accountId)})`;
    // The daily limit its currency has already: it must not go with another ad account.
    const cap = (await currencyLimitsTx(tx, actor.accountId)).find((l) => l.currency === account.currency)?.cap ?? null;
    const added = await tx.$executeRaw`INSERT INTO meta_ad_accounts(account_id, connection_id, ad_account_id, name, currency, business_id, added_by, max_daily_budget_minor)
      VALUES(${actor.accountId}::uuid, ${connection.id}::uuid, ${adAccountId}, ${account.name}, ${account.currency},
        ${account.businessId}, ${actor.userId}::uuid, ${cap === null ? null : String(cap)}::bigint)
      ON CONFLICT (account_id, ad_account_id) DO UPDATE SET name=EXCLUDED.name, currency=EXCLUDED.currency, max_daily_budget_minor=EXCLUDED.max_daily_budget_minor
        WHERE meta_ad_accounts.connection_id=EXCLUDED.connection_id`;
    // Another login of this workspace holds it: it stays there, with that login's token.
    if (!added) throw new MetaAdsError('invalid_choice');
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'meta_ads.ad_account_add',${connection.id},
        ${JSON.stringify({ adAccountId })}::jsonb)`;
    await queueSyncsTx(tx, actor.accountId, `${actor.accountId}:${adAccountId}:${Date.now()}`);
  });
  return listLinkedAdAccounts(actor);
}

/**
 * Unlinks a secondary ad account and drops what was synced for it (admin).
 * The primary stays, and so does the main one of each login: changing it means reconnecting. Changes already sent to
 * Meta stay in the history.
 */
export async function removeAdAccount(actor: MetaAdsActor, adAccountId: string): Promise<LinkedAdAccount[]> {
  requireAdmin(actor);
  if (!META_ID.test(adAccountId)) throw new MetaAdsError('invalid_choice');
  await worker(actor, async (tx) => {
    await lockLoginsTx(tx, actor.accountId);
    const [row] = await tx.$queryRaw<{ is_primary: boolean; connection_id: string }[]>`
      SELECT is_primary OR EXISTS (SELECT 1 FROM meta_ad_connections c WHERE c.account_id=meta_ad_accounts.account_id
          AND c.id=meta_ad_accounts.connection_id AND c.ad_account_id=meta_ad_accounts.ad_account_id AND c.status<>'disconnected') AS is_primary,
        connection_id::text AS connection_id FROM meta_ad_accounts
      WHERE account_id=${actor.accountId}::uuid AND ad_account_id=${adAccountId} FOR UPDATE`;
    if (!row) throw new MetaAdsError('not_found');
    if (row.is_primary) throw new MetaAdsError('invalid_choice');
    const scope = Prisma.sql`account_id=${actor.accountId}::uuid AND ad_account_id=${adAccountId}`;
    await tx.$executeRaw`DELETE FROM meta_ad_insights WHERE ${scope}`;
    await tx.$executeRaw`DELETE FROM meta_ad_insight_platforms WHERE ${scope}`;
    await tx.$executeRaw`DELETE FROM meta_ad_reach WHERE ${scope}`;
    await tx.$executeRaw`DELETE FROM meta_ad_objects WHERE ${scope}`;
    await tx.$executeRaw`DELETE FROM meta_ad_accounts WHERE ${scope}`;
    await clearLimitNeedTx(tx, actor.accountId);
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'meta_ads.ad_account_remove',${row.connection_id},
        ${JSON.stringify({ adAccountId })}::jsonb)`;
  });
  return listLinkedAdAccounts(actor);
}

/** A query's ad account filter: a linked id, or null for all. Throws for a malformed id. */
export function parseAdAccountFilter(value: string | null): string | null {
  if (value === null || value === '' || value === 'all') return null;
  if (!META_ID.test(value)) throw new MetaAdsError('invalid_request');
  return value;
}
