import { notFound, permanentRedirect, redirect } from 'next/navigation';
import { withCampaign, type AddressQuery } from './shop-paths';
import { shopShownHere } from './shop-page-host';
import { resolveShopRedirect } from './shop-redirects';

/**
 * A shop page that has nothing to show: follow the admin's redirect for this path if there is one (Next answers 308 for a permanent rule
 * and 307 for a temporary one: the same meaning as 301/302 for a page request), otherwise the plain 404. `path` is relative to
 * /s/<handle>, e.g. "/p/<id>"; of `query` only the campaign words go along. A lookup failure is a plain 404, never an error page.
 */
export async function notFoundOrRedirect(handle: string, path: string, query: AddressQuery): Promise<never> {
  const hit = await shopShownHere(handle).then((shown) => (shown ? resolveShopRedirect(handle, path) : null)).catch(() => null);
  if (hit) {
    const to = withCampaign(hit.location, query);
    if (hit.permanent) permanentRedirect(to);
    redirect(to);
  }
  notFound();
}
