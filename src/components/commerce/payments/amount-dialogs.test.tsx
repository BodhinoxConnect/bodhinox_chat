// The four dialogs that send an amount as text: what the person typed in their region's format reaches the API as
// a dot decimal, and text that is not clearly one amount sends nothing and keeps the request id.
// No DOM here: a dialog is called as a function, its state lives in `h.cells` by call order, each effect runs once.
import { isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[],
  next: 0,
  ran: new Set<string>(),
  sent: [] as { url: string; body: Record<string, unknown> }[],
  error: vi.fn(),
  payInChat: false,
  requestItems: undefined as true | undefined,
  /** Answers to the next creates, in order; then the normal one. */
  answers: [] as (() => Response)[],
  /** The answer to a read of the links; null: the normal one. */
  read: null as null | ((url: string) => Response),
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
  };
  const useEffect = (run: () => void) => {
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  const useRef = (current: unknown) => ({ current });
  const useCallback = (run: unknown) => run;
  return { ...actual, default: { ...actual, useCallback, useEffect, useRef, useState }, useCallback, useEffect, useRef, useState };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), message: vi.fn(), error: h.error } }));
vi.mock('next-intl', () => ({
  useFormatter: () => ({ dateTime: () => 'date' }),
  useLocale: () => 'en',
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) => `${ns}.${key}${values ? `:${Object.values(values).join()}` : ''}`,
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ defaultCurrency: 'EUR' }) }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isOpen: () => true }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'Asia/Kolkata', zoneShort: 'IST' }) }));
vi.mock('@/lib/payments/whatsapp-pay/enabled', () => ({ whatsappPayUiEnabled: () => h.payInChat }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: { body?: string }) => {
    if (!init?.body) return h.read?.(url) ?? Response.json({ links: [], pay_in_chat: h.payInChat, request_items: h.requestItems });
    h.sent.push({ url, body: JSON.parse(init.body) });
    const answer = h.answers.shift();
    if (answer) return answer();
    return Response.json({ refund_id: 'r', payment_id: 'p', link: { id: 'l', status: 'created', short_url: null }, send: { status: 'sent' } });
  },
}));

import { SendPaymentLinkDialog } from '@/components/inbox/send-payment-link-dialog';
import { enableRegionFormats, REGION_COOKIE } from '@/lib/format/region';
import { CreatePaymentLinkDialog, initialAmountText } from './create-payment-link-dialog';
import { PaymentItemsFields, type ItemDraft } from './payment-items-fields';
import { PaymentLinksList } from './payments-list';
import type { CustomerPaymentItem } from './customer-payments-api';
import { OfflinePaymentDialog } from './offline-payment-dialog';
import { RefundDialog } from './refund-dialog';

type Props = Record<string, unknown> & { children?: ReactNode };
const open = { open: true, onOpenChange: () => {} };
const payment = { id: 'pay-1', refundable_minor: 123450, currency: 'EUR', order_id: null } as unknown as CustomerPaymentItem;
const DIALOGS = {
  refund: { draw: () => RefundDialog({ ...open, payment }), field: 'refund-amount', submit: 'Payments.refunds.submit', url: /customer-payments\/pay-1\/refund$/ },
  offline: { draw: () => OfflinePaymentDialog({ ...open, orderId: 'o-1', currency: 'EUR', dueMinor: 123450 }), field: 'offline-amount', submit: 'Payments.offline.submit', url: /o-1/ },
  create: { draw: () => CreatePaymentLinkDialog({ ...open, initialAmount: '1234.5' }), field: 'new-link-amount', submit: 'Payments.create.submit', url: /\/api\/payments\/links$/ },
  inbox: { draw: () => SendPaymentLinkDialog({ ...open, conversationId: 'c-1' }), field: 'pay-amount', submit: null, url: /^\/api\/payments\/links$/ },
};

