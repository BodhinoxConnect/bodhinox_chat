import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AnalyticsInputError } from '@/lib/analytics/queries';
import { buildCombined, combinedReportCsv, parseCombinedScope, type CombinedCampaign } from './combined-report';

const scope = (params: Record<string, string>) => parseCombinedScope(new URLSearchParams(params));
const campaign = (over: Partial<CombinedCampaign>): CombinedCampaign => ({
  id: randomUUID(), name: 'Diwali', templateName: 'promo', recipients: 10, sent: 8, delivered: 6, read: 4, replied: 2, clicked: 1, failed: 2, ...over,
});
const noone = { contacts: 0, delivered: 0, failed: 0 };

describe('parseCombinedScope', () => {
  it('takes up to 20 ids once each, or one template name', () => {
    const id = randomUUID();
    expect(scope({ ids: `${id},${id.toUpperCase()}` })).toEqual({ ids: [id] });
    const twenty = Array.from({ length: 20 }, () => randomUUID());
    expect(scope({ ids: twenty.join(',') })).toEqual({ ids: twenty });
    expect(scope({ template: 'promo' })).toEqual({ template: 'promo' });
  });

  it.each<[string, Record<string, string>]>([
    ['nothing', {}], ['both', { ids: randomUUID(), template: 'promo' }], ['no ids', { ids: '' }], ['a bad id', { ids: `${randomUUID()},x` }],
    ['21 ids', { ids: Array.from({ length: 21 }, () => randomUUID()).join(',') }], ['a very long list', { ids: 'a'.repeat(5000) }],
    ['an empty template', { template: ' ' }], ['a long template', { template: 'a'.repeat(513) }],
  ])('refuses %s', (_name, params) => {
    expect(() => scope(params)).toThrow(AnalyticsInputError);
  });
});

describe('buildCombined', () => {
  it('adds campaigns up and shares them out', () => {
    const report = buildCombined([campaign({}), campaign({ recipients: 10, sent: 2, delivered: 2, read: 1, replied: 0, clicked: 0, failed: 8 })], [], noone, false);
    expect(report.totals).toEqual({ recipients: 20, sent: 10, delivered: 8, read: 5, replied: 2, clicked: 1, failed: 10 });
    expect(report.rates).toEqual({ delivered: 0.8, read: 0.5, replied: 0.2, clicked: 0.1, failed: 0.5 });
  });

  it('has no rates without sends or recipients', () => {
    expect(buildCombined([], [], noone, false).rates).toEqual({ delivered: null, read: null, replied: null, clicked: null, failed: null });
  });

  it('merges reasons by code, uncertain ones as unclear, most first', () => {
    const { reasons } = buildCombined([], [
      { code: 131026, uncertain: false, count: 2 }, { code: 131049, uncertain: false, count: 5 },
      { code: null, uncertain: true, count: 3 }, { code: 131026, uncertain: false, count: 2 },
    ], noone, false);
    expect(reasons.map((r) => [r.code, r.reason, r.count])).toEqual([[131049, 'marketing_limit', 5], [131026, 'cannot_receive', 4], [null, 'outcome_unclear', 3]]);
  });
});

describe('our own skips', () => {
  it('have a reason but no code, on screen and in the CSV', () => {
    const report = buildCombined([], [{ code: -4701, uncertain: false, count: 2 }, { code: -4702, uncertain: false, count: 1 }], noone, false);
    expect(report.reasons.map((r) => [r.code, r.count])).toEqual([[null, 2], [null, 1]]);
    expect(new Set(report.reasons.map((r) => r.reason)).size).toBe(2);
    expect(combinedReportCsv(report)).not.toContain('-470');
  });
});

describe('combinedReportCsv', () => {
  it('is a BOM and CRLF table that neutralises formulas in campaign names', () => {
    const csv = combinedReportCsv(buildCombined(
      ['=1+1', '+x', '-x', '@x', 'a,"b"\nc'].map((name) => campaign({ name })), [{ code: 131026, uncertain: false, count: 2 }],
      { contacts: 9, delivered: 6, failed: 1 }, false));
    expect(csv.startsWith('\uFEFF"row","campaign_id"')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    for (const name of ["'=1+1", "'+x", "'-x", "'@x", 'a,""b""\nc']) expect(csv).toContain(`"${name}"`);
    const lines = csv.trimEnd().split('\r\n');
    const cells = lines[0].split(',').length;
    expect(lines.at(-1)).toBe('"reason","","","","","","","","","","2","131026","cannot_receive","recipient","never"');
    expect(lines.at(-2)).toBe('"unique","","","","9","","6","","","","1","","","",""');
    for (const line of lines.slice(-3)) expect(line.split(',')).toHaveLength(cells);
  });
});
