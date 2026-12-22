// A budget or cap opened for editing and saved untouched keeps its amount, whatever number format the region uses.
import { afterEach, expect, it, vi } from 'vitest';

import { formatMoney } from '@/lib/format/money';
import { parseMoneyInput } from '@/lib/format/money-input';
import { enableRegionFormats, REGION_COOKIE } from '@/lib/format/region';
import { amountDraft } from './campaigns-panel';

let off = () => {};
afterEach(() => { off(); vi.unstubAllGlobals(); });

it.each([['de-DE', /1\.234,50/], ['fr-FR', /1\s234,50/], ['pt-BR', /1\.234,50/]])('round-trips amounts with %s active', (region, shown) => {
  vi.stubGlobal('document', { cookie: `${REGION_COOKIE}=${region}` });
  off = enableRegionFormats();
  expect(formatMoney(123450, 'EUR')).toMatch(shown); // the region really is on
  expect(amountDraft(50000, 'EUR')).toBe('500,00');
  expect(amountDraft(123450, 'EUR')).toBe('1234,50');
  for (const minor of [50000, 123450]) expect(parseMoneyInput(amountDraft(minor, 'EUR'), 'EUR')).toBe(minor);
  expect(parseMoneyInput(amountDraft(1500, 'JPY'), 'JPY')).toBe(1500);
});

it('uses dot decimals with no region, and refuses a comma one', () => {
  expect(amountDraft(123450, 'EUR')).toBe('1234.50');
  expect(parseMoneyInput('1234.50', 'EUR')).toBe(123450);
  expect(() => parseMoneyInput('500,00', 'EUR')).toThrow();
});

it('starts empty without an amount or a currency', () => {
  expect([amountDraft(null, 'INR'), amountDraft(undefined, 'INR'), amountDraft(100, null)]).toEqual(['', '', '']);
});
