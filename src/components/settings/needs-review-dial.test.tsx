// What the list asks and says when a person decides about a call the AI made (ca3-c).
// No DOM here: the panel is called as a function, its state lives in cells by call order, and each effect runs once.
import { isValidElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[], next: 0, started: false, item: {} as Record<string, unknown>, reply: { status: 200, body: {} as object }, sure: true,
  confirm: vi.fn(), sent: [] as { url: string; body: unknown }[], toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const i = h.next++;
      if (!(i in h.cells)) h.cells[i] = initial;
      return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
    },
    useCallback: (fn: unknown) => fn,
    useEffect: (run: () => void) => { if (!h.started) { h.started = true; run(); } },
  };
});
vi.mock('next-intl', () => ({ useTranslations: () => (key: string, values?: { name?: string }) => (values?.name ? `${key}:${values.name}` : key), useLocale: () => 'en' }));
vi.mock('sonner', () => ({ toast: h.toast }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async (options: object) => { h.confirm(options); return h.sure; } }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: RequestInit) => {
    if (!init?.method) return Response.json({ items: [h.item], total: 1, page: 0, page_size: 25 });
    h.sent.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json(h.reply.body, { status: h.reply.status });
  },
}));

import { NeedsReviewPanel, NeedsReviewRow } from './needs-review-panel';

type Resolve = (action: 'was_sent' | 'send_again') => void;
const panel = () => { h.next = 0; return NeedsReviewPanel({}); };
function rowOf(node: ReactNode): Resolve | null {
  if (Array.isArray(node)) return node.map(rowOf).find(Boolean) ?? null;
  if (!isValidElement<{ children?: ReactNode; onResolve?: Resolve }>(node)) return null;
  return node.type === NeedsReviewRow ? node.props.onResolve! : rowOf(node.props.children);
}
const click = async (action: 'was_sent' | 'send_again') => {
  panel();
  await vi.waitFor(() => expect(rowOf(panel())).not.toBeNull());
  rowOf(panel())!(action);
};

describe('deciding about a call by the AI', () => {
  beforeEach(() => {
    Object.assign(h, { cells: [], next: 0, started: false, sent: [], sure: true, reply: { status: 200, body: { requeued: false } },
      item: { id: 'i1', kind: 'voice_dial', reason: 'dial_unclear', contact: { id: 'k', name: 'Asha' }, conversation_id: null, created_at: '2027-01-01T10:00:00.000Z', can_send_again: true } });
  });

  it('asks before "Call again", in words about a call, and says that the checks still decide', async () => {
    h.reply.body = { requeued: true };
    await click('send_again');
    await vi.waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('doneCallAgain'));
    expect(h.confirm).toHaveBeenCalledWith({ title: 'confirmCallNamed:Asha', body: 'confirmCallBody', confirmLabel: 'callAgain', destructive: true });
    expect(h.sent).toEqual([{ url: '/api/needs-review/i1/resolve', body: { action: 'send_again' } }]);
    expect(rowOf(panel())).toBeNull();
  });

  it('asks about "this person" when the contact has no name', async () => {
    h.item.contact = { id: 'k', name: null };
    await click('send_again');
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'confirmCallTitle' })));
  });

  it('sends nothing without a yes', async () => {
    h.sure = false;
    await click('send_again');
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toEqual([]);
  });

  it('says when nobody will be called again', async () => {
    await click('send_again');
    await vi.waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('doneNoCall'));
  });

  it('"It went out" needs no question', async () => {
    await click('was_sent');
    await vi.waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('doneCalled'));
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('an item that can only be closed is not said to be called', async () => {
    h.item.can_send_again = false;
    await click('was_sent');
    await vi.waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('doneNoCall'));
  });

  it('an item that cannot be decided yet stays on the list, and nobody is told that it was handled', async () => {
    h.reply = { status: 409, body: { code: 'not_yet' } };
    await click('was_sent');
    await vi.waitFor(() => expect(h.toast.info).toHaveBeenCalledWith('notYet'));
    expect(rowOf(panel())).not.toBeNull();
    expect(h.toast.info).not.toHaveBeenCalledWith('gone');
  });

  it('an item decided meanwhile leaves the list', async () => {
    h.reply = { status: 409, body: { code: 'not_open' } };
    await click('was_sent');
    await vi.waitFor(() => expect(h.toast.info).toHaveBeenCalledWith('gone'));
    expect(rowOf(panel())).toBeNull();
  });
});
