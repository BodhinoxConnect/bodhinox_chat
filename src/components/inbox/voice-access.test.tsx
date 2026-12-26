// A02 (201): when the inbox asks whether the voice note may still be heard, and what an expired Instagram note does. No DOM
// in the unit suite: state and effects are kept here, as in product-inquiry-card.test.tsx.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import type { Message } from '@/types';

const h = vi.hoisted(() => ({
  effects: [] as { run: () => unknown; deps: unknown[] }[], cells: [] as unknown[], next: 0,
  answer: { data: null, error: null } as { data: unknown; error: { code?: string; message: string } | null },
  onGone: undefined as undefined | (() => void),
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = value; }];
  };
  const useEffect = (run: () => unknown, deps: unknown[]) => { h.effects.push({ run, deps }); };
  return { ...actual, default: { ...actual, useEffect, useState }, useEffect, useState };
});
vi.mock('@/lib/data/client', () => ({
  createClient: () => {
    const query = { select: () => query, eq: () => query, maybeSingle: async () => h.answer };
    return { from: () => query };
  },
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));
vi.mock('./voice-player', async (original) => ({
  ...(await original<typeof import('./voice-player')>()),
  VoiceNotePlayer: ({ onGone }: { onGone?: () => void }) => { h.onGone = onGone; return <i data-voice-note />; },
}));

import { MessageBubble } from './message-bubble';
import { useVoiceAccess } from './voice-access';
import { VoicePlayer, VoicePlayerProvider } from './voice-player';

beforeEach(() => { h.effects = []; h.cells = []; h.next = 0; });

/** Renders the hook and runs the effects whose values changed; true while the note plays on. */
async function playsOn(live: boolean[], answer: typeof h.answer) {
  h.answer = answer;
  vi.stubGlobal('document', { querySelectorAll: () => [] });
  const sound = { addEventListener: () => {}, play: async () => {}, pause: () => {}, removeAttribute: () => {}, load: () => {} };
  const player = new VoicePlayer(() => sound as unknown as HTMLAudioElement);
  const Probe = ({ live }: { live: boolean }) => { useVoiceAccess(player, 0, live); return null; };
  let before: unknown[][] = [];
  for (const [i, value] of live.entries()) {
    h.effects = [];
    renderToStaticMarkup(<Probe live={value} />);
    if (i === 1) player.play({ id: 'a', conversationId: 'c1', url: '/a', marked: false });
    for (const [n, { run, deps }] of h.effects.entries()) if (deps.some((dep, d) => !Object.is(dep, before[n]?.[d]))) run();
    before = h.effects.map(({ deps }) => deps);
    await new Promise((resolve) => setTimeout(resolve));
  }
  vi.unstubAllGlobals();
  return player.state.note !== null;
}

it('asks at once when live updates end: a removed member or a revoked session stops the note', async () => {
  const refused = (code: string) => ({ data: null, error: { code, message: 'x' } });
  expect(await playsOn([true, false], refused('UNAUTHENTICATED'))).toBe(false);
  expect(await playsOn([true, false], refused('FORBIDDEN'))).toBe(false);
  expect(await playsOn([true, false], { data: null, error: null })).toBe(false);
  // Still connected: nothing is asked.
  expect(await playsOn([true, true], refused('UNAUTHENTICATED'))).toBe(true);
});

it('plays on when only the connection dropped, or the message is still there', async () => {
  expect(await playsOn([true, false], { data: null, error: { message: 'Failed to fetch' } })).toBe(true);
  expect(await playsOn([true, false], { data: null, error: { code: 'TRANSPORT_ERROR', message: 'x' } })).toBe(true);
  expect(await playsOn([true, false, true], { data: { media_url: '/a' }, error: null })).toBe(true);
});

it('an Instagram note whose address has expired becomes the sentence that says so', () => {
  const message = { id: 'm', conversation_id: 'c1', sender_type: 'customer', content_type: 'audio', media_url: 'https://cdn.example/a', status: 'delivered', created_at: '2026-01-01T12:00:00Z' } as Message;
  const draw = () => {
    h.next = 0;
    return renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <VoicePlayerProvider value={new VoicePlayer()}><MessageBubble message={message} channel="instagram" /></VoicePlayerProvider>
      </NextIntlClientProvider>);
  };
  expect(draw()).toContain('data-voice-note');
  h.onGone!();
  expect(draw()).not.toContain('data-voice-note');
  expect(draw()).toContain(en.Inbox.channel.mediaUnavailable);
});
