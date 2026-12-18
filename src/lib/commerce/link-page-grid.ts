/**
 * v2.4-e2 (LINK_PAGE_V2_ENABLED): the link page's Instagram post grid and its optional web form block.
 *
 * Staff: agents read the settings, admins save them (RLS and the route both check). A save may point a tile at one of the
 * page's current links or a published product; nothing else is accepted. Saving with the grid on queues one refresh in the
 * same transaction, before the answer.
 *
 * The grid is a cache the worker fills (job commerce.link_page_grid, every 6 hours per workspace and after a save): one
 * GET /{ig-user-id}/media, the first 12 posts that have an image and a link. The browser never calls Instagram. A
 * disconnected account or an invalid token is written as error_code and the old tiles stay, hidden by the public page
 * after GRID_STALE_HOURS (Instagram image addresses expire); a throttle or a Meta outage throws, so the job retries.
 * Choosing another account clears refreshed_at (a trigger in the migration), so the old account's posts are never shown
 * under the new one; a refresh that finishes after such a switch writes nothing. Without the plan's 'instagram' feature
 * the refresh calls nobody and the public page shows no grid. Logs carry the error category only.
 *
 * The web form block shows one of the workspace's v2.4-f web forms (WEB_FORMS_ENABLED) through f's own public form and
 * routes, so its rules hold: answers on the link page are anonymous and never create or change a contact.
 */
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { instagramConfig } from '@/lib/instagram/config';
import { asWorker, loadAccountSecretTx, readToken } from '@/lib/instagram/connection';
import { isMetaTokenInvalid, listMediaPage, onConnection, type InstagramMedia } from '@/lib/instagram/graph';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { linkPageV2Enabled } from './link-page-config';
import { GRID_MAX, GRID_STALE_HOURS, linkKey, MEDIA_ID, parseTargetKey, postKey, productKey } from './link-page-keys';
import { readLinkPageTx } from './link-page';
import { auditStoreChange, StoreError } from './store-settings';

export const LINK_PAGE_GRID_JOB = 'commerce.link_page_grid';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERMALINK = /^https:\/\/(www\.)?instagram\.com\//;
export type GridErrorCode = 'instagram_disconnected' | 'instagram_token_invalid';

export interface LinkPageGridTile { mediaId: string; previewUrl: string; permalink: string; takenAt: string | null; targetKey: string | null }
export interface LinkPageGridView {
  enabled: boolean;
  instagramAccountId: string | null;
  webFormId: string | null;
  accounts: { id: string; username: string | null }[];
  /** Live web forms (and the chosen one), or null while web forms are switched off. */
  forms: { id: string; name: string }[] | null;
  tiles: LinkPageGridTile[];
  refreshedAt: string | null;
  /** Refreshed more than GRID_STALE_HOURS ago: the public page hides the tiles. */
  stale: boolean;
  errorCode: GridErrorCode | null;
  /** What a tile may open besides its post. */
  choices: { links: { key: string; label: string }[]; products: { key: string; name: string }[] };
}

interface SettingsRow { enabled: boolean; instagram_account_id: string | null; web_form_id: string | null; refreshed_at: Date | null; error_code: GridErrorCode | null }

const readSettingsTx = async (tx: TenantTransaction, accountId: string): Promise<SettingsRow | null> =>
  (await tx.$queryRaw<SettingsRow[]>`SELECT enabled, instagram_account_id::text AS instagram_account_id, web_form_id::text AS web_form_id,
    refreshed_at, error_code FROM shop_link_page_grid_settings WHERE account_id=${accountId}::uuid`)[0] ?? null;

const liveProductsTx = (tx: TenantTransaction, accountId: string, ids?: string[]) => ids
  ? tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM shop_products p
      WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND shop_product_live(p.status, p.publish_at, p.hide_at)`
  : tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM shop_products p
      WHERE account_id=${accountId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at) ORDER BY name LIMIT 200`;

/** Which of these l-/p- keys still resolve: one of the page's current links, or a product on sale (as the redirect checks). */
async function validTargetsTx(tx: TenantTransaction, accountId: string, keys: string[]): Promise<Set<string>> {
  const page = await readLinkPageTx(tx, accountId);
  const links = new Set((page?.links ?? []).map((l) => linkKey(l.url)));
  const wanted = keys.flatMap((key) => (key.startsWith('p-') ? [key.slice(2)] : []));
  const live = new Set(wanted.length ? (await liveProductsTx(tx, accountId, wanted)).map((p) => productKey(p.id)) : []);
  return new Set(keys.filter((key) => (key.startsWith('l-') ? links.has(key) : live.has(key))));
}

