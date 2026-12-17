// Switch and limits of the shop spending figures on a contact (v1.4-h).

/** On only when CONTACT_SHOP_STATS_ENABLED is exactly 'true' (web only). */
export const contactShopStatsEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.CONTACT_SHOP_STATS_ENABLED === 'true';

/** Newest paid orders the figures cover; a contact with more gets `capped`. */
export const SHOP_STATS_MAX_ORDERS = 1000;
export const SHOP_STATS_TOP_CATEGORIES = 3;
