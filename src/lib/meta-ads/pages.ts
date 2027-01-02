// The Facebook Pages of the connected logins (backlog 62): the first one a login was connected with (meta_ad_connections) and
// further ones of the same login (meta_ad_pages), each with its own token. A lead of any of them reaches this workspace.
//
// A Page belongs to one login of one workspace (lockPageOwnerTx). Writes run as the worker after the route's session, CSRF
// and admin checks; Meta is never called inside a transaction; no token leaves this module.
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { metaAdsConfig, metaAdsMultiLoginEnabled } from './config';
import {
  asWorker, audit, isUniqueViolation, loadActiveConnectionTx, lockPageOwnerTx, meta, MetaAdsError, pickLogin, releaseLeads, requireAdmin, requireConfig,
  subscribeFurtherPage, type MetaAdsActor,
} from './connection';
import { listPages } from './graph';

/** Further Pages per login, beside its first one. */
export const MAX_FURTHER_PAGES = 20;
const META_ID = /^\d{1,32}$/;

export interface LinkedPage {
  pageId: string;
  name: string | null;
  connectionId: string;
  /** The Page the login was connected with: it goes only with the login. */
  isFirst: boolean;
  /** Meta reports new leads of this Page at once; without it they come with the hourly sync. */
  subscribed: boolean;
  lastErrorCode: string | null;
  /** The country of its leads' phone numbers written without a country code; null = such a number makes no contact. */
  countryCode: string | null;
}

/** The Pages of every live login, a login's first one first. Any member; app-role read. */
export async function listLinkedPages(actor: MetaAdsActor): Promise<LinkedPage[]> {
  const rows = await withTenant({ accountId: actor.accountId, userId: actor.userId, role: actor.role }, (tx) => tx.$queryRaw<{
    page_id: string; page_name: string | null; connection_id: string; is_first: boolean; subscribed: boolean; last_error_code: string | null;
    country: string | null;
  }[]>`
    SELECT x.page_id, x.page_name, c.id::text AS connection_id, x.is_first, x.subscribed, x.last_error_code, x.country FROM meta_ad_connections c
    CROSS JOIN LATERAL (
      SELECT c.page_id, c.page_name, true AS is_first, c.page_subscribed_at IS NOT NULL AS subscribed, NULL::text AS last_error_code, NULL::timestamptz AS added_at, c.lead_country_code AS country
        WHERE c.page_id IS NOT NULL
      UNION ALL SELECT p.page_id, p.page_name, false, p.subscribed_at IS NOT NULL, p.last_error_code, p.added_at, p.lead_country_code FROM meta_ad_pages p
        WHERE p.account_id=c.account_id AND p.connection_id=c.id) x
    WHERE c.account_id=${actor.accountId}::uuid AND c.status IN ('active','token_invalid')
    ORDER BY c.created_at, c.id, x.is_first DESC, x.added_at, x.page_id`);
  return rows.map((r) => ({
    pageId: r.page_id, name: r.page_name, connectionId: r.connection_id, isFirst: r.is_first, subscribed: r.subscribed, lastErrorCode: r.last_error_code,
    countryCode: r.country,
  }));
}

/** The named login (or the only one) with its token. */
async function loginWithToken(actor: MetaAdsActor, connectionId: string | null): Promise<{ id: string; token: string; scopes: string[] }> {
  return asWorker(actor, async (tx) => {
    const login = pickLogin(await tx.$queryRaw<{ id: string; status: string }[]>`SELECT id::text AS id, status FROM meta_ad_connections
      WHERE account_id=${actor.accountId}::uuid AND status IN ('active','token_invalid') ORDER BY created_at, id`, connectionId);
    if (login?.status === 'token_invalid') throw new MetaAdsError('token_invalid');
    const conn = login && await loadActiveConnectionTx(tx, actor.accountId, { connectionId: login.id });
    if (!conn?.userToken) throw new MetaAdsError('not_connected');
    return { id: conn.id, token: conn.userToken, scopes: conn.scopes };
  });
}

/** The Pages this login manages that the workspace does not use yet (admin, a read at Meta). */
export async function listAvailablePages(actor: MetaAdsActor, connectionId: string | null = null): Promise<{ id: string; name: string | null }[]> {
  requireConfig();
  requireAdmin(actor);
  const login = await loginWithToken(actor, connectionId);
  const [seen, linked] = await Promise.all([meta(() => listPages(login.token)), listLinkedPages(actor)]);
  const have = new Set(linked.map((p) => p.pageId));
  return seen.filter((p) => !have.has(p.id)).map((p) => ({ id: p.id, name: p.name }));
}