const requireOn = () => { if (!linkPageV2Enabled()) throw new StoreError('not_found'); };

export function getLinkPageGrid(ctx: TenantContext): Promise<LinkPageGridView> {
  requireOn();
  return withTenant(ctx, async (tx) => {
    const s = await readSettingsTx(tx, ctx.accountId);
    const accounts = await tx.$queryRaw<{ id: string; username: string | null }[]>`SELECT id::text AS id, username FROM instagram_accounts
      WHERE account_id=${ctx.accountId}::uuid AND status <> 'disconnected' ORDER BY username NULLS LAST, id`;
    const forms = webFormsEnabled()
      ? await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id::text AS id, name FROM web_forms WHERE account_id=${ctx.accountId}::uuid
          AND (status='live' OR id=${s?.web_form_id ?? null}::uuid) ORDER BY name LIMIT 100`
      : null;
    const tiles = await tx.$queryRaw<{ media_id: string; preview_url: string; permalink: string; taken_at: Date | null; target_key: string | null }[]>`
      SELECT media_id, preview_url, permalink, taken_at, target_key FROM shop_link_page_grid WHERE account_id=${ctx.accountId}::uuid ORDER BY position, media_id`;
    const page = await readLinkPageTx(tx, ctx.accountId);
    const products = await liveProductsTx(tx, ctx.accountId);
    return {
      enabled: s?.enabled ?? false, instagramAccountId: s?.instagram_account_id ?? null, webFormId: s?.web_form_id ?? null,
      accounts, forms,
      tiles: tiles.map((t) => ({ mediaId: t.media_id, previewUrl: t.preview_url, permalink: t.permalink, takenAt: t.taken_at?.toISOString() ?? null, targetKey: t.target_key })),
      refreshedAt: s?.refreshed_at?.toISOString() ?? null, errorCode: s?.error_code ?? null,
      stale: !!s?.refreshed_at && Date.now() - s.refreshed_at.getTime() >= GRID_STALE_HOURS * 3_600_000,
      choices: {
        links: (page?.links ?? []).map((l) => ({ key: linkKey(l.url), label: l.label })),
        products: products.map((p) => ({ key: productKey(p.id), name: p.name })),
      },
    };
  });
}

export interface LinkPageGridInput {
  enabled: boolean;
  instagramAccountId: string | null;
  /** undefined keeps the stored choice. */
  webFormId?: string | null;
  /** mediaId -> an l- or p- key, or null for "open the post". */
  targets: Record<string, string | null>;
}

const invalid = (field: string) => new StoreError('invalid', { field });

/** The PUT body, checked for shape only (saveLinkPageGrid checks the keys against what the workspace has). */
export function parseLinkPageGrid(body: unknown): LinkPageGridInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('body');
  const b = body as Record<string, unknown>;
  if (typeof b.enabled !== 'boolean') throw invalid('enabled');
  const account = b.instagram_account_id ?? null;
  if (account !== null && (typeof account !== 'string' || !UUID.test(account))) throw invalid('instagram_account_id');
  const form = b.web_form_id;
  if (form !== undefined && form !== null && (typeof form !== 'string' || !UUID.test(form))) throw invalid('web_form_id');
  const raw = b.targets ?? {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('targets');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > GRID_MAX) throw invalid('targets');
  const targets: Record<string, string | null> = {};
  for (const [mediaId, key] of entries) {
    if (!MEDIA_ID.test(mediaId)) throw invalid('targets');
    if (key === null) { targets[mediaId] = null; continue; }
    const parsed = parseTargetKey(key);
    if (!parsed || (parsed.kind !== 'link' && parsed.kind !== 'product')) throw invalid(`targets.${mediaId}`);
    targets[mediaId] = key as string;
  }
  return {
    enabled: b.enabled, instagramAccountId: account === null ? null : (account as string).toLowerCase(),
    ...(form === undefined ? {} : { webFormId: form === null ? null : (form as string).toLowerCase() }), targets,
  };
}

export async function saveLinkPageGrid(staff: TenantContext & { userId: string }, input: LinkPageGridInput, now: number = Date.now()): Promise<LinkPageGridView> {
  requireOn();
  const { accountId } = staff;
  await withTenant(staff, async (tx) => {
    await requireFeature(tx, accountId, 'storefront');
    if (input.instagramAccountId) {
      const [account] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM instagram_accounts
        WHERE account_id=${accountId}::uuid AND id=${input.instagramAccountId}::uuid`;
      if (!account || account.status === 'disconnected') throw new StoreError('not_found');
      await requireFeature(tx, accountId, 'instagram');
    }
    if (input.webFormId) {
      if (!webFormsEnabled()) throw invalid('web_form_id');
      const [form] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM web_forms WHERE account_id=${accountId}::uuid AND id=${input.webFormId}::uuid`;
      if (!form) throw invalid('web_form_id');
    }
    const valid = await validTargetsTx(tx, accountId, Object.values(input.targets).flatMap((key) => (key ? [key] : [])));
    for (const [mediaId, key] of Object.entries(input.targets)) {
      if (key !== null && !valid.has(key)) throw invalid(`targets.${mediaId}`);
    }
    if (input.webFormId === undefined) {
      await tx.$executeRaw`INSERT INTO shop_link_page_grid_settings(account_id, enabled, instagram_account_id)
        VALUES (${accountId}::uuid, ${input.enabled}, ${input.instagramAccountId}::uuid)
        ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, instagram_account_id=EXCLUDED.instagram_account_id`;
    } else {
      await tx.$executeRaw`INSERT INTO shop_link_page_grid_settings(account_id, enabled, instagram_account_id, web_form_id)
        VALUES (${accountId}::uuid, ${input.enabled}, ${input.instagramAccountId}::uuid, ${input.webFormId}::uuid)
        ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, instagram_account_id=EXCLUDED.instagram_account_id, web_form_id=EXCLUDED.web_form_id`;
    }
    for (const [mediaId, key] of Object.entries(input.targets)) {
      await tx.$executeRaw`UPDATE shop_link_page_grid SET target_key=${key} WHERE account_id=${accountId}::uuid AND media_id=${mediaId}`;
    }
    if (input.enabled && input.instagramAccountId) {
      // Queued before the answer; one per workspace per minute however often the admin saves.
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
        VALUES(${LINK_PAGE_GRID_JOB},${accountId}::uuid,'{}'::jsonb,${`lpgrid-save:${accountId}:${Math.floor(now / 60_000)}`},3)
        ON CONFLICT(dedupe_key) DO NOTHING`;
    }
    // Counts only: no addresses, labels or form names.
    await auditStoreChange(tx, staff, 'commerce.link_page_grid_saved', accountId, {
      enabled: input.enabled, instagram: input.instagramAccountId !== null, targets: Object.keys(input.targets).length,
      ...(input.webFormId === undefined ? {} : { form: input.webFormId !== null }),
    });
  });
  return getLinkPageGrid(staff);
}

