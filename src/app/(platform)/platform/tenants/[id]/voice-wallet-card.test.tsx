// The calling balance on a workspace's Plan tab: what billing staff see and may send. Amounts are typed and shown in rupees
// and sent as whole paise; a refund names the amount with GST and says who pays the money back. All amounts are invented.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../../../messages/en.json';
import type { PlatformVoiceTopup, PlatformVoiceWallet } from '@/types/platform';
import { amountOk, walletBody, WalletFields, WalletView, type WalletAction } from './voice-wallet-card';

const TOPUP: PlatformVoiceTopup = { id: '11111111-1111-4111-8111-111111111111', creditPaise: 60_000, chargePaise: 70_800, status: 'paid', leftPaise: 50_000, refundablePaise: 50_000,
  orderId: 'order_test1', paymentId: 'pay_test1', paidAt: '2026-12-20T09:00:00.000Z', createdAt: '2026-12-20T08:59:00.000Z' };
const wallet = (over: Partial<PlatformVoiceWallet> = {}): PlatformVoiceWallet => ({ walletOn: true, creditMaxPaise: 10_000_000, balancePaise: 60_050, heldPaise: 3_000, openHolds: 1, freeCreditPaise: 0,
  dailyCapPaise: null, monthlyCapPaise: 100_000, matches: true, topups: [TOPUP], entries: [
    { seq: 3, kind: 'refund', paise: -10_000, seconds: null, paisePerMinute: null, topupId: TOPUP.id, fromCredit: false, createdAt: '2026-12-21T09:00:00.000Z' },
    { seq: 2, kind: 'call', paise: -605, seconds: 61, paisePerMinute: 600, topupId: null, fromCredit: false, createdAt: '2026-12-20T10:00:00.000Z' }], ...over });
const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-23T10:00:00Z')} onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>);
const view = (w: PlatformVoiceWallet) => html(<WalletView wallet={w} onAction={() => {}} />);
const REFUND: WalletAction = { action: 'refund', topup: TOPUP };

