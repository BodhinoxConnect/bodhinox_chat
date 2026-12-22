import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

import { parseRange } from '@/lib/analytics/range';
import { attributedPaymentsSql, REVENUE_WINDOW_DAYS } from '@/lib/meta-ads/insights';
import { adsSource, attributedPaymentsAtSql } from './ads';
import { MAX_ROWS, SOURCES, type MeasureId } from './catalogue';
import type { SourceQuery } from './source';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-11-13T10:30:00Z');
const week = parseRange({ preset: '7d' }, 'Asia/Kolkata', NOW);
const calls: { text: string; values: unknown[] }[] = [];
let money: unknown[] = [];
let rows: unknown[] = [];
const tx = {
  $queryRaw: async (sql: Prisma.Sql) => {
    calls.push({ text: squash(sql.text), values: sql.values });
    return sql.text.includes('commerce_settings') ? money : rows;
  },
} as never;
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const last = () => calls[calls.length - 1];
const run = (measures: MeasureId[], group: SourceQuery['group'] = 'day') =>
  adsSource.run({ tx, accountId: ACCOUNT, role: 'agent', range: week, filters: {}, group, split: null, where: [], measures });
const row = (over: object) => ({
  key: null, total: false, name: null, spend: null, revenue: null, other: false,
  impressions: null, clicks: null, leads: null, paid_leads: null, chats: BigInt(0), ...over,
});
const inr = { currency: 'INR', kind: 'spend', amount: 500, store: false };

beforeEach(() => { calls.length = 0; money = [inr]; rows = [row({ total: true })]; });
afterEach(() => vi.unstubAllEnvs());

/** Every account_id placeholder carries this workspace, and nothing personal is read. */
function expectScoped() {
  for (const { text, values } of calls) {
    const params = [...text.matchAll(/account_id=\$(\d+)::uuid/g)].map((m) => Number(m[1]));
    expect(params.length).toBe([...text.matchAll(/\b(?:FROM|JOIN) (?:meta_ad_\w+|ad_referrals|orders|payment_links|commerce_settings)\b/g)].length);
    for (const n of params) expect(values[n - 1]).toBe(ACCOUNT);
    expect(text).not.toMatch(/phone|email|ctwa_clid|wa_message_id|headline|body/);
  }
}

describe('ad revenue', () => {
  it('is the attribution of the Ads pages, with the time of the payment added', () => {
    const at = (iso: string) => Prisma.sql`${iso}::timestamptz`;
    const theirs = attributedPaymentsSql(ACCOUNT, at('2026-11-01T00:00:00Z'), at('2026-11-08T00:00:00Z'));
    const ours = attributedPaymentsAtSql(ACCOUNT, at('2026-11-01T00:00:00Z'), at('2026-11-08T00:00:00Z'));
    expect(squash(ours.text).replace('pay.minor, pay.at FROM', 'pay.minor FROM')).toBe(squash(theirs.text));
    expect(ours.values).toEqual(theirs.values);
    expect(ours.values).toContain(REVENUE_WINDOW_DAYS);
  });
});