// ---------------------------------------------------------------------------
// The worker's refresh

/** The first GRID_MAX posts with an https image and an Instagram link, newest first as Meta lists them. */
export function selectGridTiles(media: InstagramMedia[]): { mediaId: string; previewUrl: string; permalink: string; takenAt: string | null }[] {
  return media.filter((m) => MEDIA_ID.test(m.id) && m.previewUrl && m.previewUrl.startsWith('https://') && m.previewUrl.length <= 2048
    && m.permalink && PERMALINK.test(m.permalink) && m.permalink.length <= 2048)
    .slice(0, GRID_MAX).map((m) => ({ mediaId: m.id, previewUrl: m.previewUrl!, permalink: m.permalink!, takenAt: m.timestamp }));
}

/** Only while the settings still name the account the refresh read (an admin may have switched it meanwhile). */
const setError = (accountId: string, instagramAccountId: string, code: GridErrorCode) => asWorker(accountId, (tx) =>
  tx.$executeRaw`UPDATE shop_link_page_grid_settings SET error_code=${code}
    WHERE account_id=${accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid`);

export type GridRefreshOutcome = 'off' | 'cleared' | 'no_feature' | 'superseded' | GridErrorCode | 'refreshed';

/** Job commerce.link_page_grid. Safe to repeat: the tiles are replaced, their targets kept for posts still shown. */
export async function refreshLinkPageGrid(accountId: string): Promise<GridRefreshOutcome> {
  if (!linkPageV2Enabled() || !instagramConfig()) return 'off';
  const settings = await asWorker(accountId, (tx) => readSettingsTx(tx, accountId));
  if (!settings?.enabled || !settings.instagram_account_id) {
    await asWorker(accountId, (tx) => tx.$executeRaw`DELETE FROM shop_link_page_grid WHERE account_id=${accountId}::uuid`);
    return 'cleared';
  }
  const igAccountId = settings.instagram_account_id;
  // The workspace lost Instagram on its plan: no call to Meta (the public page hides the grid too).
  if (!(await asWorker(accountId, (tx) => getEntitlements(tx, accountId))).features.instagram) return 'no_feature';
  const secret = await asWorker(accountId, (tx) => loadAccountSecretTx(tx, accountId, igAccountId));
  if (!secret || secret.status === 'disconnected') { await setError(accountId, igAccountId, 'instagram_disconnected'); return 'instagram_disconnected'; }
  const token = readToken(secret);
  if (!token) { await setError(accountId, igAccountId, 'instagram_token_invalid'); return 'instagram_token_invalid'; }
  let media: InstagramMedia[];
  try {
    media = (await onConnection(secret.connection_kind, () => listMediaPage(secret.ig_user_id, token))).media;
  } catch (error) {
    if (isMetaTokenInvalid(error)) { await setError(accountId, igAccountId, 'instagram_token_invalid'); return 'instagram_token_invalid'; }
    // Throttled or Meta down: the job retries. The category only, never Meta's text.
    console.warn('[link-page] grid refresh failed', { category: error instanceof Error ? error.name : 'Error' });
    throw error;
  }
  const tiles = selectGridTiles(media);
  return asWorker(accountId, async (tx): Promise<GridRefreshOutcome> => {
    // First, and it locks the row against a concurrent save: nothing is written once the admin chose another account.
    const marked = await tx.$executeRaw`UPDATE shop_link_page_grid_settings SET refreshed_at=now(), error_code=NULL
      WHERE account_id=${accountId}::uuid AND enabled AND instagram_account_id=${igAccountId}::uuid`;
    if (marked === 0) return 'superseded';
    for (const [position, t] of tiles.entries()) {
      await tx.$executeRaw`INSERT INTO shop_link_page_grid(account_id, media_id, position, preview_url, permalink, taken_at)
        VALUES (${accountId}::uuid, ${t.mediaId}, ${position}::smallint, ${t.previewUrl}, ${t.permalink}, ${t.takenAt}::timestamptz)
        ON CONFLICT (account_id, media_id) DO UPDATE SET position=EXCLUDED.position, preview_url=EXCLUDED.preview_url,
          permalink=EXCLUDED.permalink, taken_at=EXCLUDED.taken_at`;
    }
    const kept = tiles.map((t) => t.mediaId);
    await tx.$executeRaw`DELETE FROM shop_link_page_grid WHERE account_id=${accountId}::uuid AND NOT (media_id = ANY(${kept}::text[]))`;
    return 'refreshed';
  });
}

