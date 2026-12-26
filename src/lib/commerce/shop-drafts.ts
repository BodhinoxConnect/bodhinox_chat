/**
 * The store builder's named drafts and preview links.
 *
 * shop_storefronts.draft stays the one draft the builder works on. A named draft (shop_theme_drafts) is a parked copy of it: the
 * owner saves the working draft under a name, and brings it back later. Neither touches the live shop. Agents read, admins
 * write (RLS says the same). A preview link shows the working draft or a named one until it ends; see shop-preview-token.ts.
 */
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { previewToken, previewUrl } from './shop-preview-token';
import { documentOf, lockForDraft, themeAudit, withTodaysSaved } from './shop-theme';
import { parseShopDocument, withoutRefused } from './shop-sections';
import { plainText, ShopThemeError } from './shop-templates';
import { isUuid, StoreError } from './store-settings';

export const DRAFTS_KEPT = 10;
export const PREVIEW_LINKS_KEPT = 10;
export const PREVIEW_LINK_DAYS = [1, 7, 30] as const;
export const DRAFT_NAME_LENGTH = 60;

export interface NamedDraft { id: string; name: string; updatedAt: string; createdBy: string | null }
export interface PreviewLink { id: string; label: string | null; draftId: string | null; draftName: string | null; expiresAt: string; createdAt: string; /** Admins only. */ url: string | null }
export interface DraftsView { drafts: NamedDraft[]; links: PreviewLink[] }

type Editor = TenantContext & { userId: string };

async function readDrafts(tx: TenantTransaction, ctx: TenantContext): Promise<DraftsView> {
  const drafts = await tx.$queryRaw<{ id: string; name: string; updated_at: Date; full_name: string | null }[]>`
    SELECT d.id::text AS id, d.name, d.updated_at, (SELECT p.full_name FROM profiles p WHERE p.user_id=d.created_by AND p.account_id=d.account_id LIMIT 1) AS full_name
    FROM shop_theme_drafts d WHERE d.account_id=${ctx.accountId}::uuid ORDER BY d.updated_at DESC, d.id LIMIT ${DRAFTS_KEPT}`;
  const links = await tx.$queryRaw<{ id: string; label: string | null; draft_id: string | null; name: string | null; expires_at: Date; created_at: Date; handle: string }[]>`
    SELECT l.id::text AS id, l.label, l.draft_id::text AS draft_id, d.name, l.expires_at, l.created_at, s.handle FROM shop_preview_links l
    JOIN shop_storefronts s ON s.account_id=l.account_id
    LEFT JOIN shop_theme_drafts d ON d.account_id=l.account_id AND d.id=l.draft_id
    WHERE l.account_id=${ctx.accountId}::uuid AND l.expires_at > now() ORDER BY l.created_at DESC, l.id LIMIT ${PREVIEW_LINKS_KEPT}`;
  const admin = ctx.role === 'admin' || ctx.role === 'owner';
  return {
    drafts: drafts.map((d) => ({ id: d.id, name: d.name, updatedAt: d.updated_at.toISOString(), createdBy: d.full_name })),
    links: links.map((l) => ({ id: l.id, label: l.label, draftId: l.draft_id, draftName: l.name, expiresAt: l.expires_at.toISOString(), createdAt: l.created_at.toISOString(),
      url: admin ? previewUrl(l.handle, previewToken(ctx.accountId, l.id)) : null })),
  };
}

export async function getDrafts(ctx: TenantContext): Promise<DraftsView> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    return readDrafts(tx, ctx);
  });
}

// ---------------------------------------------------------------------------
// Requests

type OnDraft = { expectedDraftVersion: number; account?: string };
export type DraftAction =
  | ({ action: 'save'; name: string; id?: string } & OnDraft)
  | ({ action: 'load'; id: string } & OnDraft)
  | { action: 'rename'; id: string; name: string }
  | { action: 'duplicate'; id: string; name: string }
  | { action: 'delete'; id: string }
  | { action: 'link'; draftId: string | null; days: (typeof PREVIEW_LINK_DAYS)[number]; label: string | null }
  | { action: 'unlink'; id: string }
  | { action: 'name_version'; number: number; name: string | null };

