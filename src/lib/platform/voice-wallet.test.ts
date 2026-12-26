// The console's calling balance (ca3-a): exact request bodies, the reason, the 93 days of the usage report, and "Check with
// Razorpay", which writes its audit row before it asks. No database, no Razorpay. The price of 600 paise is invented.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  order: [] as string[],
  check: vi.fn(async (): Promise<unknown> => ({ result: 'credited', secondPayments: [] })),
  queue: vi.fn<(accountId: string, key: string) => Promise<void>>(async () => {}),
  audit: vi.fn<(entry: { action: string }) => Promise<string>>(async () => 'audit-id'),
  db: { platformVoicePrices: vi.fn(async () => []), platformVoicePriceSet: vi.fn(async () => 'price-id'), platformVoiceUsage: vi.fn(async () => []),
    platformVoiceWallet: vi.fn(async (): Promise<unknown> => null), platformVoiceWalletEntry: vi.fn(async () => ({ changed: true, balancePaise: 1 })) },
}));
vi.mock('./db', () => h.db);
vi.mock('./audit', () => ({ recordPlatformAudit: h.audit }));
vi.mock('@/lib/voice/wallet/rent', () => ({ queueRent: h.queue }));
vi.mock('@/lib/billing/voice-topups', () => {
  class TopupError extends Error { constructor(readonly code: string, readonly status: number) { super(code); } }
  return { TopupError, TOPUP_RUPEES: { min: 100, max: 100_000 }, checkTopupWithRazorpay: h.check };
});

import { TopupError } from '@/lib/billing/voice-topups';
import type { PlatformAdmin } from '@/types/platform';
import { changeVoiceWallet, loadVoicePrices, loadVoiceUsage, loadVoiceWallet, setVoicePrice } from './voice-wallet';

const ADMIN: PlatformAdmin = { userId: 'u', sessionId: 's', email: 'ops@example.test', role: 'billing', owner: false, accountId: 'own' };
const ACCOUNT = '11111111-1111-4111-8111-111111111111', TOPUP = '22222222-2222-4222-8222-222222222222', REQUEST = '33333333-3333-4333-8333-333333333333';
const REASON = 'Asked for by the customer';
const code = (run: Promise<unknown>) => run.then(() => 'accepted', (e: { code?: string; status?: number }) => `${e.status} ${e.code}`);

beforeEach(() => {
  h.order = [];
  h.audit.mockImplementation(async (entry: { action: string }) => { h.order.push(entry.action); return 'audit-id'; });
  h.check.mockImplementation(async () => { h.order.push('check'); return { result: 'credited', secondPayments: ['pay_2'] }; });
});
afterEach(() => vi.unstubAllEnvs());

