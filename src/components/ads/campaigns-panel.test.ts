// A budget or cap opened for editing and saved untouched keeps its amount, whatever number format the region uses.
import { afterEach, expect, it, vi } from 'vitest';

import { parseMoney } from '@/lib/commerce/money';
import { formatMoney } from '@/lib/format/money';
import { enableRegionFormats, REGION_COOKIE } from '@/lib/format/region';
import { amountDraft } from './campaigns-panel';

let off = () => {};
afterEach(() => { off(); vi.unstubAllGlobals(); });

it.each([['de-DE', /1\.234,50/], ['fr-FR', /1\s234,50/], ['pt-BR', /1\.234,50/]])('round-trips amounts with %s active', (region, shown) => {
  vi.stubGlobal('document', { cookie: `${REGION_COOKIE}=${region}` });
  off = enableRegionFormats();
  expect(formatMoney(123450, 'EUR')).toMatch(shown); // the region really is on
  expect(amountDraft(50000, 'EUR')).toBe('500.00');
  expect(amountDraft(123450, 'EUR')).toBe('1234.50');
  for (const minor of [50000, 123450]) expect(parseMoney(amountDraft(minor, 'EUR'), 'EUR')).toBe(minor);
  expect(parseMoney(amountDraft(1500, 'JPY'), 'JPY')).toBe(1500);
});

it('starts empty without an amount or a currency', () => {
  expect([amountDraft(null, 'INR'), amountDraft(undefined, 'INR'), amountDraft(100, null)]).toEqual(['', '', '']);
});
