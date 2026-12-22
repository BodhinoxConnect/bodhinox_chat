/**
 * A visitor who opened a preview link (shop-preview-token.ts). The cookie is checked on every request: the seal, the link's row
 * and end, the plan feature and the suspension check. What it shows is read by the shop's own page loaders inside a transaction
 * marked with drawPreview(), never through the shop's data cache, so a draft cannot reach another visitor.
 */
import { cache } from 'react';
import { PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { AuthError } from '@/lib/auth/errors';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { previewCookieName, readPreviewToken } from './shop-preview-token';
import { readShopDocument, type ShopDocument } from './shop-sections';

export interface PreviewVisit { accountId: string; document: ShopDocument; expiresAt: string }

/** The draft a preview link shows now, or null: not our link, of another shop, taken back or past its end. */
export async function openPreview(handle: string, token: unknown, now = new Date()): Promise<PreviewVisit | null> {
  const ids = readPreviewToken(token);
  if (!ids) return null;
  const { accountId, linkId } = ids;
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [row] = await tx.$queryRaw<{ expires_at: Date; draft: unknown; template: string; theme: unknown; document: unknown }[]>`
        SELECT l.expires_at, CASE WHEN l.draft_id IS NULL THEN s.draft ELSE d.document END AS draft, s.template, s.theme, s.document
        FROM shop_preview_links l JOIN shop_storefronts s ON s.account_id=l.account_id AND s.handle=${handle}
        LEFT JOIN shop_theme_drafts d ON d.account_id=l.account_id AND d.id=l.draft_id
        WHERE l.account_id=${accountId}::uuid AND l.id=${linkId}::uuid AND l.expires_at > ${now}`;
      if (!row) return null;
      await requireFeature(tx, accountId, 'storefront');
      await requireSendingAllowed(tx, accountId);
      return { accountId, document: readShopDocument(row.draft, row), expiresAt: row.expires_at.toISOString() };
    }, getWorkerPrisma());
  } catch (error) {
    if (error instanceof PlanLimitError || (error instanceof AuthError && error.status === 403)) return null;
    throw error;
  }
}

/** The preview this browser has open of this shop. Once per request; without the cookie nothing is read. */
export const previewVisit = cache(async (handle: string): Promise<PreviewVisit | null> => {
  let token: string | undefined;
  try {
    const { cookies } = await import('next/headers');
    token = (await cookies()).get(previewCookieName(handle))?.value;
  } catch {
    return null; // outside a request (the worker, a test)
  }
  return token ? openPreview(handle, token) : null;
});

const drawn = new WeakMap<TenantTransaction, ShopDocument>();
/** Everything read in this transaction shows this draft in place of the live design. */
export const drawPreview = (tx: TenantTransaction, document: ShopDocument): void => { drawn.set(tx, document); };
export const previewIn = (tx: TenantTransaction): ShopDocument | undefined => drawn.get(tx);
