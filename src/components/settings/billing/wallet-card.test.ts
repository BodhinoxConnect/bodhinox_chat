// ca3-a: the amount typed for a top-up, what is shown as the payment, which payment the card says has arrived, when it looks again, what is
// sent for a limit, and "Try again" in the history. The screen itself: e2e/voice-wallet.spec.ts. The tests run without a page, so React's
// state is a list kept here between renders.
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[], formatted: [] as unknown[], at: 0, fetch: vi.fn(), checkout: vi.fn(), toast: vi.fn(), draft: null as null | { dirty: boolean; save: () => Promise<void> }, calls: true,
}));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const cell = (first: () => unknown) => { const at = h.at++; if (!(at in h.cells)) h.cells[at] = first(); return at; };
  const useState = (initial: unknown) => {
    const at = cell(() => initial);
    return [h.cells[at], (next: unknown) => { h.cells[at] = typeof next === 'function' ? next(h.cells[at]) : next; }];
  };
  const useRef = (initial: unknown) => h.cells[cell(() => ({ current: initial }))];
  const useCallback = (fn: unknown) => h.cells[cell(() => fn)];
  const useEffect = (run: () => unknown, deps: unknown[]) => {
    const at = cell(() => null), key = JSON.stringify(deps);
    if (h.cells[at] !== key) { h.cells[at] = key; run(); }
  };
  return { ...react, default: { ...react, useState, useRef, useCallback, useEffect }, useState, useRef, useCallback, useEffect };
});
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { success: h.toast, error: vi.fn() } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('./razorpay-checkout', () => ({ openCheckout: h.checkout }));
vi.mock('../settings-draft', () => ({ useSettingsDraft: (_: string, draft: typeof h.draft) => { h.draft = draft; } }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.calls }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isOpen: () => h.calls }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: (...asked: unknown[]) => { h.formatted.push(asked); return 'then'; } }) }));

import { InlineError } from '@/components/ui/inline-error';
import { computeGst, GST_RATE_BPS } from '@/lib/billing/gst';
import type { WalletView } from '@/lib/voice/wallet/view';
import { AddMoney, History, Limits, payable, WalletCard, wholeRupees } from './wallet-card';

it('takes whole rupees within the limits only', () => {
  expect(wholeRupees(' 100 ', 100, 100_000)).toBe(100);
  expect(wholeRupees('100000', 100, 100_000)).toBe(100_000);
  // Commas between the thousands, as Indian and other keyboards write them; a comma that could mean a decimal is not guessed.
  expect(['1,000', '1,00,000', '100,000', ' 25,000 '].map((text) => wholeRupees(text, 100, 100_000))).toEqual([1_000, 100_000, 100_000, 25_000]);
  for (const text of ['', '99', '100001', '100.5', '1e3', '-500', '1,00', '100,50', ',500', '1,,000', '1,000,00', 'abc']) expect(wholeRupees(text, 100, 100_000), text).toBeNull();
});

it('shows exactly what the server charges, for buyers in the state of the seller and in others', () => {
  for (const rupees of [100, 101, 333, 99_999, 100_000]) for (const buyerStateCode of ['36', '27']) {
    const { tax } = computeGst({ amountMinor: rupees * 100, sellerStateCode: '36', buyerStateCode, buyerCountry: 'IN' });
    expect(payable(rupees, GST_RATE_BPS)).toEqual({ credit: rupees * 100, gst: tax, total: rupees * 100 + tax });
  }
});

type Props = Record<string, unknown>;
/** Every element of a rendered tree. */
function* elements(node: ReactNode): Generator<ReactElement<Props>> {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return; }
  if (!node || typeof node !== 'object' || !('props' in node)) return;
  const element = node as ReactElement<Props>;
  yield element;
  yield* elements(element.props.children as ReactNode);
}
/** One component with its own state. `find` renders it again and gives the props of the first element of a type, or undefined. */
function mount<P>(component: (props: P) => ReactNode, props: P) {
  const cells: unknown[] = [];
  const render = () => { h.cells = cells; h.at = 0; return [...elements(component(props))]; };
  return { render, find: (type: unknown) => render().find((e) => e.type === type)?.props as Record<string, (value?: unknown) => unknown> | undefined };
}
const WALLET: WalletView = { on: true, balance_paise: 60_000, held_paise: 0, free_paise: 60_000, paise_per_minute: 600, minutes: 100, level: 'ok', limit: null,
  daily_cap_rupees: 500, monthly_cap_rupees: 9_000, number_rent: false, last_topup: '1', topup: { min_rupees: 100, max_rupees: 100_000, gst_bps: 1_800 } };
