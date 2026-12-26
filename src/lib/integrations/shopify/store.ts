import { requireIntegrationRoom } from '@/lib/billing/limits';
import { stopSourceFollowupsTx } from '@/lib/commerce/event-followups';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { tokenAccepted } from './admin-api';
import { shopifyConfig, shopifyExpiringTokensEnabled } from './config';
import { isShopDomain, requestExpiringToken, type ShopifyRenewal } from './oauth';
import { SHOPIFY_SETTINGS_PATH } from './settings-path';

/**
 * shopify_stores access. The app role can read only the non-secret columns
 * (column grants), so every app-role query names its columns. The tokens are
 * decrypted only in loadShopifyToken, through the worker role, for a
 * server-side Shopify call; never return or log them.
 */

export interface ShopifyStorePublic {
  id: string;
  shop_domain: string;
  scopes: string;
  installed_at: Date;
  uninstalled_at: Date | null;
  marketing_opt_in_only: boolean;
  /** Shopify refused to renew the access: an admin has to connect the store again. */
  reconnect_required_at: Date | null;
}

export class ShopifyStoreError extends Error {
  constructor(public readonly reason: 'connected_elsewhere' | 'not_connected') {
    super(reason === 'connected_elsewhere' ? 'This store is connected to another workspace' : 'No Shopify store is connected');
    this.name = 'ShopifyStoreError';
  }
}

/**
 * The workspace's store: the installed one, else the most recently installed
 * shop still awaiting Shopify's shop/redact; null when none. A workspace keeps
 * one row per shop it has connected (at most one installed). `tx` is an
 * app-role tenant transaction.
 */
export async function getShopifyStore(tx: TenantTransaction, accountId: string): Promise<ShopifyStorePublic | null> {
  const rows = await tx.$queryRaw<ShopifyStorePublic[]>`
    SELECT id,shop_domain,scopes,installed_at,uninstalled_at,marketing_opt_in_only,reconnect_required_at FROM shopify_stores WHERE account_id=${accountId}::uuid
    ORDER BY (uninstalled_at IS NULL) DESC, installed_at DESC, id LIMIT 1`;
  return rows[0] ?? null;
}

export interface ResolvedStore {
  account_id: string;
  store_id: string;
  active: boolean;
}

/** Workspaces holding `shop` (active install first). The one cross-tenant lookup, through a fixed definer function. */
export async function resolveShopifyStores(shop: string): Promise<ResolvedStore[]> {
  if (!isShopDomain(shop)) return [];
  return getWorkerPrisma().$queryRawUnsafe<ResolvedStore[]>('SELECT * FROM crm_resolve_shopify_store($1::text)', shop);
}

/**
 * Connects (or reconnects) the workspace's store after a verified OAuth
 * exchange. Admin only (RLS). Refuses a store installed in another workspace.
 * Connecting a different shop marks the previously installed shop's row
 * uninstalled (token cleared) but keeps it, so Shopify's customers/redact and
 * shop/redact for that shop still reach this workspace; the caller revokes the
 * old install on Shopify once this commits.
 */
export async function saveShopifyStore(
  tx: TenantTransaction,
  accountId: string,
  input: { shop: string; accessToken: string; scopes: string[]; renewal?: ShopifyRenewal | null },
): Promise<ShopifyStorePublic> {
  if (!isShopDomain(input.shop) || !input.accessToken) throw new Error('Invalid Shopify store');
  const owners = await resolveShopifyStores(input.shop);
  if (owners.some((o) => o.active && o.account_id !== accountId)) throw new ShopifyStoreError('connected_elsewhere');
  const tokenEnc = encrypt(input.accessToken);
  // Writing access_token_enc also clears what belonged to the old token (trigger shopify_stores_token_reset).
  const refreshEnc = input.renewal ? encrypt(input.renewal.refreshToken) : null;
  const accessUntil = input.renewal?.accessExpiresAt ?? null, refreshUntil = input.renewal?.refreshExpiresAt ?? null;
  const scopes = input.scopes.join(',').slice(0, 1000);
  await tx.$executeRaw`
    UPDATE shopify_stores SET uninstalled_at=now(), access_token_enc=NULL
    WHERE account_id=${accountId}::uuid AND shop_domain<>${input.shop} AND uninstalled_at IS NULL`;
  const updated = await tx.$executeRaw`
    UPDATE shopify_stores SET access_token_enc=${tokenEnc}, refresh_token_enc=${refreshEnc}, access_token_expires_at=${accessUntil},
      refresh_token_expires_at=${refreshUntil}, scopes=${scopes}, installed_at=now(), uninstalled_at=NULL
    WHERE account_id=${accountId}::uuid AND shop_domain=${input.shop}`;
  if (updated === 0) {
    // A new store takes a slot of the plan's integrations; replacing the installed shop frees its own first.
    await requireIntegrationRoom(tx, accountId);
    await tx.$executeRaw`
      INSERT INTO shopify_stores(account_id,shop_domain,access_token_enc,refresh_token_enc,access_token_expires_at,refresh_token_expires_at,scopes)
      VALUES(${accountId}::uuid,${input.shop},${tokenEnc},${refreshEnc},${accessUntil},${refreshUntil},${scopes})`;
  }
  const row = await getShopifyStore(tx, accountId);
  if (!row) throw new ShopifyStoreError('not_connected');
  return row;
}