describe('calling balance card', () => {
  it('shows the balance, what is free and held, the limits, a refund with its GST and a call with its price, all in rupees', () => {
    const page = view(wallet());
    for (const text of ['₹600.50', '₹570.50', '₹30.00 (1 call)', '₹1,000.00', '-₹100.00', '₹118.00 with GST', '-₹6.05', '61 seconds at ₹6.00 a minute', 'pay_test1']) expect(page).toContain(text);
    // Each button says which top-up it is for.
    const name = 'Dec 20, 2026, 9:00 AM, ₹708.00 with GST, pay_test1';
    expect(page).toMatch(new RegExp(`aria-label="Refund: ${name}"[^>]*>Refund</button>`));
    expect(page).toMatch(new RegExp(`aria-label="Check with Razorpay: ${name}"[^>]*>Check with Razorpay</button>`));
    expect(page).not.toContain('role="alert"');
  });

  it('warns when the balance differs from its history, says when the switch is off, and offers no refund for money that is not there', () => {
    const differs = view(wallet({ matches: false }));
    expect(differs).toContain('The balance does not equal its history. Adding credit, taking money and refunds are off');
    expect([...differs.matchAll(/<button[^>]*disabled=""[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(['Add free credit', 'Take money', 'Refund']);
    expect(view(wallet())).not.toContain('disabled=""');
    expect(view(wallet({ walletOn: false }))).toContain('Calls are not charged.');
    // The limit is the database's answer, also when more is free: the rest is free credit.
    expect(view(wallet({ topups: [{ ...TOPUP, refundablePaise: 0 }] }))).not.toContain('>Refund</button>');
    expect(view(wallet({ topups: [{ ...TOPUP, status: 'created', refundablePaise: 0, paymentId: null }] }))).not.toContain('>Refund</button>');
  });

  it('shows the way out when Razorpay paid back more than can be refunded here', () => {
    const wayOut = 'If Razorpay has already paid this back, do not pay again. Only record it here: use Refund for as much as it allows, take the rest with &quot;Take money&quot; (paid money) as far as the balance allows, then resolve the item in Billing reconciliation.';
    const topups = (over: Partial<PlatformVoiceTopup>) => view(wallet({ topups: [{ ...TOPUP, ...over }] }));
    // Once under the table, however many top-ups it is about.
    const spent = { ...TOPUP, refundablePaise: 0 };
    expect(view(wallet({ topups: [spent, { ...spent, id: 't2' }, TOPUP] })).split(wayOut)).toHaveLength(2);
    // Not where nothing is left of the top-up, or a refund can be made.
    for (const over of [{ refundablePaise: 0, leftPaise: 0 }, {}, { status: 'created', refundablePaise: 0, leftPaise: 0 }] as const) expect(topups(over)).not.toContain(wayOut);
    const fields = (refundablePaise: number) => html(<WalletFields wallet={wallet()} action={{ action: 'refund', topup: { ...TOPUP, refundablePaise } }} amount="" reason="" onAmount={() => {}} onReason={() => {}} />);
    expect(fields(20_000)).toContain(wayOut);
    expect(fields(50_000)).not.toContain(wayOut);
    expect(en.Platform.voiceWallet.errors.wallet_refund_free_credit.replaceAll('"', '&quot;')).toContain(wayOut);
  });

  it('asks what is taken, and shows it in the history', () => {
    const form = html(<WalletFields wallet={wallet({ freeCreditPaise: 10_000 })} action={{ action: 'correction' }} amount="" reason="" taken="credit" onAmount={() => {}} onReason={() => {}} />);
    for (const text of ['Free credit given by mistake', 'Paid money, for example a chargeback', 'At most ₹100.00.']) expect(form).toContain(text);
    const entry = { seq: 9, kind: 'correction' as const, paise: -100, seconds: null, paisePerMinute: null, topupId: null, createdAt: '2026-12-21T09:00:00.000Z' };
    expect(view(wallet({ entries: [{ ...entry, fromCredit: true }] }))).toContain('Free credit given by mistake');
    expect(view(wallet({ entries: [{ ...entry, fromCredit: false }] }))).toContain('Paid money, for example a chargeback');
  });

  it('a refund form says to look in Razorpay first, what to pay back with GST, and never takes more than the database allows', () => {
    const fields = (amount: string) => html(<WalletFields wallet={wallet()} action={REFUND} amount={amount} reason="" onAmount={() => {}} onReason={() => {}} />);
    expect(fields('250')).toContain('First look at payment pay_test1 in Razorpay&#x27;s own dashboard. '
      // Two equal refunds look like one, so the total is named: 100 were refunded before, 250 now.
      + 'After this step it must show at least ₹413.00 refunded in all. If it already does, do not pay again. If it shows less, refund only what is missing. This refund is ₹295.00 with GST.');
    expect(fields('250')).toContain('At most ₹500.00.');
    for (const amount of ['250.50', '501', '', '2.505']) expect(fields(amount)).not.toContain('First look at payment');
    const less: WalletAction = { action: 'refund', topup: { ...TOPUP, refundablePaise: 20_000 } };
    expect([amountOk(wallet(), less, 20_000), amountOk(wallet(), less, 20_100)]).toEqual([true, false]);
    // Taking money needs the choice, and each choice has its own limit.
    const take = (paise: number, taken?: 'credit' | 'paid') => amountOk(wallet({ freeCreditPaise: 10_000 }), { action: 'correction' }, paise, taken);
    expect([take(100), take(10_000, 'credit'), take(10_001, 'credit'), take(57_050, 'paid'), take(57_051, 'paid')]).toEqual([false, true, false, true, false]);
    expect([amountOk(wallet(), { action: 'credit' }, 10_000_000), amountOk(wallet(), { action: 'credit' }, 10_000_001)]).toEqual([true, false]);
  });

  it('sends whole paise and the id of the form; a check sends no money', () => {
    expect(walletBody(REFUND, 25_000, 'r1', ' Customer asked for it ')).toEqual({ action: 'refund', paise: 25_000, requestId: 'r1', topupId: TOPUP.id, reason: 'Customer asked for it' });
    expect(walletBody({ action: 'credit' }, 1, 'r1', 'x')).toEqual({ action: 'credit', paise: 1, requestId: 'r1', reason: 'x' });
    expect(walletBody({ action: 'correction' }, 1, 'r1', 'x', 'paid')).toEqual({ action: 'correction', paise: 1, requestId: 'r1', reason: 'x', fromCredit: false });
    expect(walletBody({ action: 'check', topup: TOPUP }, null, 'r1', 'x')).toEqual({ action: 'check', topupId: TOPUP.id, reason: 'x' });
  });
});
