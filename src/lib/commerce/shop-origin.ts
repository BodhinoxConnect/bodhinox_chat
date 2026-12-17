/**
 * The origin check of the anonymous shop APIs (v1.4-f). On the app's address it is assertOrigin unchanged. On a shop's own address
 * the page must come from exactly that address: the app's origin, another shop's and a cross-site request are refused.
 */
import { assertOrigin } from '@/lib/auth/csrf';
import { ForbiddenError } from '@/lib/auth/errors';
import { customShopHost, shopDomainOrigin } from './shop-domain-config';

export function assertShopOrigin(request: Request): void {
  const host = customShopHost(request.headers);
  if (!host) return assertOrigin(request);
  if (request.headers.get('origin') !== shopDomainOrigin(host)) throw new ForbiddenError('Invalid request origin');
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') throw new ForbiddenError('Cross-site mutation denied');
}