/** Admin setting: marketing only to customers the store reports as subscribed. */
export async function setMarketingOptInOnly(tx: TenantTransaction, accountId: string, value: boolean): Promise<ShopifyStorePublic | null> {
  const store = await getShopifyStore(tx, accountId);
  if (!store) return null;
  await tx.$executeRaw`UPDATE shopify_stores SET marketing_opt_in_only=${value} WHERE account_id=${accountId}::uuid AND id=${store.id}::uuid`;
  return getShopifyStore(tx, accountId);
}

/** A usable token could not be had just now (Shopify gave no clear answer, or this service has no Shopify key). Nothing is lost: try later. */
export class ShopifyTokenUnavailableError extends Error {
  constructor() {
    super('Shopify access could not be renewed; try again');
    this.name = 'ShopifyTokenUnavailableError';
  }
}

/** Renew an access token this close to its end. */
const RENEW_MARGIN_MS = 5 * 60_000;

interface TokenRow {
  id: string;
  shop_domain: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  access_token_expires_at: Date | null;
  token_exchange_started_at: Date | null;
  reconnect_required_at: Date | null;
  installed_at: Date;
}
interface ShopAccess { shop: string; accessToken: string }

const readToken = async (tx: TenantTransaction, accountId: string): Promise<TokenRow | undefined> => (await tx.$queryRaw<TokenRow[]>`
  SELECT id::text AS id,shop_domain,access_token_enc,refresh_token_enc,access_token_expires_at,token_exchange_started_at,reconnect_required_at,installed_at
  FROM shopify_stores WHERE account_id=${accountId}::uuid AND uninstalled_at IS NULL`)[0];
const open = (row: TokenRow): ShopAccess => ({ shop: row.shop_domain, accessToken: decrypt(row.access_token_enc!) });

/** What the stored token needs before it can be used. An exchange that was started is finished whoever asks and whatever the switch says. */
function tokenStep(row: TokenRow, startExchange = false): 'use' | 'refresh' | 'exchange' {
  if (row.access_token_expires_at) return row.access_token_expires_at.getTime() > Date.now() + RENEW_MARGIN_MS ? 'use' : 'refresh';
  return row.token_exchange_started_at || startExchange ? 'exchange' : 'use';
}

/**
 * The active store's domain and a token Shopify accepts, or null when no store is connected or an admin has to connect it again.
 * Every reader of the stored token goes through here. Server only.
 *
 * A lasting token is returned as stored; `exchange` (the daily job, with SHOPIFY_EXPIRING_TOKENS_ENABLED) first swaps it for one that
 * expires. A token that expires is renewed shortly before its end, with the switch on or off. Throws ShopifyTokenUnavailableError for a
 * passing problem.
 */
export async function loadShopifyToken(
  accountId: string, deps: { exchange?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<ShopAccess | null> {
  const worker = <T>(op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());
  const row = await worker((tx) => readToken(tx, accountId));
  if (!row?.access_token_enc || row.reconnect_required_at) return null;
  const step = tokenStep(row, Boolean(deps.exchange && shopifyExpiringTokensEnabled() && shopifyConfig()));
  if (step === 'use') return open(row);
  let outcome: ShopAccess | null | 'unavailable';
  try {
    // Saved before the request: if we stop in between, the next caller knows that the lasting token may be dead and asks again.
    if (step === 'exchange') await worker(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
      await tx.$executeRaw`UPDATE shopify_stores SET token_exchange_started_at=now() WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid
        AND uninstalled_at IS NULL AND access_token_expires_at IS NULL AND token_exchange_started_at IS NULL`;
    });
    outcome = await worker(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
      await tx.$executeRaw`SELECT 1 FROM shopify_stores WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid FOR UPDATE`;
      return renewLocked(tx, accountId, await readToken(tx, accountId), deps.fetchImpl);
    });
  } catch (error) {
    // Another process holds the row for longer than we wait.
    if (/55P03|lock timeout/i.test(error instanceof Error ? error.message : '')) throw new ShopifyTokenUnavailableError();
    throw error;
  }
  if (outcome === 'unavailable') throw new ShopifyTokenUnavailableError();
  return outcome;
}

