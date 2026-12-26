import { afterEach, expect, it, vi } from 'vitest';
import { openCheckout } from './razorpay-checkout';

afterEach(() => vi.unstubAllGlobals());

it('returns the hosted page instead of opening a tab when the Checkout script cannot load', async () => {
  const open = vi.fn();
  vi.stubGlobal('window', { open });
  vi.stubGlobal('document', {
    createElement: () => ({}),
    head: { appendChild: (script: { onerror?: () => void }) => queueMicrotask(() => script.onerror?.()) },
  });
  const session = { subscription_id: 'sub_1', short_url: 'https://rzp.io/i/abc', key_id: 'rzp_test', prefill: { name: '', email: '' } };
  await expect(openCheckout(session, { name: 'n', description: 'd' })).resolves.toEqual({ redirect: 'https://rzp.io/i/abc' });
  expect(open).not.toHaveBeenCalled();
  await expect(openCheckout({ ...session, short_url: 'http://rzp.io/x' }, { name: 'n', description: 'd' })).rejects.toThrow('Checkout unavailable');
  await expect(openCheckout({ order_id: 'order_1', amount: 59_000, notes: {}, key_id: 'rzp_test', prefill: { name: '', email: '' } }, { name: 'n', description: 'd' }))
    .rejects.toThrow('Checkout unavailable');
});

it('opens the window for an order with the notes of the server as they are, and for a subscription without an order', async () => {
  const opened: Record<string, unknown>[] = [];
  vi.stubGlobal('window', { Razorpay: class { constructor(private o: Record<string, unknown> & { handler: () => void }) { opened.push(o); } open() { this.o.handler(); } } });
  const prefill = { name: 'Clinic', email: 'clinic@example.invalid' }, notes = { kind: 'k', topup_id: 't', account_id: 'a' };
  await expect(openCheckout({ order_id: 'order_1', amount: 59_000, notes, key_id: 'rzp_test', prefill }, { name: 'n', description: 'd' })).resolves.toBe('authorised');
  expect(opened[0]).toMatchObject({ key: 'rzp_test', order_id: 'order_1', amount: 59_000, currency: 'INR', notes, prefill });
  expect(opened[0]).not.toHaveProperty('subscription_id');
  await openCheckout({ subscription_id: 'sub_1', short_url: null, key_id: 'rzp_test', prefill }, { name: 'n', description: 'd' });
  expect(opened[1]).toMatchObject({ subscription_id: 'sub_1' });
  expect(opened[1]).not.toHaveProperty('order_id');
});