// ---------------------------------------------------------------------------
// The public page

export interface PublicGridTile { mediaId: string; previewUrl: string; key: string; external: boolean }
export interface PublicLinkPageExtras { grid: PublicGridTile[]; formKey: string | null }

/**
 * The grid (only when on, on a plan with Instagram, and refreshed within GRID_STALE_HOURS) and the live web form's key,
 * inside withPublicShop. A tile whose saved target no longer resolves (the link was changed or removed, the product is
 * off sale) opens its post instead, so it never leads to a 404.
 */
export async function loadPublicExtrasTx(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<PublicLinkPageExtras> {
  const s = await readSettingsTx(tx, accountId);
  if (!s) return { grid: [], formKey: null };
  const fresh = s.enabled && s.instagram_account_id !== null && s.refreshed_at !== null
    && now.getTime() - s.refreshed_at.getTime() < GRID_STALE_HOURS * 3_600_000
    && (await getEntitlements(tx, accountId)).features.instagram;
  const rows = fresh
    ? await tx.$queryRaw<{ media_id: string; preview_url: string; target_key: string | null }[]>`SELECT media_id, preview_url, target_key
        FROM shop_link_page_grid WHERE account_id=${accountId}::uuid ORDER BY position, media_id LIMIT ${GRID_MAX}`
    : [];
  const [form] = s.web_form_id && webFormsEnabled()
    ? await tx.$queryRaw<{ public_key: string }[]>`SELECT public_key FROM web_forms WHERE account_id=${accountId}::uuid AND id=${s.web_form_id}::uuid AND status='live'`
    : [];
  const valid = rows.some((r) => r.target_key) ? await validTargetsTx(tx, accountId, rows.flatMap((r) => (r.target_key ? [r.target_key] : []))) : new Set<string>();
  return {
    grid: rows.map((r) => {
      const target = r.target_key && valid.has(r.target_key) ? r.target_key : null;
      return { mediaId: r.media_id, previewUrl: r.preview_url, key: target ?? postKey(r.media_id), external: !target?.startsWith('p-') };
    }),
    formKey: form?.public_key ?? null,
  };
}
