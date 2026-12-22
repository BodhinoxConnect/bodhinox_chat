// What a wrong address in a shop shows, inside the shop's own frame (the layout draws it). An unknown shop has no frame: the layout
// itself answers with the app's 404. Next gives this file no params, so the proxy sends the handle as a request header, and Next draws
// this element with every page of the shop, so it reads nothing the layout has not read unless the shop put sections here.

import { headers } from 'next/headers';
import { getTranslations } from 'next-intl/server';
import { getShopGate } from '@/components/shop-public/load';
import { PageSections } from '@/components/shop-public/page-sections';
import { screenWords } from '@/components/shop-public/screen-words';
import type { ShopT } from '@/components/shop-public/shop-link';
import { ShopMissingView } from '@/components/shop-public/shop-missing';
import { isShopHandleFormat } from '@/lib/commerce/public-shop';
import { themeImageUrl } from '@/lib/commerce/shop-images';

export default async function ShopNotFound() {
  const sent = (await headers()).get('x-shop-handle');
  const handle = isShopHandleFormat(sent) ? sent : null;
  const gate = handle ? await getShopGate(handle) : null;
  const sections = gate?.state === 'open' && gate.shop.missing;
  // With what the layout has read anyway: the owner's own words for this screen are among the shop's modules.
  const own = handle && gate?.state === 'open' ? screenWords(gate.shop.modules, 'missing_page', (ref) => themeImageUrl(handle, ref)) : null;
  const t = await getTranslations('ShopPublic') as unknown as ShopT;
  return (
    <>
      {handle && sections && <PageSections handle={handle} page="missing" above />}
      <ShopMissingView base={handle && `/s/${handle}`} t={t} own={own} />
      {handle && sections && <PageSections handle={handle} page="missing" />}
    </>
  );
}
