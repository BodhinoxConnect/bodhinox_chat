// v3.0-b "Show notes only": what the open thread shows, and everything that ends the mode. A member who sends something,
// or jumps to a message, must see it. The hook runs for real in one render, step by step (Probe); no browser is needed.
import React, { useRef, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ forced: null as boolean | null }));
const { open } = vi.hoisted(() => ({ open: ({ children }: { children?: unknown }) => children as never }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, canSendMessages: true, accountRole: 'agent', accountId: 'a1' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/ui/dropdown-menu', async (original) => {
  const real = await original<Record<string, unknown>>();
  const item = ({ children, ...props }: { children?: ReactNode; 'data-thread-notes-only'?: boolean }) =>
    <div data-thread-notes-only={props['data-thread-notes-only']}>{children}</div>;
  return { ...Object.fromEntries(Object.keys(real).map((name) => [name, open])), DropdownMenuItem: item };
});
vi.mock('./message-composer', () => ({ MessageComposer: () => <div data-composer />, CHAT_MEDIA_BUCKET: 'chat-media' }));
vi.mock('./notes/inline-notes', () => ({
  useThreadNotes: () => ({ notes: [{ id: 'n1', body: 'call him back', created_at: '2027-03-01T11:00:00Z' }], add: async () => true }),
  InlineNote: ({ note }: { note: { body: string } }) => <p>{note.body}</p>,
}));
// The thread test sets the mode directly; the hook itself is tested below.
vi.mock('./notes-only', async (original) => {
  const real = await original<typeof import('./notes-only')>();
  return {
    ...real,
    useNotesOnly: (input: Parameters<typeof real.useNotesOnly>[0]) => {
      const mode = real.useNotesOnly(input);
      return h.forced === null ? mode : { ...mode, showNotesOnly: h.forced };
    },
  };
});

import en from '../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { Contact, Conversation, Message } from '@/types';
import type { InboxFeatures } from './inbox-list-api';
import { MessageThread } from './message-thread';
import { NotesOnlyBar, useNotesOnly } from './notes-only';

const words = en.Inbox.messageThread;
const render = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2027-03-02T00:00:00Z')} onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>,
);
const noop = () => {};
beforeEach(() => { h.forced = null; });

describe('the thread', () => {
  const thread = (features: InboxFeatures | null) => render(<MessageThread
    conversation={{ id: 'c1', contact_id: 'p1', status: 'open', channel: 'whatsapp', unread_count: 0 } as unknown as Conversation}
    contact={{ id: 'p1', name: 'Asha', phone: '919876543210' } as unknown as Contact}
    messages={[{ id: 'm1', conversation_id: 'c1', sender_type: 'customer', content_type: 'text', content_text: 'where is my order', status: 'delivered', created_at: '2027-03-01T10:00:00Z' } as Message]}
    onMessagesLoaded={noop} onNewMessage={noop} onUpdateMessage={noop} onStatusChange={noop} onAssignChange={noop} features={features}
  />);
  const ON = { spam: false, whatsapp_block: false, filters_v2: true as const };

  it('offers it only while the server has the feature on', () => {
    for (const features of [null, { spam: true, whatsapp_block: false }]) {
      const html = thread(features);
      expect(html).toContain('where is my order');
      expect(html).not.toContain('data-thread-notes-only');
    }
    const html = thread(ON);
    expect(html).toContain(words.notesOnlyOn);
    expect(html).toContain('where is my order');
    expect(html).toContain('call him back');
    expect(html).not.toContain('data-thread-notes-only-bar');
  });
  it('shows only the notes, the bar and the composer while it is on', () => {
    h.forced = true;
    const html = thread(ON);
    expect(html).toContain('data-thread-notes-only-bar');
    expect(html).toContain(words.showAllMessages);
    expect(html).toContain(words.notesOnlyOff);
    expect(html).toContain('call him back');
    expect(html).toContain('data-composer');
    expect(html).not.toContain('where is my order');
  });
});

it('the bar\'s button is the way back', () => {
  const showAll = vi.fn();
  const find = (node: unknown): { props: { onClick: () => void } } | null => {
    if (!React.isValidElement<{ children?: unknown }>(node)) return null;
    if (node.type === 'button') return node as never;
    return React.Children.toArray(node.props.children as ReactNode).map(find).find(Boolean) ?? null;
  };
  // Called inside a render, since it reads the translations.
  const Capture = () => { const bar = NotesOnlyBar({ onShowAll: showAll }); find(bar)!.props.onClick(); return bar; };
  render(<Capture />);
  expect(showAll).toHaveBeenCalledTimes(1);
});

describe('what ends the mode', () => {
  type Step = { conversationId?: string; ids?: string[]; jumpNonce?: number | null; on?: boolean; press?: 'toggle' | 'showAll' };
  /** Whether only notes show at each step; `press` happens after that step was shown. */
  function run(steps: Step[]): boolean[] {
    const seen: boolean[] = [];
    const record = (at: number, shown: boolean) => { seen[at] = shown; };
    function Probe() {
      const [at, setAt] = useState(0);
      const scrollRef = useRef<HTMLElement | null>(null);
      const followBottomRef = useRef(true);
      const step = steps[Math.min(at, steps.length - 1)];
      const mode = useNotesOnly({
        on: step.on ?? true, conversationId: step.conversationId ?? 'c1', messages: (step.ids ?? ['m1']).map((id) => ({ id })),
        jumpNonce: step.jumpNonce ?? null, scrollRef, followBottomRef,
      });
      if (at < steps.length) {
        record(at, mode.showNotesOnly);
        if (step.press) mode[step.press]();
        setAt(at + 1);
      }
      return null;
    }
    render(<Probe />);
    return seen;
  }
  const START: Step = { press: 'toggle' };

  it('the menu item turns it on and off, Show all messages turns it off, and never on while the feature is off', () => {
    expect(run([START, { press: 'toggle' }, {}])).toEqual([false, true, false]);
    expect(run([START, { press: 'showAll' }, {}])).toEqual([false, true, false]);
    expect(run([{ on: false, press: 'toggle' }, { on: false }, {}])).toEqual([false, false, false]);
  });
  it('another chat ends it, also after coming back', () => {
    expect(run([START, {}, { conversationId: 'c2' }, {}])).toEqual([false, true, false, false]);
  });
  it('sending ends it, also once the message is confirmed; an incoming message does not', () => {
    expect(run([START, { ids: ['m1', 'm2'] }, { ids: ['m1', 'm2', 'temp-1-1'] }, { ids: ['m1', 'm2', 'm3'] }])).toEqual([false, true, false, false]);
    // The customer's message landed after ours in the same update.
    expect(run([START, { ids: ['m1', 'temp-1-1', 'm2'] }])).toEqual([false, false]);
  });
  it('a message that was already failed or sending keeps it on; Retry (a new send) ends it', () => {
    const failed = ['m1', 'temp-1-1', 'temp-1-2'];
    expect(run([{ ids: failed, press: 'toggle' }, { ids: failed }, { ids: ['m1', 'temp-1-1', 'm2'] }, { ids: ['m1', 'temp-1-1', 'm2', 'temp-1-3'] }]))
      .toEqual([false, true, true, false]);
  });
  it('a jump to a message ends it, the same message again too; an earlier jump does not', () => {
    expect(run([{ jumpNonce: 1, press: 'toggle' }, { jumpNonce: 1 }, { jumpNonce: 2 }, { jumpNonce: 2 }])).toEqual([false, true, false, false]);
    expect(run([START, {}, { jumpNonce: 1 }])).toEqual([false, true, false]);
  });
});
