/**
 * No Bodhinox name on the shop (v1.4-g), behind SHOP_WHITE_LABEL_ENABLED: the switch and the one pure helper every shop and
 * order page uses. No database and no Node modules. Off = exactly as before.
 */
import { themeImageUrl } from './shop-images';
import { mediaIdOf, type ShopImageRef } from './shop-templates';

export const shopWhiteLabelEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.SHOP_WHITE_LABEL_ENABLED === 'true';

/** The tab icon of an unbranded shop without a usable logo: a plain shopping bag. */
export const SHOP_NEUTRAL_ICON = '/shop-icon.svg';

/** iconUrl is null when the page keeps its own icon (the name is shown). */
export interface ShopBranding { unbranded: boolean; iconUrl: string | null }

export const BRANDED: ShopBranding = { unbranded: false, iconUrl: null };

/** An order link that opens no shop (unknown, expired or revoked): its shop may hide the name, so nothing names Bodhinox. */
export const UNKNOWN_SHOP: ShopBranding = { unbranded: true, iconUrl: SHOP_NEUTRAL_ICON };

/**
 * What an unbranded page shows as its tab icon: the shop's logo from its own media library, else the plain icon. A logo given as
 * an outside address is never used. `logoPublic`: our media route serves the logo only of a published shop.
 */
export function shopBranding({ unbranded, handle, logo, logoPublic }: {
  unbranded: boolean; handle: string; logo: ShopImageRef | null; logoPublic: boolean;
}): ShopBranding {
  if (!unbranded) return BRANDED;
  return { unbranded: true, iconUrl: (logoPublic && mediaIdOf(logo) ? themeImageUrl(handle, logo) : null) ?? SHOP_NEUTRAL_ICON };
}
