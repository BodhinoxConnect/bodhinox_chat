// The message sound card (v3.0-g). The unit suite has no DOM: React's hooks are a small stand-in and the card's elements are used directly.
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const r = { slots: [] as { value: unknown }[], index: 0, effects: 0 };
  return {
    r,
    fetch: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn() },
    unlock: vi.fn(),
    play: vi.fn(),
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
vi.mock('@/lib/notifications/message-sound-store', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/message-sound-store')>()), unlockMessageSound: h.unlock, playMessageSound: h.play,
}));

import { MESSAGE_SOUND_EVENT } from '@/lib/notifications/message-sound-store';
import { MessageSoundCard } from './message-sound-card';

type Props = Record<string, unknown> & { children?: ReactNode; control?: ReactNode };
/** Every element of the rendered card, controls passed as props included. */
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...elements(element.props.control), ...elements(element.props.children)];
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const Card = MessageSoundCard;
const render = (initial = { enabled: true, volume: 40 }) => { h.r.index = 0; return elements(Card({ initial })); };
const find = (label: string, all = render()) => all.find((e) => e.props['aria-label'] === label)!;
const dispatched = vi.fn();
const body = (call: number) => JSON.parse(h.fetch.mock.calls[call][1].body);

beforeEach(() => {
  h.r.slots = [];
  h.fetch.mockImplementation(async (_url: string, init: { body: string }) => Response.json({ message_sound: JSON.parse(init.body) }));
  vi.stubGlobal('window', { dispatchEvent: dispatched });
});

describe('MessageSoundCard', () => {
  it('saves the switch, moves it only after the save, and tells this tab', async () => {
    const off = { enabled: false, volume: 40 };
    expect(find('volume', render(off))).toBeUndefined();
    (find('toggle', render(off)).props.onCheckedChange as (on: boolean) => void)(true);
    expect(find('toggle', render(off)).props).toMatchObject({ checked: false, disabled: true });
    await settle();
    expect(h.fetch).toHaveBeenCalledWith('/api/notifications/sound', expect.objectContaining({ method: 'PUT' }));
    expect(body(0)).toEqual({ enabled: true, volume: 40 });
    expect(find('toggle', render(off)).props).toMatchObject({ checked: true, disabled: false });
    expect(dispatched.mock.calls[0][0]).toMatchObject({ type: MESSAGE_SOUND_EVENT, detail: { enabled: true, volume: 40 } });
    expect(h.toast.success).toHaveBeenCalledWith('saved');
  });

  it('saves the volume on release, and only when it changed', async () => {
    (find('volume').props.onPointerUp as () => void)();
    expect(h.fetch).not.toHaveBeenCalled();
    (find('volume').props.onChange as (e: unknown) => void)({ target: { value: '80' } });
    expect(h.fetch).not.toHaveBeenCalled();
    (find('volume').props.onPointerUp as () => void)();
    await settle();
    expect(body(0)).toEqual({ enabled: true, volume: 80 });
    (find('volume').props.onKeyUp as () => void)();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('unlocks and then plays the sound on Test, at the volume shown', () => {
    (render().find((e) => e.props.children === 'test')!.props.onClick as () => void)();
    expect(h.play).toHaveBeenCalledWith(40);
    expect(h.unlock.mock.invocationCallOrder[0]).toBeLessThan(h.play.mock.invocationCallOrder[0]);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('keeps the stored values when a save fails', async () => {
    h.fetch.mockImplementation(async () => new Response('{}', { status: 500 }));
    (find('volume').props.onChange as (e: unknown) => void)({ target: { value: '90' } });
    (find('volume').props.onKeyUp as () => void)();
    await settle();
    expect(find('volume').props.value).toBe(40);
    (find('toggle').props.onCheckedChange as (on: boolean) => void)(false);
    await settle();
    expect(find('toggle').props.checked).toBe(true);
    expect(h.toast.error).toHaveBeenCalledTimes(2);
    expect(dispatched).not.toHaveBeenCalled();
  });
});
