/** A store timestamp, or null. `utc`: WooCommerce's *_gmt fields are UTC without saying so. Pure. */
export function storeDate(value: unknown, utc = false): Date | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 40) return null;
  const at = new Date(utc && !/(Z|[+-]\d{2}:?\d{2})$/i.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** The earliest readable of these times as ISO text, never later than now (a store's clock may run ahead), or null. */
export function earliestStoreTime(...dates: (Date | null)[]): string | null {
  const known = dates.filter((d): d is Date => d !== null).map((d) => d.getTime());
  return known.length ? new Date(Math.min(...known, Date.now())).toISOString() : null;
}