/** Every element of the drawn dialog, without calling the components inside it. */
function elements(node: ReactNode, out: Props[] = []): Props[] {
  if (Array.isArray(node)) node.forEach((child) => elements(child, out));
  else if (isValidElement<Props>(node)) { out.push(node.props); elements(node.props.children, out); }
  return out;
}
const texts = (props: Props) => [props.children].flat(3);
let off = () => {};
const region = (tag: string | null) => {
  vi.stubGlobal('document', { cookie: tag ? `${REGION_COOKIE}=${tag}` : '' });
  off = enableRegionFormats();
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function use(dialog: { draw: () => ReactNode; field: string; submit: string | null }) {
  const draw = () => { h.next = 0; return elements(dialog.draw()); };
  draw();
  const field = () => draw().find((p) => p.id === dialog.field)!;
  return {
    field,
    type: (value: string) => (field().onChange as (e: unknown) => void)({ target: { value } }),
    submit: async () => {
      const buttons = draw().filter((p) => typeof p.onClick === 'function');
      const button = dialog.submit ? buttons.find((p) => texts(p).includes(dialog.submit)) : buttons.at(-1);
      expect(button?.disabled).toBeFalsy();
      (button!.onClick as () => void)();
      await settle();
    },
  };
}

beforeEach(() => {
  h.cells = []; h.next = 0; h.ran.clear(); h.sent = []; h.payInChat = false; h.requestItems = undefined; h.answers = []; h.read = null;
});
afterEach(() => { off(); vi.unstubAllGlobals(); });

describe.each(Object.entries(DIALOGS))('%s dialog', (_name, dialog) => {
  it('sends "500,00" typed in Germany as 500.00', async () => {
    region('de-DE');
    const d = use(dialog);
    d.type('500,00');
    await d.submit();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].url).toMatch(dialog.url);
    expect(h.sent[0].body.amount).toBe('500.00');
    expect(h.error).not.toHaveBeenCalled();
  });

  it.each([[null, '500,00', '1234.50'], ['de-DE', '1,234', '1234,50']])('sends nothing for unclear text (region %s, "%s")', async (tag, text, example) => {
    region(tag);
    const d = use(dialog);
    d.type(text);
    const before = [...h.cells];
    await d.submit();
    expect(h.sent).toEqual([]);
    expect(h.error).toHaveBeenCalledExactlyOnceWith(`MoneyInput.retype:${example}`);
    expect(h.cells).toEqual(before); // the request id too
  });
});

it.each(['refund', 'offline', 'create'] as const)('the %s dialog opens with an amount it reads back unchanged', async (name) => {
  region('de-DE');
  const d = use(DIALOGS[name]);
  expect(d.field().value).toBe('1234,50');
  await d.submit();
  expect(h.sent[0].body.amount).toBe('1234.50');
});

it('pay in chat sends a rupee amount the same way', async () => {
  region('de-DE');
  h.payInChat = true;
  const d = use(DIALOGS.inbox);
  await settle(); // the eligibility answer
  d.type('1,234');
  await d.submit();
  expect(h.sent).toEqual([]);
  d.type('500,00');
  await d.submit();
  expect(h.sent.map((s) => [s.url, s.body.amount, s.body.currency])).toEqual([['/api/payments/whatsapp-pay/requests', '500.00', 'INR']]);
});

it('never shows a machine amount the region would read as another one', () => {
  region('de-DE');
  expect(initialAmountText('1234.5', 'EUR')).toBe('1234,50');
  expect(initialAmountText('499.999', 'EUR')).toBe(''); // would be read as 499,999
  expect(initialAmountText('12.3456', 'EUR')).toBe('12.3456'); // refused on submit
  off();
  expect(initialAmountText('499.999', 'EUR')).toBe('499.999');
  expect(initialAmountText('499.5', '')).toBe('499.5');
});