/** Adds another Page the login manages, then asks Meta for its leads (admin). Only while several logins are on. */
export async function addPage(actor: MetaAdsActor, pageId: string, connectionId: string | null = null): Promise<LinkedPage[]> {
  requireConfig();
  requireAdmin(actor);
  if (!metaAdsMultiLoginEnabled()) throw new MetaAdsError('invalid_request');
  if (!META_ID.test(pageId)) throw new MetaAdsError('invalid_choice');
  const login = await loginWithToken(actor, connectionId);
  const page = (await meta(() => listPages(login.token))).find((p) => p.id === pageId);
  if (!page) throw new MetaAdsError('invalid_choice');
  const id = await asWorker(actor, async (tx) => {
    if (await lockPageOwnerTx(tx, page.id)) throw new MetaAdsError('page_in_use');
    // Locks the login: it cannot end meanwhile, and two adds count the same rows.
    const live = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections
      WHERE account_id=${actor.accountId}::uuid AND id=${login.id}::uuid AND status='active' FOR UPDATE`;
    if (!live[0]) throw new MetaAdsError('not_connected');
    const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM meta_ad_pages
      WHERE account_id=${actor.accountId}::uuid AND connection_id=${login.id}::uuid`;
    if (Number(n) >= MAX_FURTHER_PAGES) throw new MetaAdsError('limit_reached');
    const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO meta_ad_pages(account_id, connection_id, page_id, page_name, page_token_enc, added_by)
      VALUES(${actor.accountId}::uuid, ${login.id}::uuid, ${page.id}, ${page.name}, ${encrypt(page.accessToken)}, ${actor.userId}::uuid)
      RETURNING id::text AS id`;
    await audit(tx, actor, 'meta_ads.page_add', login.id, { pageId: page.id });
    return row.id;
  }).catch((error) => {
    if (isUniqueViolation(error)) throw new MetaAdsError('page_in_use');
    throw error;
  });
  await subscribeFurtherPage(actor, id, login.scopes, page);
  return listLinkedPages(actor);
}

/**
 * Takes one further Page away: only its own lead webhook ends, the login and its other Pages work on (admin). Its leads stay.
 * Also while the switch or the whole feature is off. A Page that is not there any more is fine.
 */
export async function removePage(actor: MetaAdsActor, pageId: string): Promise<LinkedPage[]> {
  requireAdmin(actor);
  if (!META_ID.test(pageId)) throw new MetaAdsError('invalid_choice');
  const [row] = await asWorker(actor, (tx) => tx.$queryRaw<{ id: string; page_token_enc: string; subscribed: boolean }[]>`
    SELECT id::text AS id, page_token_enc, subscribed_at IS NOT NULL AS subscribed FROM meta_ad_pages
    WHERE account_id=${actor.accountId}::uuid AND page_id=${pageId}`);
  if (row) {
    if (row.subscribed && metaAdsConfig()) await releaseLeads(actor, pageId, row.page_token_enc, row.id);
    await asWorker(actor, async (tx) => {
      const gone = await tx.$queryRaw<{ connection_id: string }[]>`DELETE FROM meta_ad_pages
        WHERE account_id=${actor.accountId}::uuid AND id=${row.id}::uuid RETURNING connection_id::text AS connection_id`;
      if (gone[0]) await audit(tx, actor, 'meta_ads.page_remove', gone[0].connection_id, { pageId });
    });
  } else if ((await listLinkedPages(actor)).some((p) => p.pageId === pageId)) throw new MetaAdsError('invalid_choice');
  return listLinkedPages(actor);
}

/**
 * Chooses the country for numbers without a country code in the leads of one Page, or none (admin). For leads that come from
 * now on; the worker reads it, whatever the switch says. Choosing one needs the switch, taking it away does not.
 */
export async function setPageCountry(actor: MetaAdsActor, pageId: string, countryCode: string | null): Promise<LinkedPage[]> {
  requireAdmin(actor);
  if (countryCode !== null && (!metaAdsMultiLoginEnabled() || !/^[1-9]\d{0,2}$/.test(countryCode))) throw new MetaAdsError('invalid_request');
  await asWorker(actor, async (tx) => {
    const first = await tx.$queryRaw<{ id: string }[]>`UPDATE meta_ad_connections SET lead_country_code=${countryCode}, updated_at=now()
      WHERE account_id=${actor.accountId}::uuid AND page_id=${pageId} AND status IN ('active','token_invalid') RETURNING id::text AS id`;
    const [row] = first.length ? first : await tx.$queryRaw<{ id: string }[]>`UPDATE meta_ad_pages SET lead_country_code=${countryCode}
      WHERE account_id=${actor.accountId}::uuid AND page_id=${pageId} RETURNING connection_id::text AS id`;
    if (!row) throw new MetaAdsError('not_found');
    await audit(tx, actor, 'meta_ads.page_country', row.id, { pageId, countryCode });
  });
  return listLinkedPages(actor);
}
