// The form about the calling balance, sent for real: one request id for its whole life, so a failed or doubled try never books twice; and
// what staff read after a refund and after a check. The tests run without a page, so React's state is a list kept here between renders.
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], at: 0, fetch: vi.fn() }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const cell = (first: () => unknown) => { const at = h.at++; if (!(at in h.cells)) h.cells[at] = first(); return at; };
  const useState = (initial: unknown) => {
    const at = cell(() => (typeof initial === 'function' ? initial() : initial));
    return [h.cells[at], (next: unknown) => { h.cells[at] = next; }];
  };
  const useRef = (initial: unknown) => h.cells[cell(() => ({ current: initial }))];
  return { ...react, default: { ...react, useState, useRef }, useState, useRef };
});
vi.mock('next-intl', async (original) => {
  const intl = await original<typeof import('next-intl')>();
  const en = (await import('../../../../../../messages/en.json')).default;
  return { ...intl, useFormatter: () => intl.createFormatter({ locale: 'en', timeZone: 'UTC' }),
    useTranslations: (namespace: string) => intl.createTranslator({ locale: 'en', messages: en, namespace: namespace as 'Platform', onError: (error) => { throw error; } }) };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import type { PlatformVoiceTopup, PlatformVoiceWallet } from '@/types/platform';
import { WalletDialog, WalletFields, type WalletAction } from './voice-wallet-card';

const TOPUP: PlatformVoiceTopup = { id: '11111111-1111-4111-8111-111111111111', creditPaise: 60_000, chargePaise: 70_800, status: 'paid', leftPaise: 50_000, refundablePaise: 50_000,
  orderId: 'order_test1', paymentId: 'pay_test1', paidAt: '2026-12-20T09:00:00.000Z', createdAt: '2026-12-20T08:59:00.000Z' };
const WALLET: PlatformVoiceWallet = { walletOn: true, creditMaxPaise: 10_000_000, balancePaise: 60_000, heldPaise: 0, openHolds: 0, freeCreditPaise: 10_000, dailyCapPaise: null, monthlyCapPaise: null,
  matches: true, topups: [TOPUP], entries: [] };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const sent = () => h.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));

/** Every element of a rendered tree. */
function* elements(node: ReactNode): Generator<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!node || typeof node !== 'object' || !('props' in node)) return;
  const element = node as ReactElement<Record<string, unknown>>;
  yield element;
  yield* elements(element.props.children as ReactNode);
}
const onClose = vi.fn();
function form(action: WalletAction) {
  h.cells = [];
  const render = () => {
    h.at = 0;
    const all = [...elements(WalletDialog({ path: '/wallet', wallet: WALLET, action, results: { current: null }, onClose }))];
    const find = (type: unknown) => all.find((e) => e.type === type)!.props as Record<string, (value: unknown) => unknown>;
    return { all, submit: () => find('form').onSubmit({ preventDefault() {} }) as Promise<void>, fields: () => find(WalletFields) };
  };
  return { render, type: (amount: string, reason: string) => { render().fields().onAmount(amount); render().fields().onReason(reason); } };
}

beforeEach(() => { h.fetch.mockReset(); });

describe('the form about the calling balance', () => {
  it('keeps its request id over a lost answer, an error and a double click; the next form has another', async () => {
    const one = form({ action: 'credit' });
    one.type('6.05', 'Free minutes for a pilot');
    h.fetch.mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce(answer(500, { code: 'internal' })).mockImplementation(async () => answer(200, { changed: false }));
    await one.render().submit();
    expect(JSON.stringify(one.render().all.map((e) => e.props.children))).toContain('It is not sure whether this was saved.');
    await one.render().submit();
    const last = one.render();
    await Promise.all([last.submit(), last.submit()]);
    const ids = sent().map((body) => body.requestId);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent()[3]).toEqual({ action: 'credit', paise: 605, requestId: ids[0], reason: 'Free minutes for a pilot' });
    expect(onClose).toHaveBeenLastCalledWith({ sent: true, message: '₹6.05 added.' });

    const two = form({ action: 'credit' });
    two.type('6.05', 'Free minutes for a pilot');
    await two.render().submit();
    expect(sent()[4].requestId).not.toBe(ids[0]);
  });

  it('after a refund says to look in Razorpay first, and names the top-up all along', async () => {
    const refund = form({ action: 'refund', topup: TOPUP });
    refund.type('250', 'Customer asked for it');
    expect(refund.render().all.find((e) => e.props['data-testid'] === 'voice-wallet-dialog-topup')!.props.children).toBe('Dec 20, 2026, 9:00 AM, ₹708.00 with GST, pay_test1');
    h.fetch.mockResolvedValueOnce(answer(200, { changed: true, balancePaise: 35_000, leftPaise: 20_000 }));
    await refund.render().submit();
    expect(onClose).toHaveBeenLastCalledWith({ sent: true, message: '₹250.00 taken from the balance. Now look at payment pay_test1 in Razorpay\'s own dashboard. '
      + 'If this refund is already there, do not pay again. If not, refund ₹295.00 (with GST) now. '
      // By what the server says is left, not by what this form knew: someone else refunded another 50 meanwhile.
      + 'Razorpay must then show ₹472.00 refunded in all for this payment.' });
  });

  it('takes money only after the choice, and sends it', async () => {
    const take = form({ action: 'correction' });
    take.type('100', 'Credit given by mistake');
    const blocked = () => take.render().all.find((e) => e.props.type === 'submit')!.props.disabled;
    expect(blocked()).toBe(true);
    take.render().fields().onTaken('credit');
    expect(blocked()).toBe(false);
    h.fetch.mockResolvedValueOnce(answer(200, { changed: true, balancePaise: 50_000, leftPaise: null }));
    await take.render().submit();
    expect(sent()[0]).toMatchObject({ action: 'correction', paise: 10_000, fromCredit: true });
    expect(onClose).toHaveBeenLastCalledWith({ sent: true, message: '₹100.00 taken.' });
  });

  it('after a check shows a second payment beside the result, and never says that nothing was paid', async () => {
    const check = async (body: unknown) => {
      const asked = form({ action: 'check', topup: TOPUP });
      asked.render().fields().onReason('Customer says it is paid');
      h.fetch.mockResolvedValueOnce(answer(200, body));
      await asked.render().submit();
      return onClose.mock.lastCall![0].message as string;
    };
    const both = await check({ result: 'credited', secondPayments: ['pay_test2'] });
    expect(both).toContain('The money is now in the balance.');
    expect(both).toContain('pay_test2. It is not in the balance. Refund the second payment in Razorpay only, not here.');
    expect(await check({ result: 'already_credited', secondPayments: [] })).not.toContain('second payment');
    const none = await check({ result: 'not_paid', secondPayments: [] });
    expect(none).toContain('no completed payment');
    expect(none).toContain('Look at order order_test1 in Razorpay before you ask the customer to pay again.');
    for (const result of ['topup_amount', 'topup_second_payment', 'unknown_topup']) expect(await check({ result, secondPayments: [] })).toMatch(/pay_test1: [A-Z]/);
  });
});