describe('item lines and an expiry date in the create dialog (backlog 332)', () => {
  const draw = () => { h.next = 0; return elements(DIALOGS.create.draw()); };
  const itemFields = () => draw().find((p) => Array.isArray(p.items) && typeof p.onChange === 'function') as { items: ItemDraft[]; currency: string; onChange: (items: ItemDraft[]) => void } | undefined;
  const picker = () => draw().find((p) => p.id === 'new-link-expires') as { onChange: (value: string) => void; min: string; max: string } | undefined;
  const submit = async () => {
    (draw().find((p) => typeof p.onClick === 'function' && texts(p).includes('Payments.create.submit'))!.onClick as () => void)();
    await settle();
  };
  const start = async () => { draw(); await settle(); };
  const line = (change: Partial<ItemDraft> = {}): ItemDraft => ({ id: 'a', name: 'Rose soap', quantity: '2', price: '250,00', ...change });

  it('is the dialog of today until the server says it takes them', async () => {
    await start();
    expect(itemFields()).toBeUndefined();
    expect(picker()).toBeUndefined();
    await submit();
    expect(h.sent[0].body).not.toHaveProperty('items');
    expect(h.sent[0].body).not.toHaveProperty('expires_at');
  });

  it('sends the lines in minor units, with their sum in place of the typed amount', async () => {
    region('de-DE');
    h.requestItems = true;
    await start();
    itemFields()!.onChange([line(), line({ id: 'b', name: 'Candle', quantity: '1', price: '100,5' })]);
    expect(draw().some((p) => p.id === 'new-link-amount')).toBe(false);
    await submit();
    expect(h.sent[0].body).toMatchObject({ amount: '600.50', currency: 'EUR', items: [
      { name: 'Rose soap', quantity: 2, unit_amount_minor: 25_000 }, { name: 'Candle', quantity: 1, unit_amount_minor: 10_050 }] });
  });

  it('sends nothing while a line is not complete, and the typed amount again once the lines are gone', async () => {
    region('de-DE');
    h.requestItems = true;
    await start();
    for (const bad of [{ name: ' ' }, { quantity: '' }, { quantity: '0' }, { price: '' }, { price: '2.5' }]) {
      itemFields()!.onChange([line(bad)]);
      await submit();
    }
    expect(h.sent).toEqual([]);
    expect(h.error).toHaveBeenCalledTimes(5);
    expect(h.error).toHaveBeenLastCalledWith('Payments.create.itemIncomplete:1234,50');
    itemFields()!.onChange([]);
    await submit();
    expect(h.sent[0].body.amount).toBe('1234.50');
    expect(h.sent[0].body).not.toHaveProperty('items');
  });

  it('keeps a typed quantity as it is, and sends nothing for one that is not a whole number', async () => {
    region('de-DE');
    h.requestItems = true;
    await start();
    itemFields()!.onChange([line(), line({ id: 'b', price: '100,00', quantity: '1' })]);
    const fields = () => elements(PaymentItemsFields(itemFields()!));
    const quantity = () => fields().find((p) => p['aria-label'] === 'Payments.create.itemQuantity')!;
    const total = () => texts(fields().find((p) => p['aria-live'] === 'polite')!).join('');
    const type = (value: string) => (quantity().onChange as (e: unknown) => void)({ target: { value } });
    expect(total()).toMatch(/600,00/);
    for (const text of ['1.5', '1,5', '1e3', '0x1f', '-1', '0', 'x']) {
      type(text);
      expect(quantity()).toMatchObject({ value: text, 'aria-invalid': true });
      expect(total(), text).toMatch(/\s100,00/);
      await submit();
    }
    type('');
    expect(quantity()['aria-invalid']).toBeUndefined();
    await submit();
    expect(h.sent).toEqual([]);
    expect(h.error).toHaveBeenCalledTimes(8);
    type('3');
    expect(quantity()['aria-invalid']).toBeUndefined();
    await submit();
    expect(h.sent[0].body).toMatchObject({ amount: '850.00', items: [{ quantity: 3 }, { quantity: 1 }] });
  });

  it('opens again without the old lines and date', async () => {
    h.requestItems = true;
    let isOpen = true;
    const redraw = () => { h.next = 0; return elements(CreatePaymentLinkDialog({ ...open, open: isOpen, initialAmount: '1234.5' })); };
    const lines = () => redraw().find((p) => Array.isArray(p.items) && typeof p.onChange === 'function') as { items: ItemDraft[]; onChange: (items: ItemDraft[]) => void };
    const date = () => redraw().find((p) => p.id === 'new-link-expires') as { value: string; onChange: (value: string) => void };
    redraw();
    await settle();
    lines().onChange([line()]);
    date().onChange('2027-01-05T18:30');
    expect([lines().items.length, date().value]).toEqual([1, '2027-01-05T18:30']);
    for (const next of [false, true]) { isOpen = next; h.ran.clear(); redraw(); await settle(); }
    expect([lines().items, date().value]).toEqual([[], '']);
    expect(redraw().some((p) => p.id === 'new-link-amount')).toBe(true);
  });

  it('reads the expiry in the workspace time zone', async () => {
    h.requestItems = true;
    await start();
    expect(picker()!.min < picker()!.max).toBe(true);
    picker()!.onChange('2027-01-05T18:30');
    await submit();
    expect(h.sent[0].body.expires_at).toBe('2027-01-05T13:00:00.000Z');
    expect(h.sent[0].body).not.toHaveProperty('expire_minutes');
  });
});

