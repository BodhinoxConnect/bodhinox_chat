// v3.4-c: when the open chat reads its translations: a message that arrives, a waiting one, a chat that is left, and the switch off.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import { mount } from '@/test/hook-runner';
import { POLL_MS } from '../transcripts/use-thread-transcripts';
import { forgetServer, shouldPollTranslations, TRANSLATE_POLL_LIMIT_MS, useThreadTranslations, type TranslationsAnswer } from './use-thread-translations';

const NOW = Date.parse('2026-12-30T10:00:00Z');
const message = (id: string, msAgo = 0, content_type = 'text') => ({ id, sender_type: 'customer', content_type, created_at: new Date(NOW - msAgo).toISOString() });
const row = (message_id: string, status: 'pending' | 'ready' = 'ready') => ({ message_id, status, language: 'en', text: status === 'ready' ? `Text ${message_id}` : null });
const answer = (translations: ReturnType<typeof row>[] = [], over: Partial<TranslationsAnswer> = {}): TranslationsAnswer =>
  ({ translations, auto_translate: null, active: true, can_change: true, ...over });
const reads = () => h.authFetch.mock.calls.filter(([, init]) => init?.method !== 'PUT').map(([url]) => String(url).split('=')[1]);

function open(chat: string | null, messages: ReturnType<typeof message>[]) {
  const props = { chat, messages, resync: 0 };
  // Called outside a component on purpose: the stand-in plays React's part.
  const run = useThreadTranslations;
  const page = mount(() => run(props.chat, props.messages, props.resync));
  return { ...page, async show(next: Partial<typeof props>) { Object.assign(props, next); page.rerender(); await page.settle(); },
    async pass(ms: number) { for (let left = ms; left > 0; left -= POLL_MS) { vi.advanceTimersByTime(Math.min(left, POLL_MS)); await page.settle(); } } };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  forgetServer();
  h.authFetch.mockReset().mockImplementation(async () => Response.json(answer()));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('follows a message that arrives from no row to its translation, then stops', async () => {
  const page = open('c', [message('old', 3_600_000)]);
  await page.settle();
  await page.pass(POLL_MS * 3);
  expect(reads()).toHaveLength(1);
  for (const rows of [[], [row('new', 'pending')], [row('new')]]) h.authFetch.mockImplementationOnce(async () => Response.json(answer(rows)));
  await page.show({ messages: [message('old', 3_600_000), message('new')] });
  expect(page.result()?.byMessage.has('new')).toBe(false);
  await page.pass(POLL_MS);
  expect(page.result()?.byMessage.get('new')?.status).toBe('pending');
  await page.pass(POLL_MS);
  expect(page.result()?.byMessage.get('new')?.text).toBe('Text new');
  await page.pass(TRANSLATE_POLL_LIMIT_MS);
  expect(reads()).toHaveLength(4);
});

it('gives up after a minute, and then no longer says that it is translating', async () => {
  h.authFetch.mockImplementation(async () => Response.json(answer([row('done'), row('new', 'pending')])));
  const page = open('c', [message('new')]);
  await page.settle();
  await page.pass(TRANSLATE_POLL_LIMIT_MS * 3);
  expect(reads().length).toBeLessThanOrEqual(TRANSLATE_POLL_LIMIT_MS / POLL_MS + 1);
  expect([...page.result()!.byMessage.keys()]).toEqual(['done']);
});

it('asks once while the switch is off, whatever chat is opened next', async () => {
  h.authFetch.mockImplementation(async () => new Response(null, { status: 404 }));
  const page = open('c', [message('new')]);
  await page.settle();
  await page.pass(TRANSLATE_POLL_LIMIT_MS);
  await page.show({ chat: 'd', messages: [message('other')] });
  await page.show({ resync: 1 });
  await page.pass(TRANSLATE_POLL_LIMIT_MS);
  expect(h.authFetch).toHaveBeenCalledOnce();
  expect(page.result()).toBeNull();
});

it('a chat that is no longer the member\'s shows nothing, and the next chat still works', async () => {
  h.authFetch.mockImplementation(async (url: string) => (url.endsWith('=gone') ? new Response(null, { status: 404 }) : Response.json(answer([row('m')]))));
  const page = open('c', [message('m')]);
  await page.settle();
  await page.show({ chat: 'gone' });
  expect(page.result()).toBeNull();
  await page.show({ chat: 'd' });
  expect(page.result()?.byMessage.has('m')).toBe(true);
});

it('never shows one chat in another when the chat is switched while its answer is on the way', async () => {
  let late!: (value: Response) => void;
  h.authFetch.mockImplementation((url: string) => (url.endsWith('=slow') ? new Promise<Response>((resolve) => { late = resolve; }) : Promise.resolve(Response.json(answer([row('d1')])))));
  const page = open('slow', [message('s1')]);
  await page.show({ chat: 'd', messages: [message('d1')] });
  late(Response.json(answer([row('s1')])));
  await page.settle();
  expect([...page.result()!.byMessage.keys()]).toEqual(['d1']);
  await page.pass(TRANSLATE_POLL_LIMIT_MS);
  expect(reads()).toEqual(['slow', 'd']);
  // While the next chat's messages load there is no chat to ask for.
  await page.show({ chat: null });
  expect(page.result()).toBeNull();
  expect(reads()).toHaveLength(2);
});

it('saves the choice with what then applies, and keeps the old one when that failed', async () => {
  const page = open('c', [message('old', 3_600_000)]);
  await page.settle();
  h.authFetch.mockImplementationOnce(async () => new Response(null, { status: 403 }));
  expect(await page.result()!.choose(false)).toBeNull();
  await page.settle();
  expect(page.result()).toMatchObject({ choice: null, active: true });
  h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    Response.json(init?.method === 'PUT' ? { auto_translate: false, active: false } : answer([], { auto_translate: false, active: false })));
  expect(await page.result()!.choose(false)).toEqual({ active: false });
  await page.settle();
  expect(page.result()).toMatchObject({ choice: false, active: false });
  expect(h.authFetch).toHaveBeenCalledWith('/api/conversations/c/auto-translate', expect.objectContaining({ method: 'PUT', body: '{"auto_translate":false}' }));
});

it('reads again only while there is something to wait for', () => {
  const fresh = { id: 'new', createdAt: new Date(NOW - 1_000).toISOString() };
  const poll = (value: Parameters<typeof shouldPollTranslations>[0], newest: typeof fresh | null = fresh) => shouldPollTranslations(value, newest, NOW);
  expect(poll(null)).toBe(true);
  expect(poll('gone')).toBe(false);
  expect(poll(answer())).toBe(true);
  expect(poll(answer(), null)).toBe(false);
  expect(poll(answer([row('new')]))).toBe(false);
  expect(poll(answer([], { active: false }))).toBe(false);
  expect(poll(answer([row('other', 'pending')], { active: false }))).toBe(true);
  expect(poll(answer(), { id: 'new', createdAt: new Date(NOW - TRANSLATE_POLL_LIMIT_MS).toISOString() })).toBe(false);
});
