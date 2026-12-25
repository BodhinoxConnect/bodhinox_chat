import { describe, expect, it } from 'vitest';
import { OrganiseError, parseLabels } from './organise';

const refused = (body: unknown) => {
  try { parseLabels(body); } catch (error) { return error instanceof OrganiseError ? [error.code, error.status] : error; }
  return 'accepted';
};

describe('parseLabels', () => {
  it('trims, collapses spaces, normalises and keeps the first of names that differ only in case', () => {
    expect(parseLabels({ labels: ['  Diwali   sale ', 'VIP', 'diwali SALE', 'Cafe\u0301'] })).toEqual(['Diwali sale', 'VIP', 'Caf\u00e9']);
    expect(parseLabels({ labels: [] })).toEqual([]);
    expect(parseLabels({ labels: ['x'.repeat(40)] })).toEqual(['x'.repeat(40)]);
  });

  it('refuses anything that is not a list of at most 10 names of 1 to 40 characters', () => {
    for (const body of [null, 'VIP', {}, { labels: 'VIP' }, { labels: [1] }, { labels: [''] }, { labels: ['   '] },
      { labels: ['x'.repeat(41)] }, { labels: Array.from({ length: 11 }, (_, i) => `L${i}`) }])
      expect(refused(body)).toEqual(['invalid_labels', 400]);
  });
});
