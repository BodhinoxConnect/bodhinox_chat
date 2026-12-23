import { describe, expect, it } from 'vitest';
import { LABEL_COLORS } from '@/types';
import { ARCHIVE_EPOCH, filterByTab, labelColor } from './campaign-organise-ui';

describe('filterByTab', () => {
  class Recorder {
    calls: unknown[][] = [];
    private add(...call: unknown[]) { this.calls.push(call); return this; }
    eq(field: string, value: unknown) { return this.add('eq', field, value); }
    gt(field: string, value: unknown) { return this.add('gt', field, value); }
    is(field: string, value: null) { return this.add('is', field, value); }
  }
  const filters = (tab: string, organised: boolean) => filterByTab(new Recorder(), tab, organised).calls;

  it('filters by status alone while the feature is off', () => {
    expect(filters('all', false)).toEqual([]);
    expect(filters('sent', false)).toEqual([['eq', 'status', 'sent']]);
    expect(filters('archived', false)).toEqual([]);
  });

  it('leaves archived campaigns out of every tab but their own, which takes any status', () => {
    expect(filters('all', true)).toEqual([['is', 'archived_at', null]]);
    expect(filters('sent', true)).toEqual([['eq', 'status', 'sent'], ['is', 'archived_at', null]]);
    expect(filters('archived', true)).toEqual([['gt', 'archived_at', ARCHIVE_EPOCH]]);
  });
});

describe('labelColor', () => {
  it('is stable, ignores case and is always a palette colour', () => {
    for (const name of ['Diwali', 'VIP', 'दिवाली', '새해', 'x'.repeat(40), '']) {
      expect(LABEL_COLORS).toContain(labelColor(name));
      expect(labelColor(name)).toBe(labelColor(name));
      expect(labelColor(name.toUpperCase())).toBe(labelColor(name.toLowerCase()));
    }
  });

  it('does not give every name the same colour', () => {
    expect(new Set(['a', 'b', 'c', 'd', 'e'].map(labelColor)).size).toBeGreaterThan(1);
  });
});