describe('the request id of the create dialog', () => {
  const refuse = (status: number, code = 'x') => () => Response.json({ error: code, code }, { status });
  const lost = () => { throw new Error('network'); };
  const ids = () => h.sent.map((s) => s.body.client_request_id);
  const help = { description: 'Payments.create.unknownHelp' };
  const useCreate = () => { h.requestItems = true; return use(DIALOGS.create); };

  it('is new after a first refusal: nothing was made', async () => {
    const d = useCreate();
    await settle(); // the server's answer about items
    h.answers = [refuse(400, 'invalid_expiry'), refuse(400, 'invalid_expiry')];
    for (let i = 0; i < 3; i++) await d.submit();
    expect(new Set(ids()).size).toBe(3);
    expect(h.error.mock.calls).toEqual([['invalid_expiry'], ['invalid_expiry']]);
  });

  it.each([['no answer', lost], ['a server error', refuse(503)], ['a conflict', refuse(409)], ['a limit', refuse(429)]])('stays the same after %s, also when a refusal follows', async (_name, first) => {
    const d = useCreate();
    await settle(); // the server's answer about items
    h.answers = [first, refuse(400, 'invalid_expiry'), refuse(400, 'items_off'), refuse(409, 'reference_conflict')];
    for (let i = 0; i < 5; i++) await d.submit();
    expect(ids()).toHaveLength(5);
    expect(new Set(ids()).size).toBe(1);
    // The first link may exist: each refusal after it says where to look.
    expect(h.error.mock.calls.slice(1)).toEqual([['invalid_expiry', help], ['items_off', help], ['reference_conflict', help]]);
  });

  it('stays the same when the first attempt was lost before the server said that items are allowed', async () => {
    const d = useCreate();
    h.answers = [lost, refuse(400), refuse(400)];
    const first = d.submit(); // sent while the question about items is still open
    await first;
    await settle();
    for (let i = 0; i < 2; i++) await d.submit();
    expect(new Set(ids()).size).toBe(1);
  });

  it.each(['provider_rejected', 'provider_auth'])('is new after %s: the provider made nothing; not when an earlier attempt was lost', async (code) => {
    const d = useCreate();
    await settle(); // the server's answer about items
    h.answers = [refuse(502, code), lost, refuse(502, code)];
    for (let i = 0; i < 4; i++) await d.submit();
    expect(ids()[1]).not.toBe(ids()[0]);
    expect(new Set(ids().slice(1)).size).toBe(1);
  });

  it('is new when the dialog is opened again, and a refusal renews it again', async () => {
    const d = useCreate();
    await settle(); // the server's answer about items
    h.answers = [lost, refuse(400), refuse(400)];
    await d.submit();
    h.ran.clear();
    d.field(); // drawn again: the opening effect runs
    for (let i = 0; i < 3; i++) await d.submit();
    expect(new Set(ids()).size).toBe(4);
    expect(h.error).toHaveBeenLastCalledWith('x');
  });
});

it('with the switch off a refusal renews the request id of the create dialog, as before backlog 332', async () => {
  const d = use(DIALOGS.create);
  await settle();
  h.answers = [() => { throw new Error('network'); }, () => Response.json({ error: 'x' }, { status: 400 })];
  for (let i = 0; i < 3; i++) await d.submit();
  const [first, second, third] = h.sent.map((s) => s.body.client_request_id);
  expect(second).toBe(first);
  expect(third).not.toBe(first);
  expect(h.error).toHaveBeenLastCalledWith('x');
});

describe('"Send again" for a link with item lines', () => {
  const closed = { id: 'old', amount_minor: 50_000, currency: 'INR', description: null, items: [{ name: 'Rose soap', quantity: 2, unit_amount_minor: 25_000 }],
    order_id: null, conversation_id: 'c', contact_id: 'k', status: 'expired', created_at: '2026-12-01T00:00:00.000Z', expires_at: null };
  const again = async (answer: () => Response) => {
    h.read = (url) => (url.endsWith('limit=1') ? answer() : url.includes('/stats') ? new Response('', { status: 503 }) : Response.json({ links: [closed] }));
    const draw = () => { h.next = 0; return elements(PaymentLinksList({ createOpen: false, onCreateOpenChange: () => {} })); };
    draw();
    await settle();
    (draw().find((p) => typeof p.onClick === 'function' && texts(p).includes('Sales.payments.sendAgain'))!.onClick as () => void)();
    await settle();
  };

  it.each([
    ['a server error', () => Response.json({ error: 'Try later' }, { status: 503 }), 'Try later'],
    ['no answer', () => { throw new Error('network'); }, 'network'],
    ['an answer that is not one', () => new Response('<html>'), 'Payments.list.actionFailed'],
  ])('makes nothing and shows the error after %s', async (_name, answer, message) => {
    await again(answer);
    expect(h.sent).toEqual([]);
    expect(h.error).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('sends the lines while the switch is on, and the amount alone once it is off', async () => {
    await again(() => Response.json({ links: [], request_items: true }));
    expect(h.sent[0].body).toMatchObject({ amount: '500.00', items: closed.items, send: true });
    h.cells = []; h.ran.clear(); h.sent = [];
    await again(() => Response.json({ links: [] }));
    expect(h.sent[0].body).toMatchObject({ amount: '500.00', send: true });
    expect(h.sent[0].body).not.toHaveProperty('items');
  });
});