const answer = (body: unknown, status = 200) => Response.json(body, { status });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('the screen', () => {
  let page: EventTarget;
  const wallet = (last_topup: string) => h.fetch.mockImplementation(async () => answer({ ...WALLET, last_topup }));
  const back = async () => { page.dispatchEvent(new Event('focus')); await settle(); };
  beforeEach(() => {
    vi.useFakeTimers();
    for (const mock of [h.fetch, h.checkout, h.toast]) mock.mockReset();
    h.calls = true;
    page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  async function card() {
    const it = mount(WalletCard, {});
    it.render();
    await settle();
    return it;
  }

  it('a first payment that arrives late is not taken for the second: the card reads the balance again just before the window opens', async () => {
    wallet('1');
    const { find } = await card();
    find(AddMoney)!.onPaid();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(find(AddMoney)).toBeDefined();
    expect(h.toast).not.toHaveBeenCalled();
    // The first payment has arrived when the second one starts: said once, then the second is waited for.
    wallet('2');
    expect(await find(AddMoney)!.onOpening()).toBe(true);
    expect(h.toast).toHaveBeenCalledTimes(1);
    find(AddMoney)!.onPaid();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(find(AddMoney)).toBeUndefined();
    wallet('3');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.toast).toHaveBeenCalledTimes(2);
    expect(find(AddMoney)).toBeDefined();
  });

  it('looks again when the member comes back while a payment is late or the window was closed, and only then', async () => {
    wallet('1');
    const { find } = await card();
    await back();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    find(AddMoney)!.onClosed();
    await back();
    expect([h.fetch.mock.calls.length, h.toast.mock.calls.length]).toEqual([3, 0]);
    wallet('2');
    await back();
    expect(h.toast).toHaveBeenCalledTimes(1);
    await back();
    expect(h.fetch).toHaveBeenCalledTimes(4);
    find(AddMoney)!.onPaid();
    await vi.advanceTimersByTimeAsync(61_000);
    wallet('3');
    await back();
    expect(h.toast).toHaveBeenCalledTimes(2);
  });

  it('does not look while the payment window is open, so its money is found after it: paid or closed', async () => {
    wallet('1');
    const { render, find } = await card();
    find(AddMoney)!.onClosed();
    await settle();
    for (const [end, topup] of [['onPaid', '2'], ['onClosed', '3']] as const) {
      h.toast.mockReset();
      find(AddMoney)!.onClosed();
      await settle();
      await find(AddMoney)!.onOpening();
      wallet(topup);
      const before = h.fetch.mock.calls.length;
      await back();
      expect([h.fetch.mock.calls.length, h.toast.mock.calls.length], end).toEqual([before, 0]);
      find(AddMoney)![end]();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(h.toast, end).toHaveBeenCalledTimes(1);
      expect(render().some((e) => e.props['data-wallet-paid']), end).toBe(false);
    }
  });

  it('an older answer that comes late never replaces a newer one', async () => {
    wallet('9');
    const { find } = await card();
    find(AddMoney)!.onClosed();
    await settle();
    let late: (response: Response) => void = () => {};
    h.fetch.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    document.dispatchEvent(new Event('visibilitychange'));
    wallet('10');
    await back();
    late(answer({ ...WALLET, last_topup: '9' }));
    await settle();
    expect(find(History)!.version).toBe('60000:10');
    await back();
    expect(h.toast).toHaveBeenCalledTimes(1);
  });

  it('shows nothing when the first look fails, and looks again when the member comes back; a balance that is not there stays away', async () => {
    h.fetch.mockImplementation(async () => answer({}, 500));
    const { render, find } = await card();
    expect(render()).toEqual([]);
    wallet('1');
    await back();
    expect(find(AddMoney)).toBeDefined();
    expect(h.toast).not.toHaveBeenCalled();
    h.fetch.mockReset().mockImplementation(async () => answer({}, 404));
    expect((await card()).render()).toEqual([]);
    await back();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('opens no window when the balance could not be read before it', async () => {
    h.fetch.mockImplementation(async () => answer({ order_id: 'order_test' }, 201));
    const onOpening = vi.fn(async () => false), onClosed = vi.fn();
    const { find } = mount(AddMoney, { topup: WALLET.topup!, onOpening, onClosed, onPaid: vi.fn() });
    const { Input } = await import('@/components/ui/input');
    find(Input)!.onChange({ target: { value: '1,000' } });
    find('form')!.onSubmit({ preventDefault() {} });
    await settle();
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ rupees: 1_000 });
    expect(onOpening).toHaveBeenCalledTimes(1);
    expect(h.checkout).not.toHaveBeenCalled();
    // A window that could not open has ended too.
    onOpening.mockResolvedValue(true);
    h.checkout.mockRejectedValueOnce(new Error('Checkout unavailable'));
    find('form')!.onSubmit({ preventDefault() {} });
    await settle();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(h.checkout).toHaveBeenCalledTimes(1);
  });

  it('sends only the limit that was changed', async () => {
    h.fetch.mockImplementation(async () => answer(WALLET));
    const onSaved = vi.fn();
    const limits = mount(Limits, { wallet: WALLET, onSaved });
    const { Input } = await import('@/components/ui/input');
    limits.render();
    expect(h.draft!.dirty).toBe(false);
    limits.find(Input)!.onChange({ target: { value: '1,000' } });
    limits.render();
    expect(h.draft!.dirty).toBe(true);
    await h.draft!.save();
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ daily_cap_rupees: 1_000 });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('"Try again" in the history asks for the page that failed', async () => {
    const entry = { id: '9', kind: 'call', amount_paise: -600, seconds: 60, at: '2026-01-05T10:00:00.000Z', call_id: 'c1' };
    h.fetch.mockResolvedValueOnce(answer({ entries: [entry], next: '9' }));
    const { Button } = await import('@/components/ui/button');
    const history = mount(History, { version: 'a' });
    history.render();
    await settle();
    h.fetch.mockResolvedValueOnce(answer({}, 500));
    history.find(Button)!.onClick();
    await settle();
    h.fetch.mockResolvedValueOnce(answer({ entries: [{ ...entry, id: '8' }], next: null }));
    history.find(InlineError)!.onRetry();
    await settle();
    expect(h.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/voice/wallet/entries', '/api/voice/wallet/entries?before=9', '/api/voice/wallet/entries?before=9']);
    expect(history.render().filter((e) => e.type === 'li')).toHaveLength(2);

    // Money moved: the first page is read again, and when that fails it is asked for again, not the next page.
    const props = { version: 'a' }, other = mount(History, props);
    h.fetch.mockReset().mockResolvedValueOnce(answer({ entries: [entry], next: '9' }));
    other.render();
    await settle();
    h.fetch.mockReset().mockResolvedValueOnce(answer({}, 500)).mockResolvedValueOnce(answer({ entries: [entry], next: null }));
    props.version = 'b';
    other.render();
    await settle();
    other.find(InlineError)!.onRetry();
    await settle();
    expect(h.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/voice/wallet/entries', '/api/voice/wallet/entries']);
  });

  it('names the number and the month of a monthly price', async () => {
    const entry = { id: '9', kind: 'rent', amount_paise: -5_000, seconds: null, at: '2026-01-05T10:00:00.000Z', call_id: null, last4: '0042', month: '2026-01-01' };
    h.fetch.mockResolvedValueOnce(answer({ entries: [entry, { ...entry, id: '8', last4: null }], next: null }));
    const history = mount(History, { version: 'a' });
    history.render();
    await settle();
    expect(history.render().filter((e) => e.type === 'bdi').map((e) => e.props.children)).toContain('0042');
    expect(h.formatted).toContainEqual(['2026-01-01T12:00:00Z', { month: 'long', year: 'numeric' }]);
  });

  it('has no link to a page that a role with billing only cannot open', async () => {
    const entry = { id: '9', kind: 'call', amount_paise: -600, seconds: 60, at: '2026-01-05T10:00:00.000Z', call_id: 'c1' };
    const hrefs = async () => {
      h.fetch.mockResolvedValueOnce(answer({ entries: [entry], next: null }));
      const history = mount(History, { version: 'a' });
      history.render();
      await settle();
      return [...history.render(), ...mount(Limits, { wallet: WALLET, onSaved: vi.fn() }).render()].flatMap((e) => (e.props.href ? [e.props.href] : []));
    };
    expect(await hrefs()).toEqual(['/inbox/calls/ai/c1', '/settings?tab=voice']);
    h.calls = false;
    expect(await hrefs()).toEqual([]);
  });
});