const invalid = (field: string): never => { throw new StoreError('invalid', { field }); };

/** A name of up to `max` letters, or null when there is none. */
export function optionalName(value: unknown, field: string, max = DRAFT_NAME_LENGTH): string | null {
  try {
    return plainText(value, max, field);
  } catch (error) {
    if (error instanceof ShopThemeError) return invalid(field);
    throw error;
  }
}
export const requiredName = (value: unknown, field = 'name'): string => optionalName(value, field) ?? invalid(field);
const idOf = (value: unknown, field = 'id'): string => (typeof value === 'string' && isUuid(value) ? value.toLowerCase() : invalid(field));

/** Which draft the builder saw, and of which shop (compared, never trusted: lockForDraft). */
export function parseOnDraft(b: Record<string, unknown>): OnDraft {
  if (!Number.isInteger(b.expectedDraftVersion) || (b.expectedDraftVersion as number) < 0) invalid('expectedDraftVersion');
  if (b.account !== undefined && (typeof b.account !== 'string' || !b.account)) invalid('account');
  return { expectedDraftVersion: b.expectedDraftVersion as number, ...(b.account !== undefined && { account: b.account as string }) };
}

export function parseDraftAction(body: unknown): DraftAction {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StoreError('invalid');
  const b = body as Record<string, unknown>;
  switch (b.action) {
    case 'save': return { action: 'save', name: requiredName(b.name), ...(b.id !== undefined && { id: idOf(b.id) }), ...parseOnDraft(b) };
    case 'load': return { action: 'load', id: idOf(b.id), ...parseOnDraft(b) };
    case 'rename': return { action: 'rename', id: idOf(b.id), name: requiredName(b.name) };
    case 'duplicate': return { action: 'duplicate', id: idOf(b.id), name: requiredName(b.name) };
    case 'delete': return { action: 'delete', id: idOf(b.id) };
    case 'link': {
      const days = PREVIEW_LINK_DAYS.find((d) => d === b.days) ?? invalid('days');
      return { action: 'link', draftId: b.draftId === null || b.draftId === undefined ? null : idOf(b.draftId, 'draftId'), days, label: optionalName(b.label, 'label') };
    }
    case 'unlink': return { action: 'unlink', id: idOf(b.id) };
    case 'name_version': {
      if (!Number.isInteger(b.number) || (b.number as number) < 1) invalid('number');
      return { action: 'name_version', number: b.number as number, name: optionalName(b.name, 'name') };
    }
    default: return invalid('action');
  }
}

// ---------------------------------------------------------------------------
// Changes

/** One change of the drafts at a time for a shop, so two requests cannot pass the limits together. */
async function lockShop(tx: TenantTransaction, accountId: string): Promise<void> {
  await requireFeature(tx, accountId, 'storefront');
  const [row] = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM shop_storefronts WHERE account_id=${accountId}::uuid FOR UPDATE`;
  if (!row) throw new StoreError('shop_not_set_up');
}

/** A stored copy in today's shape, or a refusal: nothing is stored that could not be published later. */
export function checkedDocument(stored: unknown) {
  try {
    return parseShopDocument(withoutRefused(stored));
  } catch (error) {
    if (error instanceof ShopThemeError) throw new StoreError('invalid', { field: error.field });
    throw error;
  }
}

export async function namedDraft(tx: TenantTransaction, accountId: string, id: string): Promise<{ name: string; document: unknown }> {
  const [row] = await tx.$queryRaw<{ name: string; document: unknown }[]>`
    SELECT name, document FROM shop_theme_drafts WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  if (!row) throw new StoreError('not_found');
  return row;
}

