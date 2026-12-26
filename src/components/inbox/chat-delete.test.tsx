// A01 225: the two menu entries, what the window says, and the call behind its button.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), success: vi.fn(), error: vi.fn(), dialog: null as null | Record<string, unknown> }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenuItem: ({ children }: { children: ReactNode }) => <button>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: (props: Record<string, unknown>) => { h.dialog = props; return null; } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));

import en from '../../../messages/en.json';
import type { ChatDeleteAction } from '@/lib/inbox/chat-delete';
import { ChatDeleteDialog, ChatDeleteItems } from './chat-delete';

const t = en.Inbox.chatDelete;
const render = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={{ Inbox: en.Inbox }} timeZone="UTC">{node}</NextIntlClientProvider>);
const dialog = (action: ChatDeleteAction | null, voice = false) => {
  render(<ChatDeleteDialog conversationId="c1" action={action} voice={voice} onClose={() => {}} />);
  return h.dialog as unknown as { open: boolean; title: string; body: string; confirmLabel: string; destructive: boolean; onConfirm: () => Promise<void> };
};

beforeEach(() => { h.fetch.mockReset(); h.success.mockReset(); h.error.mockReset(); });

it('offers both actions', () => {
  const html = render(<ChatDeleteItems onAsk={() => {}} />);
  expect(html).toContain('Clear messages');
  expect(html).toContain('Delete chat');
});

it('says that it is permanent and what stays', () => {
  expect(dialog(null).open).toBe(false);
  for (const action of ['clear', 'delete'] as const) {
    const shown = dialog(action);
    expect(shown).toMatchObject({ open: true, destructive: true, title: t[`${action}Title`], confirmLabel: t[action] });
    expect(shown.body).toContain('permanent and cannot be undone');
    expect(shown.body).toMatch(/orders, tickets, tasks and payments stay/);
  }
});

it('adds that calls stay only in a workspace with AI calls (ca2-e), and changes no other word', () => {
  for (const action of ['clear', 'delete'] as const) {
    expect(dialog(action).body).toBe(t[`${action}Body`]);
    expect(dialog(action, true).body).toBe(`${t[`${action}Body`]} Calls, their recordings and transcripts stay.`);
  }
});

it('sends the asked action and says whether it was accepted', async () => {
  h.fetch.mockResolvedValueOnce(new Response('{}', { status: 202 })).mockResolvedValueOnce(new Response('{}', { status: 403 })).mockRejectedValueOnce(new Error('offline'));
  await dialog('delete').onConfirm();
  expect(h.fetch.mock.calls[0][0]).toBe('/api/conversations/c1/erase');
  expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toEqual({ action: 'delete' });
  expect(h.success).toHaveBeenCalledWith(t.deleteStarted);
  await dialog('clear').onConfirm();
  await dialog('clear').onConfirm();
  expect(h.error.mock.calls).toEqual([[t.failed], [t.failed]]);
  expect(h.success).toHaveBeenCalledTimes(1);
});
