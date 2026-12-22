import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';

import { parseRange } from '@/lib/analytics/range';
import { MAX_ROWS, SOURCES, type MeasureId } from './catalogue';
import { salesSource } from './sales';
import type { SourceQuery } from './source';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const week = parseRange({ preset: '7d' }, 'Asia/Kolkata', new Date('2026-11-13T10:30:00Z'));
const calls: { text: string; values: unknown[] }[] = [];
let answer: Record<string, unknown>[] = [];
const tx = {
  $queryRaw: async (sql: Prisma.Sql) => {
    calls.push({ text: sql.text.replace(/\s+/g, ' '), values: sql.values });
    return answer;
  },
} as never;
const TOTAL = { total_net: BigInt(5000), total_orders: 3, total_buyers: 2, currency: 'INR', others: false };
const NO_ROW = { key: null, part: null, name: null, net: null, orders: null, buyers: null };
const ALL: MeasureId[] = ['sales.revenue', 'sales.orders', 'sales.average', 'sales.buyers'];

const run = (query: Partial<SourceQuery>) => salesSource.run({
  tx, accountId: ACCOUNT, role: 'agent', range: week, filters: {}, group: 'day', split: null, where: [], measures: ['sales.revenue'], ...query,
});
const last = () => calls[calls.length - 1];

beforeEach(() => {
  calls.length = 0;
  answer = [{ ...NO_ROW, ...TOTAL }];
});

describe('the paid orders read', () => {
  it('is the cohort and net merchandise of the Revenue card, in the workspace and the period', async () => {
    await run({});
    const { text, values } = last();
    expect(text).toMatch(/FROM orders o WHERE o\.account_id=\$\d+::uuid AND o\.paid_at >= \$\d+::timestamptz AND o\.paid_at < \$\d+::timestamptz/);
    expect(text).toContain("o.status IN ('paid','partially_shipped','dispatched','fulfilled','cancelled') AND NOT (o.source IN (");
    expect(text).toContain('c.merch - LEAST(c.refunded, c.merch) AS net');
    expect(values).toEqual(expect.arrayContaining([ACCOUNT, week.from.toISOString(), week.to.toISOString(), 'Asia/Kolkata']));
  });

  it('names the workspace for every table in every grouping and never reads who bought', async () => {
    const groups = SOURCES.sales.groups.filter((g) => g !== 'time') as SourceQuery['group'][];
    for (const group of [...groups, 'clock' as const]) {
      for (const split of [null, ...SOURCES.sales.splits.filter((s) => s !== group)]) {
        await run({ group, split });
        const { text, values } = last();
        const params = [...text.matchAll(/account_id=\$(\d+)::uuid/g)].map((m) => values[Number(m[1]) - 1]);
        expect(new Set(params)).toEqual(new Set([ACCOUNT]));
        for (const [, alias] of text.matchAll(
          /(?:FROM|JOIN) (?:orders|commerce_settings|order_items|shop_variants|shop_products|shop_referrals|ad_referrals|broadcast_recipients) (\w+)/g,
        )) expect(text).toContain(`${alias}.account_id=`);
        expect(text).not.toMatch(/phone|email|note|ctwa_clid|wa_message_id/);
      }
    }
  });
});

describe('groups', () => {
  it('keys time by the local paid time and never cuts it', async () => {
    await run({ group: 'week' });
    expect(last().text).toMatch(/to_char\(date_trunc\('week', \(p\.paid_at AT TIME ZONE \$\d+\)\), 'YYYY-MM-DD'\) AS key/);
    expect(last().values).not.toContain(MAX_ROWS + 1);
  });

  it('keeps the largest other groups by the first figure', async () => {
    await run({ group: 'orderSource', measures: ['sales.orders', 'sales.revenue'] });
    expect(last().text).toContain('p.source AS key');
    expect(last().text).toMatch(/count\(DISTINCT f\.id\) AS size FROM facts f GROUP BY f\.key ORDER BY size DESC, f\.key LIMIT \$\d+/);
    expect(last().values).toContain(MAX_ROWS + 1);
    await run({ group: 'orderSource', measures: ['sales.average'] });
    expect(last().text).toContain('sum(f.net) / count(DISTINCT f.id) AS size');
  });

  it('calls a buyer returning only for a paid order before the period starts', async () => {
    await run({ group: 'buyer' });
    const { text, values } = last();
    expect(text).toContain("CASE WHEN p.contact_id IS NULL THEN 'none' WHEN e.contact_id IS NOT NULL THEN 'returning' ELSE 'new' END AS key");
    const before = /SELECT DISTINCT o\.contact_id FROM orders o WHERE o\.account_id=\$\d+::uuid AND o\.paid_at < \$(\d+)::timestamptz AND o\.status IN/.exec(text);
    expect(values[Number(before?.[1]) - 1]).toBe(week.from.toISOString());
  });

  it('gives an order one marketing source: referral, then ad (28 days), then campaign (7 days)', async () => {
    await run({ group: 'marketing' });
    const { text, values } = last();
    expect(text).toContain("CASE WHEN r.order_id IS NOT NULL THEN 'referral' WHEN a.id IS NOT NULL THEN 'ad' WHEN m.id IS NOT NULL THEN 'campaign' ELSE 'none' END AS key");
    const ad = /x\.created_at <= p\.paid_at AND x\.created_at > p\.paid_at - make_interval\(days => \$(\d+)\)/.exec(text);
    const campaign = /b\.read_at\) <= p\.created_at AND COALESCE\(b\.delivered_at, b\.read_at\) > p\.created_at - make_interval\(days => \$(\d+)\)/.exec(text);
    expect(values[Number(ad?.[1]) - 1]).toBe(28);
    expect(values[Number(campaign?.[1]) - 1]).toBe(7);
    // Many clicks or messages never repeat an order.
    expect(text.match(/SELECT DISTINCT p\.id FROM paid p/g)).toHaveLength(2);
  });

  it('shares an order over its lines and keeps orders without lines', async () => {
    await run({ group: 'product' });
    const { text } = last();
    expect(text).toMatch(/FROM paid p LEFT JOIN order_items i ON i\.account_id=\$\d+::uuid AND i\.order_id=p\.id/);
    expect(text).toContain('p.net * p.weight / NULLIF(sum(p.weight) OVER (PARTITION BY p.id), 0)');
    expect(text).toContain("'n:' || COALESCE(p.line_name, p.sku), 'none') AS key");
    // The totals stay those of the orders.
    expect(text).toMatch(/totals AS \(SELECT [^)]+.*? FROM paid f\)/);
  });

  it('folds the spelling of a state and shows the most used one', async () => {
    await run({ group: 'state' });
    expect(last().text).toContain("COALESCE(lower(NULLIF(btrim(p.state), '')), 'none') AS key");
    expect(last().text).toContain('mode() WITHIN GROUP (ORDER BY f.name)');
  });

  it('reads the payment method as a fixed word', async () => {
    await run({ group: 'payment' });
    expect(last().text).toContain("CASE WHEN p.payment_method IN ('online','cod') THEN p.payment_method ELSE 'none' END AS key");
  });

  it('refuses a grouping or split it does not know', async () => {
    await expect(run({ group: 'channel' })).rejects.toThrow('Not a sales grouping');
    await expect(run({ split: 'product' })).rejects.toThrow('Not a sales grouping');
    expect(calls).toHaveLength(0);
  });
});

