// The default alerts for new members card (v3.0-g); React's hooks are a small stand-in, as in message-sound-card.test.tsx.
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const r = { slots: [] as { value: unknown }[], index: 0, effects: 0 };
  return {
    r,
    fetch: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn() },
    useState(init: unknown) {
      const s = (r.slots[r.index++] ??= { value: init });
      return [s.value, (v: unknown) => void (s.value = v)];
    },
    // Only the first render's effects run: the account never changes here.
    useEffect(fn: () => unknown) { if (r.effects++ === 0) fn(); },
  };
});
vi.mock('react', async (original) => ({ ...(await original<typeof import('react')>()), useState: h.useState, useEffect: h.useEffect }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: h.toast }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a' }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import { AlertChannelTable } from './alert-channel-table';
import { MemberAlertDefaultsCard } from './member-alert-defaults-card';

type Props = Record<string, unknown> & { children?: ReactNode; control?: ReactNode };
/** Every element of the rendered card, controls passed as props included. */
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...elements(element.props.control), ...elements(element.props.children)];
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const Card = MemberAlertDefaultsCard;
const render = () => { h.r.index = 0; return elements(Card()); };
const find = (label: string) => render().find((e) => e.props['aria-label'] === label)!;
const table = () => render().find((e) => e.type === AlertChannelTable);
const toggle = (label: string, on: boolean) => (find(label).props.onCheckedChange as (on: boolean) => void)(on);

const events = [{ event: 'mention', in_app: true, email: true, push: true }, { event: 'sla_breach', in_app: true, email: true, push: false }];
const defaults = { events: [{ ...events[0], email: false }], sound: false, sound_volume: 30 };
const view = (over: object = {}) => ({ defaults: null, since: null, events, email_available: true, push_available: true, ...over });
const start = async (answer: Response) => { h.fetch.mockResolvedValueOnce(answer); render(); await settle(); };
const saved = (call = 1) => JSON.parse(h.fetch.mock.calls[call][1].body);

beforeEach(() => {
  h.r.slots = [];
  h.r.effects = 0;
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (_url: string, init: { body: string }) => Response.json(view(JSON.parse(init.body))));
});

describe('MemberAlertDefaultsCard', () => {
  it.each([403, 404, 500])('renders nothing on %i', async (status) => {
    await start(new Response('{}', { status }));
    expect(render()).toEqual([]);
  });

  it('starts from the built-in events when turned on, and removes them when turned off', async () => {
    await start(Response.json(view()));
    expect(table()).toBeUndefined();
    toggle('enable', true);
    await settle();
    expect(saved()).toEqual({ defaults: { events, sound: false, sound_volume: 70 } });
    expect(table()).toBeDefined();
    toggle('enable', false);
    await settle();
    expect(saved(2)).toEqual({ defaults: null });
    expect(table()).toBeUndefined();
  });

  it('sends the whole object for one change, with the built-in choice for an event that was not stored', async () => {
    await start(Response.json(view({ defaults })));
    expect(table()!.props.rows).toEqual([defaults.events[0], events[1]]);
    (table()!.props.onChange as (e: string, c: string, v: boolean) => void)('sla_breach', 'push', true);
    expect(table()!.props.saving).toBe(true);
    await settle();
    expect(saved()).toEqual({ defaults: { events: [defaults.events[0], { ...events[1], push: true }], sound: false, sound_volume: 30 } });
    toggle('sound', true);
    await settle();
    expect(saved(2).defaults).toMatchObject({ sound: true, sound_volume: 30 });
  });

  it('keeps what is stored when a save fails', async () => {
    await start(Response.json(view({ defaults })));
    h.fetch.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    toggle('sound', true);
    await settle();
    expect(find('sound').props.checked).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith('failed');
  });
});