describe('balance changes', () => {
  const change = (body: unknown) => changeVoiceWallet(ADMIN, ACCOUNT, body);
  const refund = { action: 'refund', paise: 600, topupId: TOPUP, requestId: REQUEST, reason: REASON };

  it('passes a refund on with the session email and the request id of the form', async () => {
    await change({ ...refund, reason: ` ${REASON} ` });
    expect(h.db.platformVoiceWalletEntry).toHaveBeenCalledWith({ accountId: ACCOUNT, kind: 'refund', paise: 600, topupId: TOPUP, fromCredit: false,
      requestId: REQUEST, adminEmail: ADMIN.email, reason: REASON });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('takes money only with the choice between free credit and paid money', async () => {
    const take = { action: 'correction', paise: 600, requestId: REQUEST, reason: REASON };
    for (const body of [take, { ...take, fromCredit: 'true' }, { ...take, action: 'credit', fromCredit: true }, { ...refund, fromCredit: true }])
      expect(await code(change(body))).toBe('400 invalid');
    for (const fromCredit of [true, false]) {
      await change({ ...take, fromCredit });
      expect(h.db.platformVoiceWalletEntry).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'correction', topupId: null, fromCredit }));
    }
  });

  it('takes only the exact body, in whole paise, and never without a reason', async () => {
    const without = (key: string) => Object.fromEntries(Object.entries(refund).filter(([k]) => k !== key));
    for (const body of [null, {}, without('requestId'), without('topupId'), { ...refund, requestId: 'x' }, { ...refund, paise: 650 }, { ...refund, paise: 600.5 },
      { ...refund, paise: -600 }, { ...refund, paise: 0 }, { ...refund, paise: '600' }, { ...refund, adminEmail: 'evil@example.test' }, { ...refund, action: 'topup' },
      { ...refund, action: 'credit' }, { action: 'check', topupId: TOPUP, reason: REASON, paise: 600 }]) expect(await code(change(body)), JSON.stringify(body)).toBe('400 invalid');
    for (const body of [without('reason'), { ...refund, reason: ' too short ' }, { ...refund, reason: 'x'.repeat(501) }, { action: 'check', topupId: TOPUP, reason: '' }])
      expect(await code(change(body))).toBe('400 reason_required');
    expect(h.db.platformVoiceWalletEntry).not.toHaveBeenCalled();
    expect(h.order).toEqual([]);
  });

  it('a free credit is at most as much as the largest top-up, with a refusal of its own', async () => {
    const credit = { action: 'credit', paise: 10_000_000, requestId: REQUEST, reason: REASON };
    expect(await code(change(credit))).toBe('accepted');
    expect(await code(change({ ...credit, paise: 10_000_001 }))).toBe('400 credit_too_high');
    expect(h.db.platformVoiceWalletEntry).toHaveBeenCalledTimes(1);
  });

  it('ca3-b: only a credit that was booked pays a waiting line, and it stays booked when that cannot be queued', async () => {
    const credit = { action: 'credit', paise: 600, requestId: REQUEST, reason: REASON };
    await change({ action: 'correction', fromCredit: true, paise: 600, requestId: REQUEST, reason: REASON });
    await change(refund);
    h.db.platformVoiceWalletEntry.mockRejectedValueOnce(new Error('refused'));
    await expect(change(credit)).rejects.toThrow('refused');
    expect(h.queue).not.toHaveBeenCalled();
    expect(await change(credit)).toEqual({ changed: true, balancePaise: 1 });
    expect(h.queue.mock.calls).toEqual([[ACCOUNT, `staff:${REQUEST}`]]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.queue.mockRejectedValueOnce(new TypeError('secret text'));
    expect(await change(credit)).toEqual({ changed: true, balancePaise: 1 });
    expect(log.mock.calls).toEqual([[expect.any(String), 'TypeError']]);
  });

  it('"Check with Razorpay" writes one audit row before and one with the answer, and asks nothing when the first fails', async () => {
    const check = { action: 'check', topupId: TOPUP, reason: REASON };
    expect(await change(check)).toEqual({ result: 'credited', secondPayments: ['pay_2'] });
    expect(h.order).toEqual(['voice_topup.checked', 'check', 'voice_topup.check_result']);
    expect(h.audit).toHaveBeenLastCalledWith({ adminEmail: ADMIN.email, action: 'voice_topup.check_result', accountId: ACCOUNT, targetRef: TOPUP, reason: REASON,
      detail: { result: 'credited', second_payments: ['pay_2'] } });
    expect(h.check).toHaveBeenCalledWith(ACCOUNT, TOPUP);
    h.order = [];
    h.audit.mockRejectedValueOnce(new Error('database away'));
    await expect(change(check)).rejects.toThrow('database away');
    expect(h.order).toEqual([]);
    h.check.mockRejectedValueOnce(new TopupError('provider_unavailable', 502));
    expect(await code(change(check))).toBe('502 provider_unavailable');
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'voice_topup.check_result', detail: { result: 'provider_unavailable' } }));
  });
});

describe('price, usage and wallet', () => {
  it('a price needs whole paise, a real time and a reason', async () => {
    const price = { paise: 600, validFrom: '2099-01-01T00:00:00+05:30', reason: REASON };
    await setVoicePrice(ADMIN, price);
    expect(h.db.platformVoicePriceSet).toHaveBeenCalledWith({ paise: 600, validFrom: new Date('2098-12-31T18:30:00.000Z'), adminEmail: ADMIN.email, reason: REASON });
    h.db.platformVoicePriceSet.mockClear();
    for (const body of [{ ...price, paise: 6.5 }, { ...price, validFrom: 'tomorrow' }, { ...price, validFrom: undefined }, { ...price, item: 'x' }])
      expect(await code(setVoicePrice(ADMIN, body))).toBe('400 invalid');
    expect(await code(setVoicePrice(ADMIN, { ...price, reason: 'short' }))).toBe('400 reason_required');
    expect(h.db.platformVoicePriceSet).not.toHaveBeenCalled();
  });

  it('the usage report takes 1 to 93 real days', async () => {
    const usage = (from?: string, to?: string) => code(loadVoiceUsage(new URLSearchParams({ ...(from && { from }), ...(to && { to }) })));
    expect(await usage('2026-12-01', '2026-12-01')).toBe('accepted');
    expect(await usage('2026-01-01', '2026-04-03')).toBe('accepted');
    for (const [from, to] of [['2026-01-01', '2026-04-04'], ['2026-12-02', '2026-12-01'], ['2026-02-30', '2026-03-01'], ['2026-12-01', undefined], ['x', 'y']])
      expect(await usage(from, to), `${from} ${to}`).toBe('400 invalid');
  });

  it('says whether this server charges calls, and knows no unknown workspace', async () => {
    expect((await loadVoicePrices()).walletOn).toBe(false);
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
    expect((await loadVoicePrices()).walletOn).toBe(true);
    expect(await code(loadVoiceWallet(ACCOUNT))).toBe('404 unknown_account');
  });
});
