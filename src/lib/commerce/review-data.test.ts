import { describe, expect, it } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { loadShopReviews } from './review-data';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', CATEGORY = '22222222-2222-4222-8222-222222222222', PRODUCT = '33333333-3333-4333-8333-333333333333';
/** Answers the count and then the list, and keeps what was asked. */
function shop(n: number) {
  const asked: { sql: string; values: unknown[] }[] = [];
  const answers = [[{ n, avg: 4.5625 }], [{ rating: 5, body: 'Good', reviewer_initial: 'R.', created_at: new Date('2026-11-29T10:00:00Z'), name: 'Saree', address: 'saree' }]];
  return { asked, tx: { $queryRaw: async (query: { sql: string; values: unknown[] }) => { asked.push(query); return answers[asked.length - 1]; } } as unknown as TenantTransaction };
}

describe('the reviews of the whole shop', () => {
  it('are plain values that can be kept, with nothing of the buyer but the initial', async () => {
    const { tx, asked } = shop(16);
    const found = await loadShopReviews(tx, ACCOUNT, { best: false });
    expect(found).toEqual({ summary: { average: 4.6, count: 16 }, latest: [{ rating: 5, body: 'Good', reviewer: 'R.', date: '2026-11-29T10:00:00.000Z', product: { name: 'Saree', address: 'saree' } }] });
    expect(JSON.parse(JSON.stringify(found))).toEqual(found);
    for (const { sql, values } of asked) {
      for (const part of ["r.status='published'", 'p.account_id=r.account_id', 'shop_product_live(', 'v.account_id=p.account_id']) expect(sql).toContain(part);
      expect(values).toContain(ACCOUNT);
    }
    expect(asked[1].values).toContain(12);
    expect(asked[1].sql).not.toContain('contact_id');
  });
  it('can be the best ones, of a category with its sub-categories or of some products', async () => {
    const { tx, asked } = shop(1);
    await loadShopReviews(tx, ACCOUNT, { best: true, categoryId: CATEGORY, productIds: [PRODUCT] });
    for (const part of ['r.rating >= 4', 'r.body IS NOT NULL', 'r.rating DESC', 'c.account_id=p.account_id AND c.parent_id=', 'r.product_id = ANY(']) expect(asked[1].sql).toContain(part);
    // The average is that of all of them, not only of the best.
    expect(asked[0].sql).not.toContain('r.rating >= 4');
  });
  it('ask nothing for a collection without products, and no list when there is no review', async () => {
    const empty = shop(0);
    expect(await loadShopReviews(empty.tx, ACCOUNT, { best: false, productIds: [] })).toEqual({ summary: null, latest: [] });
    expect(empty.asked).toHaveLength(0);
    expect(await loadShopReviews(empty.tx, ACCOUNT, { best: false })).toEqual({ summary: null, latest: [] });
    expect(empty.asked).toHaveLength(1);
  });
});
