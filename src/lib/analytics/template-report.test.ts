import { describe, expect, it } from 'vitest';
import { assembleTemplates, type TemplateReportRow } from './template-report';

const row = (part: TemplateReportRow['part'], extra: Partial<TemplateReportRow>): TemplateReportRow => ({
  part, name: 'promo', source: null, code: null, uncertain: false, billable: null, category: null, prefix: null,
  n: 0, delivered: 0, read: 0, replied: 0, clicked: 0, ...extra });
const charged = (prefix: string, n: number, category = 'marketing') => row('cost', { billable: true, category, prefix, n });
const card = (countryCode: string, currency: string, priceMinor: number) => ({ category: 'marketing' as const, countryCode, currency, priceMinor });
const one = (rows: TemplateReportRow[], cards: Parameters<typeof assembleTemplates>[2] = null) => assembleTemplates([{ id: 't', name: 'promo' }], rows, cards)[0];

describe('assembleTemplates', () => {
  it('adds the sources up to Sent and keeps Refused beside it', () => {
    const f = one([
      row('source', { source: 'team', n: 2, delivered: 2, read: 1 }), row('source', { source: 'campaign', n: 5, delivered: 3, clicked: 1 }),
      row('reason', { code: 131049, n: 1 }), row('reason', { n: 0 }), row('reason', { uncertain: true, n: 1 }),
      row('refused', { code: 131049, n: 4 }), row('refused', { code: 999999, n: 1 }),
      row('source', { name: 'other', source: 'team', n: 9 }),
    ]);
    expect(f).toMatchObject({ sent: 7, delivered: 5, read: 1, clicked: 1, failed: 2, refused: 5 });
    expect(f.sources).toEqual([{ source: 'campaign', sent: 5 }, { source: 'team', sent: 2 }]);
    expect(f.reasons).toEqual([
      { reason: 'marketing_limit', refused: 4, failed: 1 }, { reason: 'outcome_unclear', refused: 0, failed: 1 },
      { reason: 'unlisted_code', refused: 1, failed: 0 }, { reason: 'marketing_opt_out', refused: 0, failed: 0 }]);
    expect(f).not.toHaveProperty('cost');
  });

  it('never adds two currencies and never takes a missing price for zero', () => {
    const cards = [card('ZW', 'XTS', 50), card('ZM', 'XXX', 0.25), card('IN', 'XXX', 9), card('IN', 'INR', 2)];
    const { cost } = one([charged('2637', 2), charged('2609', 3, 'marketing_lite'), charged('9198', 1), charged('4479', 4), charged('', 1), charged('2637', 1, 'utility'),
      row('cost', { billable: false, n: 6 }), row('cost', { n: 5, delivered: 3 })], cards);
    expect(cost).toEqual({ amounts: [{ currency: 'INR', minor: 2 }, { currency: 'XTS', minor: 100 }, { currency: 'XXX', minor: 0.75 }],
      charged: 12, free: 6, unpriced: 6, unreported: 3 });
    expect(one([charged('2637', 2)], [])?.cost).toMatchObject({ amounts: [], charged: 2, unpriced: 2 });
    expect(one([charged('2637', 2)], [card('ZW', 'XTS', 0)])?.cost?.amounts).toEqual([{ currency: 'XTS', minor: 0 }]);
  });
});