describe('split', () => {
  it('counts the parts from the very rows of their group, so they add up to it', async () => {
    answer = [
      { key: '2026-11-10', part: 'ad', name: null, net: BigInt(4000), orders: 2, buyers: 1, ...TOTAL },
      { key: '2026-11-10', part: 'none', name: null, net: BigInt(1000), orders: 1, buyers: 1, ...TOTAL },
    ];
    const result = await run({ split: 'marketing' });
    // One row per order carries both the group and exactly one part.
    expect(last().text).toMatch(/AS key, NULL::text AS name, CASE WHEN r\.order_id .* END AS part, p\.id, p\.contact_id, p\.net FROM paid p/);
    expect(last().text).toContain('FROM groups g JOIN facts f ON f.key=g.key GROUP BY g.key, g.name, f.part, g.size');
    expect(result.rows).toEqual([
      { key: '2026-11-10', part: 'ad', values: { 'sales.revenue': 4000 } },
      { key: '2026-11-10', part: 'none', values: { 'sales.revenue': 1000 } },
    ]);
    expect(result.totals).toEqual({ 'sales.revenue': 5000 });
  });

  it('picks the largest groups before cutting them into parts', async () => {
    await run({ group: 'product', split: 'payment' });
    const { text } = last();
    expect(text.indexOf('LIMIT $', text.indexOf('groups AS'))).toBeLessThan(text.indexOf('shown AS'));
  });
});

describe('the answer', () => {
  it('gives the asked figures, the average rounded half up', async () => {
    answer = [{ key: 'n:Soap', part: null, name: 'Soap', net: BigInt(2389), orders: 2, buyers: 1, ...TOTAL }];
    expect(await run({ group: 'product', measures: ALL })).toEqual({
      rows: [{ key: 'n:Soap', name: 'Soap', values: { 'sales.revenue': 2389, 'sales.orders': 2, 'sales.average': 1195, 'sales.buyers': 1 } }],
      totals: { 'sales.revenue': 5000, 'sales.orders': 3, 'sales.average': 1667, 'sales.buyers': 2 },
      currency: 'INR', otherCurrencies: false,
    });
  });

  it('is empty without orders, with no average', async () => {
    answer = [{ ...NO_ROW, total_net: null, total_orders: 0, total_buyers: 0, currency: null, others: false }];
    expect(await run({ measures: ALL })).toEqual({
      rows: [], totals: { 'sales.revenue': 0, 'sales.orders': 0, 'sales.average': null, 'sales.buyers': 0 }, currency: null, otherCurrencies: false,
    });
  });
});

describe('currency', () => {
  it("takes the store's currency when it sold, else the one with the most orders, and says others exist", async () => {
    answer = [{ ...NO_ROW, ...TOTAL, others: true }];
    expect(await run({})).toMatchObject({ currency: 'INR', otherCurrencies: true });
    expect(last().text).toMatch(/ORDER BY COALESCE\(c\.currency=\(SELECT s\.currency FROM commerce_settings s WHERE s\.account_id=\$\d+::uuid\), false\) DESC, count\(\*\) DESC, c\.currency LIMIT 1/);
    expect(last().text).toContain('WHERE c.currency=(SELECT currency FROM chosen)');
  });

  it('counts orders and buyers in every currency when no money is asked for', async () => {
    answer = [{ ...NO_ROW, ...TOTAL, others: true }];
    expect(await run({ measures: ['sales.orders', 'sales.buyers'] })).toMatchObject({ currency: null, otherCurrencies: false });
    expect(last().text).not.toContain('WHERE c.currency=(SELECT currency FROM chosen)');
  });
});
