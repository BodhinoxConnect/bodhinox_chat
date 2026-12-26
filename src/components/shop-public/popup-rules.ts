/** When, where and how often the welcome popup shows (the module's settings), without any browser in it. */

export interface PopupRules {
  /** After `delay` seconds, after `scrollPart` percent of the page, or when the pointer leaves the page at its top. */
  when: 'time' | 'scroll' | 'leave';
  scrollPart: number;
  pages: 'all' | 'home' | 'shop';
  often: 'once' | 'visit' | 'day' | 'week';
}
export const USUAL_POPUP: PopupRules = { when: 'time', scrollPart: 40, pages: 'all', often: 'once' };

const pick = <T extends string>(value: unknown, usual: T, ...others: T[]): T => others.find((o) => o === value) ?? usual;
/** The rules of the module's settings; what is not set is as it always was. */
export const popupRules = (settings: Record<string, unknown>): PopupRules => ({
  when: pick(settings.when, 'time', 'scroll', 'leave'), scrollPart: typeof settings.scrollPart === 'number' ? settings.scrollPart : USUAL_POPUP.scrollPart,
  pages: pick(settings.pages, 'all', 'home', 'shop'), often: pick(settings.often, 'once', 'visit', 'day', 'week'),
});

/** Whether the popup may show at this address: never where the buyer pays or signs in. `base`: the shop's own ("/s/<handle>"). */
export function popupOn(pages: PopupRules['pages'], path: string, base: string): boolean {
  const rest = (path.startsWith(base) ? path.slice(base.length) : path).replace(/\/+$/, '');
  if (/^\/(cart|checkout|account)(\/|$)/.test(rest)) return false;
  return pages === 'all' || (pages === 'home' ? rest === '' : /^\/(all|c|p|collections|search)(\/|$)/.test(rest));
}

const DAY = 86_400_000;
/** Whether the visitor has seen it often enough. `stored`: when they last did, in milliseconds; "1" from before times were kept, which is long ago. */
export function popupSeen(often: PopupRules['often'], stored: string | null, now: number): boolean {
  if (!stored) return false;
  return often === 'once' || often === 'visit' || now - Number(stored) < (often === 'day' ? DAY : 7 * DAY);
}

/** How much of the page is above what can be seen, in percent. A page that does not scroll has none. */
export const scrolledPart = (top: number, page: number, seen: number): number => (page > seen ? (top / (page - seen)) * 100 : 0);
