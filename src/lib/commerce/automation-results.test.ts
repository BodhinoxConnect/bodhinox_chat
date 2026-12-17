import { describe, expect, it } from 'vitest';
import { assembleResults, AUTOMATION_ORDER, automationResultsCsv, compareAutomationKeys, shopAutomationResultsEnabled,
  type AutomationFigure, type AutomationResultRow } from './automation-results';

const figure = (section: AutomationFigure['section'], key: string, n: number, a = '', b = '', minor = 0): AutomationFigure => ({ section, key, a, b, n, minor });
const rates = { marketing: [{ country: 'IN', currency: 'INR', volume: 100, cost: 80 }, { country: 'US', currency: 'INR', volume: 100, cost: 220 }] };
const base: AutomationResultRow = { key: 'winback', sent: 4, failed: 1, unclear: 0, orders: 2, revenue: [], recoveryRate: 0.5, spend: null, unpriced: 4 };

describe('shop automation results', () => {
  it('is on only for exactly "true"', () => {
    expect(shopAutomationResultsEnabled({ SHOP_AUTOMATION_RESULTS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', ' true', 'yes']) expect(shopAutomationResultsEnabled({ SHOP_AUTOMATION_RESULTS_ENABLED: value })).toBe(false);
  });

  it('keeps a fixed row order, with an unknown key last', () => {
    expect([...AUTOMATION_ORDER, 'zzz'].reverse().sort(compareAutomationKeys)).toEqual([...AUTOMATION_ORDER, 'zzz']);
    expect(new Set(AUTOMATION_ORDER).size).toBe(8 + 2 * (3 + 4));
  });

  it('builds the rates, keeps currencies apart and adds the rows up to the totals', () => {
    const { rows, totals } = assembleResults([
      figure('count', 'store:shopify:order_paid', 3, 'sent'),
      figure('count', 'winback', 2, 'failed'),
      figure('count', 'cart_reminder:1', 8, 'sent'), figure('count', 'cart_reminder:1', 1, 'unclear'),
      figure('won', 'cart_reminder:1', 2),
      figure('orders', 'cart_reminder:1', 1, 'USD', '', 999), figure('orders', 'cart_reminder:1', 2, 'INR', '', 30_000),
      figure('count', 'browse_reminder', 2, 'sent'), figure('won', 'browse_reminder', 1), figure('orders', 'browse_reminder', 1, 'INR', '', 500),
    ], {});
    expect(rows.map((r) => [r.key, r.orders, r.recoveryRate])).toEqual([
      ['cart_reminder:1', 3, 0.25], ['browse_reminder', 1, 0.5], ['winback', 0, null], ['store:shopify:order_paid', null, null]]);
    expect(rows[0].revenue).toEqual([{ currency: 'INR', minor: 30_000, orders: 2 }, { currency: 'USD', minor: 999, orders: 1 }]);
    expect(rows[3].revenue).toBeNull();
    expect(totals).toMatchObject({ sent: 13, failed: 2, unclear: 1, orders: 4, revenue: [{ currency: 'INR', minor: 30_500, orders: 3 }, { currency: 'USD', minor: 999, orders: 1 }] });
  });

  it('prices billable messages by country, else at the overall rate, and falls back from marketing_lite to marketing', () => {
    const spend = (figures: AutomationFigure[], by: Parameters<typeof assembleResults>[1] = rates) => {
      const { rows: [row], totals } = assembleResults([figure('count', 'winback', 10, 'sent'), ...figures], by);
      expect(totals.spend).toEqual(row.spend);
      return [row.spend, row.unpriced];
    };
    expect(spend([figure('billable', 'winback', 10, 'marketing', '9198')])).toEqual([[{ currency: 'INR', total: 8 }], 0]);
    expect(spend([figure('billable', 'winback', 5, 'marketing', '9198'), figure('billable', 'winback', 5, 'marketing', '4420')])).toEqual([[{ currency: 'INR', total: 11.5 }], 0]);
    expect(spend([figure('billable', 'winback', 10, 'marketing_lite', '9198')])).toEqual([[{ currency: 'INR', total: 8 }], 0]);
    expect(spend([figure('billable', 'winback', 10, 'marketing_lite', '9198')], { ...rates, marketing_lite: [{ country: 'IN', currency: 'INR', volume: 10, cost: 5 }] }))
      .toEqual([[{ currency: 'INR', total: 5 }], 0]);
    // Every message free: nothing to pay. No rates, or no billing known: not known, never 0.
    expect(spend([])).toEqual([[], 0]);
    expect(spend([figure('billable', 'winback', 4, 'marketing', '9198')], {})).toEqual([null, 4]);
    expect(spend([figure('unknown_cost', 'winback', 10)])).toEqual([null, 10]);
    expect(spend([figure('billable', 'winback', 5, 'marketing', '9198'), figure('unknown_cost', 'winback', 3)])).toEqual([[{ currency: 'INR', total: 4 }], 3]);
  });

  it('writes a CSV a spreadsheet can sum, with formulas defused', () => {
    const csv = automationResultsCsv({ rows: [
      { ...base, revenue: [{ currency: 'INR', minor: 12_345, orders: 1 }, { currency: 'JPY', minor: 500, orders: 1 }], spend: [{ currency: 'INR', total: 3.2 }], unpriced: 0 },
      { ...base, key: 'store:shopify:order_paid', orders: null, revenue: null, recoveryRate: null },
      ...['=x', '+x', '-x', '@x'].map((key) => ({ ...base, key, orders: 0, recoveryRate: 0, spend: [] })),
    ] });
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n').map((line) => line.replaceAll('"', ''));
    expect(lines).toEqual([
      'automation,currency,sent,failed,unclear,orders,revenue,recovery_rate_percent,estimated_message_cost,cost_currency,messages_without_cost',
      'winback,INR,4,1,0,1,123.45,50,3.2,INR,0',
      'winback,JPY,,,,1,500,,,,',
      'store:shopify:order_paid,,4,1,0,,,,,,4',
      ...['=x', '+x', '-x', '@x'].map((key) => `'${key},,4,1,0,0,,0,0,,4`),
    ]);
  });
});
