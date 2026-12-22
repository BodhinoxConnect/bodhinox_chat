import { cache } from 'react';
import { loadStandaloneLinkPage } from '@/lib/commerce/link-page';
import { loadPublicExtrasTx } from '@/lib/commerce/link-page-grid';
import { loadShopGate, loadShopOnly } from '@/lib/commerce/public-shop';

/** One shop read per request, shared by the layout, metadata and pages. */
export const getShop = cache((handle: string) => loadShopOnly(handle));

/** The shop or its lock screen (password / coming soon), once per request. */
export const getShopGate = cache((handle: string) => loadShopGate(handle));

/** fix-h: the link page shown without a shop, shared by its layout, metadata and page. Null while LINK_PAGE_V2_ENABLED is off. */
export const getStandaloneLinkPage = cache((handle: string) => loadStandaloneLinkPage(handle, loadPublicExtrasTx));
