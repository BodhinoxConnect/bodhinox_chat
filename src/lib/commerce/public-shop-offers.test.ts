import { describe, expect, it } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { loadOfferRules, loadShopCod } from './public-shop';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const rule = (kind: string, active = true) => ({
  id: kind, name: kind, kind, min_subtotal_minor: BigInt(0), amount_minor: null, percent_bps: 500, buy_qty: null, get_qty: null, product_ids: [], active, starts_at: null, ends_at: null,
});
/** Answers by the table that is asked, and counts the questions. */
function shop(tables: Record<string, unknown[]>) {
  const asked: string[] = [];
  const answer = async (query: string | TemplateStringsArray) => {
    const sql = typeof query === 'string' ? query : query.join('?');
    asked.push(sql);
    return Object.entries(tables).find(([table]) => sql.includes(table))?.[1] ?? [];
  };
  return { asked, tx: { $queryRaw: answer, $queryRawUnsafe: answer } as unknown as TenantTransaction };
}

describe('the offers of a shop', () => {
  const kinds = async (rules: unknown[], ok: boolean) => {
    const { tx, asked } = shop({ shop_auto_discounts: rules, payment_providers: [{ ok }] });
    return { kinds: (await loadOfferRules(tx, ACCOUNT)).map((r) => r.kind), asked: asked.filter((sql) => sql.includes('payment_providers')).length };
  };
  it('have those for paying online only while the shop can take it', async () => {
    const rules = [rule('percent_off_over'), rule('prepaid')];
    expect(await kinds(rules, true)).toEqual({ kinds: ['percent_off_over', 'prepaid'], asked: 1 });
    expect(await kinds(rules, false)).toEqual({ kinds: ['percent_off_over'], asked: 1 });
  });
  it('ask about online payment only when a rule needs it', async () => {
    expect(await kinds([rule('percent_off_over'), rule('prepaid', false)], false)).toEqual({ kinds: ['percent_off_over'], asked: 0 });
  });
});

describe('cash on delivery', () => {
  it('needs a delivery price that allows it or local delivery, of this shop', async () => {
    const { tx, asked } = shop({ commerce_settings: [{ available: false, cod_fee_minor: BigInt(4900) }] });
    expect(await loadShopCod(tx, ACCOUNT)).toEqual({ available: false, feeMinor: 4900 });
    for (const part of ['s.cod_enabled AND (', 'r.account_id=s.account_id AND r.active AND r.cod_allowed', 'OR EXISTS (SELECT 1 FROM shop_delivery_options d WHERE d.account_id=s.account_id AND d.local_enabled']) expect(asked[0]).toContain(part);
  });
  it('is not there in a shop without settings', async () => expect(await loadShopCod(shop({}).tx, ACCOUNT)).toEqual({ available: false, feeMinor: 0 }));
});
