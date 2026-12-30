import { describe, expect, it } from 'vitest';
import { campaignPriceRefusalsEnabled, priceRefusal } from './price-refusals';

const ask = (code: number | null | undefined, noPhone: boolean, routeOpen: boolean, refusedBefore = false) => {
  const answer = priceRefusal(code, { noPhone, routeOpen, refusedBefore });
  return answer && [answer.pause, answer.code];
};

describe("Meta's answers about a maximum price (backlog 95)", () => {
  it('is on for exactly "true"', () => {
    expect(campaignPriceRefusalsEnabled({ CAMPAIGN_PRICE_REFUSALS_ENABLED: 'true' })).toBe(true);
    for (const value of ['', 'TRUE', '1', undefined]) expect(campaignPriceRefusalsEnabled({ CAMPAIGN_PRICE_REFUSALS_ENABLED: value })).toBe(false);
  });

  it('131061 pauses for everyone unless phone numbers take the marketing route now', () => {
    for (const noPhone of [true, false]) for (const before of [true, false]) expect(ask(131061, noPhone, false, before)).toEqual([true, -131061]);
    expect(ask(131061, true, true)).toEqual([false, -131062]);
    expect(ask(131061, true, true, true)).toEqual([false, -131062]);
    expect(ask(131061, false, true)).toEqual([false, -131061]);
    expect(ask(131061, false, true, true)).toEqual([true, -131061]);
  });

  it('the other three are always about one person, and no other code is touched', () => {
    for (const code of [131062, 131065, 131066]) for (const open of [true, false]) expect(ask(code, false, open, true)).toEqual([false, -code]);
    for (const code of [131048, 131049, 131026, 131063, 100, 0, -131061, null, undefined]) expect(ask(code, true, false)).toBeNull();
  });
});