async function addDraft(tx: TenantTransaction, ctx: Editor, name: string, document: string): Promise<void> {
  const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM shop_theme_drafts WHERE account_id=${ctx.accountId}::uuid`;
  if (n >= DRAFTS_KEPT) throw new StoreError('draft_limit', { limit: DRAFTS_KEPT });
  await tx.$executeRaw`INSERT INTO shop_theme_drafts(account_id,name,document,created_by)
    VALUES(${ctx.accountId}::uuid,${name},${document}::jsonb,${ctx.userId}::uuid)`;
}

/** Runs one change (admins). `loaded`: the builder's working draft is another one now. */
export async function runDraftAction(ctx: Editor, input: DraftAction): Promise<DraftsView & { loaded: boolean }> {
  return withTenant(ctx, async (tx) => {
    const account = ctx.accountId;
    if (input.action === 'save' || input.action === 'load') {
      const row = await lockForDraft(tx, account, input);
      if (input.action === 'save') {
        const document = JSON.stringify(checkedDocument(documentOf(row)));
        if (input.id) {
          const changed = await tx.$executeRaw`UPDATE shop_theme_drafts SET name=${input.name}, document=${document}::jsonb
            WHERE account_id=${account}::uuid AND id=${input.id}::uuid`;
          if (!changed) throw new StoreError('not_found');
        } else await addDraft(tx, ctx, input.name, document);
      } else {
        const { document } = await namedDraft(tx, account, input.id);
        const doc = withTodaysSaved(checkedDocument(document), row);
        await tx.$executeRaw`UPDATE shop_storefronts SET draft=${JSON.stringify(doc)}::jsonb, draft_version=draft_version+1 WHERE account_id=${account}::uuid`;
        await themeAudit(tx, ctx, 'commerce.shop_draft_loaded', { draft_id: input.id });
      }
      return { ...await readDrafts(tx, ctx), loaded: input.action === 'load' };
    }
    await lockShop(tx, account);
    let changed = 1;
    if (input.action === 'rename') changed = await tx.$executeRaw`UPDATE shop_theme_drafts SET name=${input.name} WHERE account_id=${account}::uuid AND id=${input.id}::uuid`;
    else if (input.action === 'duplicate') await addDraft(tx, ctx, input.name, JSON.stringify((await namedDraft(tx, account, input.id)).document));
    else if (input.action === 'delete') {
      changed = await tx.$executeRaw`DELETE FROM shop_theme_drafts WHERE account_id=${account}::uuid AND id=${input.id}::uuid`;
      if (changed) await themeAudit(tx, ctx, 'commerce.shop_draft_deleted', { draft_id: input.id });
    } else if (input.action === 'name_version') {
      changed = await tx.$executeRaw`UPDATE shop_theme_versions SET name=${input.name} WHERE account_id=${account}::uuid AND number=${input.number}`;
    } else if (input.action === 'unlink') {
      changed = await tx.$executeRaw`DELETE FROM shop_preview_links WHERE account_id=${account}::uuid AND id=${input.id}::uuid`;
      if (changed) await themeAudit(tx, ctx, 'commerce.shop_preview_link_removed', { link_id: input.id });
    } else {
      if (input.draftId) await namedDraft(tx, account, input.draftId);
      await tx.$executeRaw`DELETE FROM shop_preview_links WHERE account_id=${account}::uuid AND expires_at <= now()`;
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM shop_preview_links WHERE account_id=${account}::uuid`;
      if (n >= PREVIEW_LINKS_KEPT) throw new StoreError('preview_link_limit', { limit: PREVIEW_LINKS_KEPT });
      const [link] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO shop_preview_links(account_id,draft_id,label,expires_at,created_by)
        VALUES(${account}::uuid,${input.draftId}::uuid,${input.label},now()+make_interval(days => ${input.days}::int),${ctx.userId}::uuid) RETURNING id::text AS id`;
      await themeAudit(tx, ctx, 'commerce.shop_preview_link_created', { link_id: link.id, days: input.days });
    }
    if (!changed) throw new StoreError('not_found');
    return { ...await readDrafts(tx, ctx), loaded: false };
  });
}
