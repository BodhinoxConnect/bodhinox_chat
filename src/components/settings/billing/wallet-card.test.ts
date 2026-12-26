// ca3-a: the amount typed for a top-up, and what is shown as the payment. The screen itself: e2e/voice-wallet.spec.ts.
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
import { computeGst, GST_RATE_BPS } from '@/lib/billing/gst';
import { payable, wholeRupees } from './wallet-card';

it('takes whole rupees within the limits only', () => {
  expect(wholeRupees(' 100 ', 100, 100_000)).toBe(100);
  expect(wholeRupees('100000', 100, 100_000)).toBe(100_000);
  for (const text of ['', '99', '100001', '100.5', '1e3', '-500', '1,000', 'abc']) expect(wholeRupees(text, 100, 100_000), text).toBeNull();
});

it('shows exactly what the server charges, for buyers in the state of the seller and in others', () => {
  for (const rupees of [100, 101, 333, 99_999, 100_000]) for (const buyerStateCode of ['36', '27']) {
    const { tax } = computeGst({ amountMinor: rupees * 100, sellerStateCode: '36', buyerStateCode, buyerCountry: 'IN' });
    expect(payable(rupees, GST_RATE_BPS)).toEqual({ credit: rupees * 100, gst: tax, total: rupees * 100 + tax });
  }
});