describe('ads source', () => {
  it('is available only with the switch the Ads pages use', () => {
    vi.stubEnv('META_ADS_ENABLED', '');
    expect(adsSource.available!({ tx, accountId: ACCOUNT })).toBe(false);
    vi.stubEnv('META_ADS_ENABLED', 'true');
    vi.stubEnv('META_APP_ID', '1');
    vi.stubEnv('META_APP_SECRET_PRIMARY', 'test');
    vi.stubEnv('META_ADS_LOGIN_CONFIG_ID', '2');
    expect(adsSource.available!({ tx, accountId: ACCOUNT })).toBe(true);
  });

  it('scopes every table to the workspace and binds the period', async () => {
    await run(['ads.return', 'ads.chats', 'ads.leads'], 'adCampaign');
    expect(calls).toHaveLength(2);
    expectScoped();
    expect(last().values).toEqual(expect.arrayContaining([week.startDay, week.endDay, week.from.toISOString(), week.to.toISOString(), 'INR']));
    expect(last().text).toContain('i.day BETWEEN');
    expect(last().text).toContain('r.created_at >= ');
    expect(last().text).toContain('count(DISTINCT chat)');
  });

  it('reads one level of the insights per question', async () => {
    const levels = () => calls.flatMap(({ text, values }) => [...text.matchAll(/i\.level=\$(\d+)/g)].map((m) => values[Number(m[1]) - 1]));
    await run(['ads.spend'], 'day');
    await run(['ads.spend'], 'adCampaign');
    expect(levels()).toEqual(['campaign', 'campaign', 'campaign', 'campaign']);
    calls.length = 0;
    await run(['ads.spend'], 'ad');
    expect(levels()).toEqual(['ad', 'ad']);
  });

  it('knows every grouping of the catalogue and refuses others', async () => {
    for (const group of SOURCES.ads.groups) {
      if (group === 'time') continue;
      await run(['ads.spend', 'ads.revenue', 'ads.chats'], group as SourceQuery['group']);
      expect(last().text).toContain('GROUPING SETS ((key), ())');
      expect(last().text.includes('LIMIT $')).toBe(group === 'ad' || group === 'adCampaign');
    }
    await expect(run(['ads.spend'], 'hour')).rejects.toThrow('cannot be grouped');
    await expect(run(['sales.revenue'])).rejects.toThrow('Not an ads figure');
    await expect(adsSource.run({ tx, accountId: ACCOUNT, role: 'agent', range: week, filters: {}, group: 'day', where: [], split: 'channel', measures: ['ads.spend'] }))
      .rejects.toThrow('split');
  });

  it("puts every figure of one day on the day's first hour", async () => {
    await run(['ads.spend', 'ads.revenue', 'ads.chats'], 'clock');
    expect(last().text.match(/date_trunc\('hour', date_trunc\('day', /g)).toHaveLength(3);
  });

  it('sends chats and revenue of an unknown ad to none, and limits by the first figure', async () => {
    await run(['ads.return', 'ads.chats'], 'adCampaign');
    expect(last().text.match(/'none'\)/g)).toHaveLength(2);
    expect(last().text).toContain('ORDER BY g.total DESC, g.revenue / nullif(g.spend, 0) DESC NULLS LAST, g.key LIMIT $');
    // The total and one row more than the most a chart shows.
    expect(last().values.at(-1)).toBe(MAX_ROWS + 2);
  });

  it('turns stored amounts into figures, with no return or cost where the divisor is zero', async () => {
    rows = [
      row({ total: true, spend: BigInt(50000), revenue: BigInt(123456), leads: BigInt(7), paid_leads: BigInt(7) }),
      row({ key: 'c1', name: 'Diwali', spend: BigInt(50000), revenue: BigInt(100000), paid_leads: BigInt(7) }),
      row({ key: 'none', revenue: BigInt(23456) }),
    ];
    const r = await run(['ads.return', 'ads.costPerLead', 'ads.spend'], 'adCampaign');
    expect(r.totals).toEqual({ 'ads.return': 2.47, 'ads.costPerLead': 7143, 'ads.spend': 50000 });
    expect(r.rows).toEqual([
      { key: 'c1', name: 'Diwali', values: { 'ads.return': 2, 'ads.costPerLead': 7143, 'ads.spend': 50000 } },
      { key: 'none', values: { 'ads.return': null, 'ads.costPerLead': null, 'ads.spend': 0 } },
    ]);
  });

  it('leaves out a campaign whose money is in another currency', async () => {
    rows = [row({ total: true, spend: BigInt(100), other: true }), row({ key: 'c1', spend: BigInt(100) }), row({ key: 'c2', other: true, clicks: BigInt(4) })];
    expect((await run(['ads.spend'], 'adCampaign')).rows.map((r) => r.key)).toEqual(['c1']);
    expect((await run(['ads.spend', 'ads.clicks'], 'adCampaign')).rows[1]).toEqual({ key: 'c2', values: { 'ads.spend': null, 'ads.clicks': 4 } });
  });

  it('reports one currency: the store currency when ads spent in it, else the largest spend', async () => {
    const usd = { currency: 'USD', kind: 'spend', amount: 20, store: true };
    money = [inr, usd];
    expect(await run(['ads.spend'])).toMatchObject({ currency: 'USD', otherCurrencies: true });
    money = [inr, { ...usd, store: false }];
    expect(await run(['ads.spend'])).toMatchObject({ currency: 'INR', otherCurrencies: true });
    // Revenue counts only in the currency of the spend.
    money = [{ currency: 'USD', kind: 'revenue', amount: 9000, store: true }, inr];
    expect(await run(['ads.return'])).toMatchObject({ currency: 'INR', otherCurrencies: true });
    // Revenue alone is in the currency the store earned.
    money = [{ ...inr, currency: 'USD' }, { currency: 'INR', kind: 'revenue', amount: 90, store: true }];
    expect(await run(['ads.revenue'])).toMatchObject({ currency: 'INR' });
    // Without spend in the period, revenue names the currency.
    money = [{ currency: 'USD', kind: 'revenue', amount: 9000, store: true }];
    expect(await run(['ads.revenue'])).toMatchObject({ currency: 'USD', otherCurrencies: false });
  });

  it('counts minor units by the currency', async () => {
    money = [{ ...inr, currency: 'JPY' }];
    await run(['ads.spend']);
    const at = Number(/sum\(spend\) \* \$(\d+)::int/.exec(last().text)![1]);
    expect(last().values[at - 1]).toBe(1);
  });

  it('answers an empty period without a currency, and asks for none without money', async () => {
    money = [];
    expect(await run(['ads.spend', 'ads.return'])).toEqual({
      rows: [], totals: { 'ads.spend': 0, 'ads.return': null }, currency: null, otherCurrencies: false,
    });
    calls.length = 0;
    expect((await run(['ads.clicks', 'ads.chats'])).totals).toEqual({ 'ads.clicks': 0, 'ads.chats': 0 });
    expect(calls).toHaveLength(1);
    expect(last().text).not.toMatch(/FROM orders|payment_links/);
  });
});
