import { describe, expect, it } from 'vitest';
import { popupOn, popupRules, popupSeen, scrolledPart, USUAL_POPUP } from './popup-rules';

describe('when the welcome popup shows', () => {
  it('is as it always was without settings', () => expect(popupRules({ delay: 5 })).toEqual(USUAL_POPUP));
  it('never where the buyer pays or signs in, whatever the pages', () => {
    for (const pages of ['all', 'home', 'shop'] as const) for (const page of ['/cart', '/checkout/abc', '/account', '/account/orders/']) expect(popupOn(pages, `/s/demo${page}`, '/s/demo'), page).toBe(false);
  });
  it('on the pages that were picked', () => {
    // On the shop's own address the home page is just "/".
    expect([popupOn('home', '/', '/s/demo'), popupOn('home', '/all', '/s/demo')]).toEqual([true, false]);
    const on = (pages: 'all' | 'home' | 'shop') => ['', '/', '/all', '/p/cart', '/c/x', '/collections/x', '/search', '/pages/about'].filter((page) => popupOn(pages, `/s/demo${page}`, '/s/demo'));
    expect(on('all')).toHaveLength(8);
    expect(on('home')).toEqual(['', '/']);
    expect(on('shop')).toEqual(['/all', '/p/cart', '/c/x', '/collections/x', '/search']);
  });
  it('as often as was picked; a visit before times were kept is long ago', () => {
    const now = 1_800_000_000_000, hour = 3_600_000;
    for (const often of ['once', 'visit', 'day', 'week'] as const) expect(popupSeen(often, null, now)).toBe(false);
    expect([popupSeen('once', '1', now), popupSeen('visit', '1', now), popupSeen('day', '1', now)]).toEqual([true, true, false]);
    expect([popupSeen('day', String(now - 23 * hour), now), popupSeen('day', String(now - 25 * hour), now)]).toEqual([true, false]);
    expect([popupSeen('week', String(now - 25 * hour), now), popupSeen('week', String(now - 169 * hour), now)]).toEqual([true, false]);
  });
  it('counts how much of the page was scrolled, and none of one that does not scroll', () => {
    expect(scrolledPart(400, 1800, 800)).toBe(40);
    expect(scrolledPart(0, 600, 800)).toBe(0);
  });
});
