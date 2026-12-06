import { describe, expect, it } from 'vitest';
import { addonTerm, cancelMode, priceKey } from './add-ons-model';

const now = Date.parse('2026-12-04T00:00:00Z');
const future = '2026-12-31T00:00:00.000Z', past = '2026-12-01T00:00:00.000Z';

describe('add-ons card model', () => {
  it("prices recurring packs for the workspace's interval and AI packs per pack", () => {
    expect(priceKey({ recurring: true }, 'month')).toBe('perMonth');
    expect(priceKey({ recurring: true }, 'quarter')).toBe('perQuarter');
    expect(priceKey({ recurring: true }, 'year')).toBe('perYear');
    expect(priceKey({ recurring: false }, 'year')).toBe('perPack');
  });

  it('shows "Renews on" for a renewing add-on and "Ends on" for one that ends', () => {
    expect(addonTerm({ kind: 'extra_seats', status: 'active', renews: true, endsAt: future }, now)).toEqual({ term: 'renewsOn', date: future });
    expect(addonTerm({ kind: 'extra_seats', status: 'active', renews: false, endsAt: future }, now)).toEqual({ term: 'endsOn', date: future });
    expect(addonTerm({ kind: 'ai_messages', status: 'active', renews: false, endsAt: future }, now)).toEqual({ term: 'endsOn', date: future });
    expect(addonTerm({ kind: 'extra_seats', status: 'active', renews: true, endsAt: past }, now)).toBeNull();
    expect(addonTerm({ kind: 'extra_seats', status: 'pending', renews: true, endsAt: future }, now)).toBeNull();
  });

  it('cancels a renewing add-on at its period end, stops an AI pack now, and offers nothing for one already ending', () => {
    expect(cancelMode({ kind: 'extra_numbers', status: 'active', renews: true, endsAt: future }, now)).toBe('period_end');
    expect(cancelMode({ kind: 'extra_numbers', status: 'active', renews: false, endsAt: future }, now)).toBeNull();
    expect(cancelMode({ kind: 'ai_messages', status: 'active', renews: false, endsAt: future }, now)).toBe('now');
    expect(cancelMode({ kind: 'ai_messages', status: 'cancelled', renews: false, endsAt: future }, now)).toBeNull();
    expect(cancelMode({ kind: 'extra_numbers', status: 'active', renews: true, endsAt: past }, now)).toBeNull();
  });
});
