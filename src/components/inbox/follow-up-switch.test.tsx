// The composer keeps one useFollowUps for every chat: opening another chat must close its windows, or a reply
// written for the first is scheduled to the second. No DOM in the unit suite: the hook is called directly.
import type { ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], next: 0 }));
const posted = vi.hoisted(() => [] as { url: string; body: Record<string, unknown> }[]);
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/format/use-formatter', () => ({ useFormatter: () => ({ dateTime: () => '' }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'UTC', zoneShort: 'UTC' }) }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: { body?: string }) => {
    if (init?.body) posted.push({ url, body: JSON.parse(init.body) });
    return Response.json({ reminders: [], scheduled_replies: [] });
  },
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
  };
  return { ...actual, useState, useEffect: () => {}, useCallback: (fn: unknown) => fn };
});

import { useFollowUps } from './follow-up-bar';

type Node = ReactElement<Record<string, unknown>>;
/** Every element in the tree, without rendering any component. */
function all(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  return [node as Node, ...all((node as Node).props.children)];
}
/** What the composer holds for this chat; React runs the hook again when it sets state while rendering, so twice. */
const render = (conversationId: string) => {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- called directly on purpose, on the mocked state above
  const call = () => { h.next = 0; return useFollowUps({ conversationId, channel: 'whatsapp', draftText: 'For A', readOnly: false, scheduleDisabled: false, onScheduled: () => {} }); };
  call();
  const { menuItems, dialogs } = call();
  const nodes = all(dialogs);
  const text = nodes.find((n) => 'data-schedule-message' in n.props)!;
  const reminder = nodes.find((n) => 'conversationId' in n.props)!;
  return {
    open: nodes.find((n) => n !== reminder && 'onOpenChange' in n.props)!.props.open,
    reminderOpen: reminder.props.open,
    text: text.props.value,
    write: text.props.onChange as (event: unknown) => void,
    schedule: all(menuItems).find((n) => 'data-follow-up-schedule' in n.props)!.props.onClick as () => void,
    save: nodes.find((n) => n.props.type === 'button')!.props.onClick as () => void,
  };
};
beforeEach(() => { h.cells = []; posted.length = 0; });

it('schedules what was written for the open chat', async () => {
  render('A').schedule();
  expect(render('A')).toMatchObject({ open: true, text: 'For A' });
  render('A').write({ target: { value: 'Changed for A' } });
  render('A').save();
  await new Promise((done) => setTimeout(done));
  expect(posted).toEqual([{ url: '/api/inbox/scheduled-replies', body: expect.objectContaining({ conversation_id: 'A', content: 'Changed for A' }) }]);
});
it('closes the window and drops its text when another chat opens', () => {
  render('A').schedule();
  expect(render('A').open).toBe(true);
  expect(render('B')).toMatchObject({ open: false, reminderOpen: false, text: '' });
  // Going back does not bring it back either.
  expect(render('A')).toMatchObject({ open: false, text: '' });
});