/**
 * Renews or exchanges the token of the row this transaction has locked. Shopify is asked while the row stays locked, the one place where
 * that is right: two renewals at once leave one side with a dead token, and the answer must be saved before anybody else reads the row. At
 * most two requests of 8 seconds each. Shopify gives a working pair again when a request is repeated (a renewal token works until its
 * successor is used, an exchange for seven days), so a crash before the commit loses nothing.
 */
async function renewLocked(tx: TenantTransaction, accountId: string, row: TokenRow | undefined, fetchImpl?: typeof fetch): Promise<ShopAccess | null | 'unavailable'> {
  if (!row?.access_token_enc || row.reconnect_required_at) return null;
  const step = tokenStep(row);
  if (step === 'use') return open(row);
  const stillValid = () => (row.access_token_expires_at && row.access_token_expires_at.getTime() > Date.now() + 60_000 ? open(row) : 'unavailable');
  const config = shopifyConfig();
  if (!config) {
    console.error('[shopify] access not renewed: SHOPIFY_API_KEY or SHOPIFY_API_SECRET is missing');
    return stillValid();
  }
  const sealed = step === 'refresh' ? row.refresh_token_enc : row.access_token_enc;
  if (!sealed) return requireReconnect(tx, accountId, row);
  const answer = await requestExpiringToken({ config, shop: row.shop_domain, kind: step, token: decrypt(sealed), fetchImpl });
  if (answer.kind === 'ok') {
    await tx.$executeRaw`
      UPDATE shopify_stores SET access_token_enc=${encrypt(answer.accessToken)}, refresh_token_enc=${encrypt(answer.renewal.refreshToken)},
        access_token_expires_at=${answer.renewal.accessExpiresAt}, refresh_token_expires_at=${answer.renewal.refreshExpiresAt}
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    return { shop: row.shop_domain, accessToken: answer.accessToken };
  }
  if (answer.kind === 'unclear') return stillValid();
  console.error(`[shopify] access renewal refused: ${step} ${answer.code}`);
  // Only invalid_grant is final. Any other refusal (a wrong key on this service, for example) says nothing about the store.
  if (step === 'refresh') return answer.code === 'invalid_grant' ? requireReconnect(tx, accountId, row) : stillValid();
  // The exchange was refused. The lasting token is lost only if the shop refuses it too.
  const accepted = await tokenAccepted({ ...open(row), fetchImpl });
  if (accepted) {
    await tx.$executeRaw`UPDATE shopify_stores SET token_exchange_started_at=NULL WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    return open(row);
  }
  return accepted === false && answer.code === 'invalid_subject_token' ? requireReconnect(tx, accountId, row) : 'unavailable';
}

/** The access is gone for good: the card asks to connect again and each admin is told once per install. */
async function requireReconnect(tx: TenantTransaction, accountId: string, row: TokenRow): Promise<null> {
  await tx.$executeRaw`UPDATE shopify_stores SET reconnect_required_at=now() WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
  const t = getT('Settings.shopify');
  await createNotification(tx, {
    accountId, userIds: await workspaceAdmins(tx, accountId), event: 'automation_notice', title: t('reconnectAlertTitle'), body: t('reconnectHelp'),
    link: SHOPIFY_SETTINGS_PATH, dedupeKey: `shopify-auth:${row.id}:${row.installed_at.getTime()}`,
  });
  return null;
}

/**
 * Marks the store uninstalled and stops its automations: clears the token,
 * switches every Shopify rule off and skips Shopify events and reminders still waiting to be
 * sent (an event whose outcome is unknown keeps its reconciliation reason).
 * `tx` must be a worker-role tenant transaction. `before` ignores an uninstall
 * reported for an older install (a late redelivery after a reinstall).
 * Returns false when there was no active install to stop.
 */
export async function stopShopifyStore(tx: TenantTransaction, accountId: string, opts: { before?: Date | null } = {}): Promise<boolean> {
  const before = opts.before && !Number.isNaN(opts.before.getTime()) ? opts.before : null;
  const stopped = await tx.$executeRaw`
    UPDATE shopify_stores SET uninstalled_at=now(), access_token_enc=NULL
    WHERE account_id=${accountId}::uuid AND uninstalled_at IS NULL AND (${before}::timestamptz IS NULL OR installed_at <= ${before}::timestamptz)`;
  if (stopped === 0) return false;
  await tx.$executeRaw`UPDATE commerce_event_rules SET enabled=false WHERE account_id=${accountId}::uuid AND source='shopify' AND enabled`;
  await tx.$executeRaw`
    UPDATE commerce_events SET status='skipped', reason='store_disconnected'
    WHERE account_id=${accountId}::uuid AND source='shopify' AND status='scheduled' AND reason IS NULL`;
  await stopSourceFollowupsTx(tx, accountId, 'shopify', 'store_disconnected');
  return true;
}
