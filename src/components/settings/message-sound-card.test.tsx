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
    useRef(init: unknown) { return (r.slots[r.index++] ??= { value: { current: init } }).value; },
    // Only the first render's effects run.
    useEffect(fn: () => unknown) { if (r.effects++ === 0) fn(); },
  };
});
vi.mock('react', async (original) => ({ ...(await original<typeof import('react')>()), useState: h.useState, useRef: h.useRef, useEffect: h.useEffect }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: h.toast }));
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
let heard: Record<string, (event: unknown) => void> = {};
const body = (call: number) => JSON.parse(h.fetch.mock.calls[call][1].body);

beforeEach(() => {
  h.r.slots = [];
  h.r.effects = 0;
  heard = {};
  h.unlock.mockResolvedValue(undefined);
  h.fetch.mockImplementation(async (_url: string, init: { body: string }) => Response.json({ message_sound: JSON.parse(init.body) }));
  vi.stubGlobal('window', { dispatchEvent: dispatched, addEventListener: (type: string, fn: (event: unknown) => void) => { heard[type] = fn; } });
});

describe('MessageSoundCard', () => {
  it('saves the switch, moves it only after the save, and tells this tab', async () => {
    const off = { enabled: false, volume: 40 };
    expect(find('volume', render(off))).toBeUndefined();
    (find('toggle', render(off)).props.onCheckedChange as (on: boolean) => void)(true);
    // In the click itself: this is the gesture that lets the tab play.
    expect(h.unlock).toHaveBeenCalledTimes(1);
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
    (find('volume').props.onBlur as () => void)();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('unlocks and then plays the sound on Test, at the volume shown', async () => {
    (render().find((e) => e.props.children === 'test')!.props.onClick as () => void)();
    // Not before the browser has answered.
    expect(h.play).not.toHaveBeenCalled();
    await settle();
    expect(h.play).toHaveBeenCalledWith(40);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('keeps the stored values when a save fails', async () => {
    h.fetch.mockImplementation(async () => new Response('{}', { status: 500 }));
    (find('volume').props.onChange as (e: unknown) => void)({ target: { value: '90' } });
    (find('volume').props.onPointerUp as () => void)();
    await settle();
    expect(find('volume').props.value).toBe(40);
    (find('toggle').props.onCheckedChange as (on: boolean) => void)(false);
    await settle();
    expect(find('toggle').props.checked).toBe(true);
    expect(h.toast.error).toHaveBeenCalledTimes(2);
    expect(dispatched).not.toHaveBeenCalled();
  });

  const move = (value: number) => (find('volume').props.onChange as (e: unknown) => void)({ target: { value: String(value) } });
  const slider = (name: 'onPointerUp' | 'onBlur' | 'onKeyUp') => (find('volume').props[name] as () => void)();

  it('saves once when the slider is released and then left before the answer', async () => {
    move(80);
    slider('onPointerUp');
    slider('onBlur');
    await settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.toast.success).toHaveBeenCalledTimes(1);
  });

  it('saves once for a run of arrow keys, and at once when the slider is left', async () => {
    vi.useFakeTimers();
    try {
      for (const value of [50, 60, 70]) { move(value); slider('onKeyUp'); }
      vi.advanceTimersByTime(399);
      expect(h.fetch).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(body(0).volume).toBe(70);
      await settle();
      move(80);
      slider('onKeyUp');
      slider('onBlur');
      await settle();
      vi.advanceTimersByTime(1_000);
      expect(h.fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a change made during a save after it, and a failed older save does not undo it', async () => {
    let fail = () => {};
    h.fetch.mockImplementationOnce(() => new Promise((resolve) => { fail = () => resolve(new Response('{}', { status: 500 })); }));
    move(80);
    slider('onPointerUp');
    move(20);
    slider('onPointerUp');
    expect(h.fetch).toHaveBeenCalledTimes(1);
    fail();
    await settle();
    await settle();
    expect(body(1)).toEqual({ enabled: true, volume: 20 });
    expect(find('volume').props.value).toBe(20);
    expect(h.toast.error).not.toHaveBeenCalled();
    slider('onBlur');
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it('follows a choice saved in another tab, so a later volume change does not turn the sound on again', async () => {
    render();
    heard[MESSAGE_SOUND_EVENT]({ detail: { enabled: false, volume: 60 } });
    expect(find('toggle').props.checked).toBe(false);
    (find('toggle').props.onCheckedChange as (on: boolean) => void)(true);
    await settle();
    expect(body(0)).toEqual({ enabled: true, volume: 60 });
  });
});
