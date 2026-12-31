// A04 (229): what closing with a reason sends and when it asks. The window itself is in e2e/inbox-close-reasons.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, plain } = vi.hoisted(() => ({ authFetch: vi.fn(), plain: { value: { data: null as unknown, error: null as unknown } } }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original<typeof import('react')>()));
vi.mock('@/lib/auth/client', () => ({ authFetch, createAuthClient: () => ({}) }));
vi.mock('@/lib/data/client', () => ({ createClient: () => ({ from: () => ({ update: () => ({ eq: () => ({ select: async () => plain.value }) }) }) }) }));

import type { CloseReason } from '@/lib/inbox/close-reasons-contract';
import { mount } from '@/test/hook-runner';
import { asksReason, closeResultOf, loadCloseReasons, PLAIN_CLOSING, useChatClosing, type CloseResult } from './close-reason-dialog';
import { closeConversation, closesOnServer, resolveWithFollowUps } from './resolve-api';

const reason = (id: string, over: Partial<CloseReason> = {}): CloseReason => ({ id, name: `Reason ${id}`, position: 0, archived: false, ...over });
const reply = (status: number, body: unknown) => authFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

beforeEach(() => authFetch.mockReset());

describe('when to ask', () => {
  it('always when a reason is required, otherwise only when it is wanted and there is one to choose', () => {
    expect(asksReason(null)).toBe(false);
    expect(asksReason({ mode: 'off', reasons: [reason('a')] })).toBe(false);
    expect(asksReason({ mode: 'ask', reasons: [reason('a')] })).toBe(true);
    expect(asksReason({ mode: 'ask', reasons: [] })).toBe(false);
    expect(asksReason({ mode: 'compulsory', reasons: [] })).toBe(true);
  });
  it('offers the reasons in use in the server\'s order and none that is archived; a failed read is an error', async () => {
    reply(200, { mode: 'ask', reasons: [reason('b'), reason('a', { position: 1 }), reason('c', { archived: true })] });
    expect((await loadCloseReasons()).reasons.map((one) => one.id)).toEqual(['b', 'a']);
    reply(500, {});
    await expect(loadCloseReasons()).rejects.toThrow();
  });
  it('knows the two refusals the window can answer', () => {
    expect(['close_reason_required', 'invalid_close_reason', 'not_found', undefined].map(closeResultOf))
      .toEqual(['close_reason_required', 'invalid_close_reason', 'failed', 'failed']);
  });
  it('without the feature the save runs once, with no reason and no request of its own', async () => {
    const save = vi.fn().mockResolvedValue('done');
    expect(await PLAIN_CLOSING.close({}, save)).toBe(true);
    expect(save.mock.calls).toEqual([[null]]);
    expect(await PLAIN_CLOSING.close({}, async () => 'close_reason_required')).toBe(false);
    expect(authFetch).not.toHaveBeenCalled();
  });
});

describe('closing on the server', () => {
  it('is used with a resolve switch or the closing reasons, else the plain save', () => {
    const features = { spam: false, whatsapp_block: false };
    expect([null, features, { ...features, resolve_actions: true as const }, { ...features, close_reasons: true as const }].map(closesOnServer)).toEqual([false, false, true, true]);
  });
  it('sends the reason only when there is one, and passes a refusal on', async () => {
    reply(200, { handed_back: true, assigned_agent_id: null, bot_paused: false });
    expect(await resolveWithFollowUps('c1')).toMatchObject({ ok: true, handedBack: true });
    expect(authFetch.mock.calls[0]).toEqual(['/api/conversations/c1/resolve', { method: 'POST' }]);
    reply(200, { handed_back: false });
    expect(await resolveWithFollowUps('c1', 'r1')).toMatchObject({ ok: true, handedBack: false });
    expect(JSON.parse(authFetch.mock.calls[1][1].body)).toEqual({ close_reason_id: 'r1' });
    reply(409, { code: 'close_reason_required' });
    expect(await resolveWithFollowUps('c1')).toEqual({ ok: false, result: 'close_reason_required' });
    reply(400, { code: 'invalid_close_reason' });
    expect(await resolveWithFollowUps('c1', 'gone')).toEqual({ ok: false, result: 'invalid_close_reason' });
    authFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await resolveWithFollowUps('c1')).toEqual({ ok: false, result: 'failed' });
  });
});

describe('the window', () => {
  /** An answer that comes when the test says so. */
  const held = <T,>() => {
    let give!: (value: T) => void;
    return { promise: new Promise<T>((resolve) => { give = resolve; }), give };
  };
  const answer = (mode: string, ...reasons: CloseReason[]) => new Response(JSON.stringify({ mode, reasons }));
  /** The hook as the inbox holds it, with the chat that is open. */
  const start = async (on = true, chat = 'A') => {
    const open = { chat };
    const view = mount(() => {
      const { closing, window: shown } = useChatClosing(on, open.chat);
      const props = shown.props as { ask: { target: { chatId?: string }; loading: boolean; note?: string; list: { reasons: CloseReason[] } | null } | null; onPick: (id: string | null) => void; onRetry: () => void; onCancel: () => void };
      return { close: closing.close, ...props };
    });
    await view.settle();
    return { ...view, async open(next: string) { open.chat = next; view.rerender(); await view.settle(); } };
  };

  beforeEach(() => vi.stubGlobal('document', { activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} }));
  afterEach(() => vi.unstubAllGlobals());

  it('cancelled while the reasons are read again, it stays closed and the next one is left alone', async () => {
    authFetch.mockResolvedValueOnce(answer('compulsory', reason('gone')));
    const view = await start();
    const first = view.result().close({ chatId: 'A' }, async () => 'invalid_close_reason');
    await view.settle();
    const again = held<Response>();
    authFetch.mockReturnValue(again.promise);
    view.result().onPick('gone');
    await view.settle();
    expect(view.result().ask).toMatchObject({ loading: true, note: 'invalid_close_reason' });
    view.result().onCancel();
    expect(await first).toBe(false);
    await view.settle();
    expect(view.result().ask).toBeNull();
    const second = view.result().close({ chatId: 'A' }, async () => 'done');
    await view.settle();
    again.give(answer('compulsory', reason('new')));
    await view.settle();
    // The window of the second try, without the note of the first.
    expect(view.result().ask?.note).toBeUndefined();
    view.result().onPick('new');
    expect(await second).toBe(true);
    await view.settle();
    expect(view.result().ask).toBeNull();
  });

  it('Try again of a cancelled window neither brings it back nor closes the chat', async () => {
    authFetch.mockResolvedValueOnce(new Response('{}', { status: 500 })).mockResolvedValueOnce(new Response('{}', { status: 500 }));
    const view = await start();
    const save = vi.fn(async (): Promise<CloseResult> => 'done');
    const closed = view.result().close({ chatId: 'A' }, save);
    await view.settle();
    expect(view.result().ask?.list).toBeNull();
    const again = held<Response>();
    authFetch.mockReturnValue(again.promise);
    view.result().onRetry();
    view.result().onCancel();
    expect(await closed).toBe(false);
    again.give(answer('off'));
    await view.settle();
    expect(view.result().ask).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('goes when another chat was opened during a save that then fails', async () => {
    authFetch.mockImplementation(async () => answer('ask', reason('a')));
    for (const result of ['failed', 'close_reason_required'] as const) {
      const view = await start();
      const save = held<CloseResult>();
      const closed = view.result().close({ chatId: 'A' }, () => save.promise);
      await view.settle();
      view.result().onPick('a');
      await view.open('B');
      expect(view.result().ask).not.toBeNull();
      save.give(result);
      expect(await closed).toBe(false);
      await view.settle();
      expect(view.result().ask).toBeNull();
    }
  });

  it('does not open over another chat after a slow save or a slow read', async () => {
    authFetch.mockImplementation(async () => answer('off'));
    const view = await start();
    const save = held<CloseResult>();
    const closed = view.result().close({ chatId: 'A' }, () => save.promise);
    await view.open('B');
    save.give('close_reason_required');
    expect(await closed).toBe(false);
    const again = held<Response>();
    authFetch.mockReturnValue(again.promise);
    const second = view.result().close({ chatId: 'B' }, async () => 'close_reason_required');
    await view.open('A');
    again.give(answer('compulsory', reason('a')));
    expect(await second).toBe(false);
    await view.settle();
    expect(view.result().ask).toBeNull();
  });

  it('a refusal that came while another chat was open opens nothing later, back in the first chat, which asks again when closed', async () => {
    authFetch.mockImplementation(async () => answer('off'));
    const view = await start();
    const save = held<CloseResult>();
    const closed = view.result().close({ chatId: 'A' }, () => save.promise);
    await view.open('B');
    const again = held<Response>();
    authFetch.mockReturnValue(again.promise);
    save.give('close_reason_required');
    await view.settle();
    await view.open('A');
    again.give(answer('compulsory', reason('a')));
    await view.settle();
    expect(view.result().ask).toBeNull();
    expect(await closed).toBe(false);
    void view.result().close({ chatId: 'A' }, async () => 'done');
    await view.settle();
    expect(view.result().ask?.list?.reasons).toHaveLength(1);
  });

  it('opens when the plain save is refused before the inbox knows what is on', async () => {
    const view = await start(false);
    expect(authFetch).not.toHaveBeenCalled();
    authFetch.mockResolvedValueOnce(answer('compulsory', reason('a')));
    plain.value = { data: null, error: { code: 'close_reason_required' } };
    const closed = view.result().close({ chatId: 'A' }, async (id) => {
      const done = await closeConversation('A', id, null);
      return done.ok ? 'done' : done.result;
    });
    await view.settle();
    expect(view.result().ask).toMatchObject({ note: 'close_reason_required', list: { reasons: [{ id: 'a' }] } });
    // With a reason it goes through the server, whatever the inbox knows.
    reply(200, { handed_back: false });
    view.result().onPick('a');
    expect(await closed).toBe(true);
    expect(authFetch.mock.calls.map(([url]) => url)).toContain('/api/conversations/A/resolve');
  });

  it('a plain save that fails for another reason, or changes nothing, is only a failure', async () => {
    plain.value = { data: null, error: { code: 'FORBIDDEN' } };
    expect(await closeConversation('A', null, null)).toEqual({ ok: false, result: 'failed' });
    plain.value = { data: [], error: null };
    expect(await closeConversation('A', null, null)).toEqual({ ok: false, result: 'failed' });
    plain.value = { data: [{ id: 'A' }], error: null };
    expect(await closeConversation('A', null, null)).toMatchObject({ ok: true, handedBack: false });
  });

  it('reads mode and reasons again when the member comes back to the tab, only with the feature', async () => {
    const listen = vi.fn();
    vi.stubGlobal('document', { activeElement: null, visibilityState: 'visible', addEventListener: listen, removeEventListener: () => {} });
    await start(false);
    expect(listen).not.toHaveBeenCalled();
    authFetch.mockImplementation(async () => answer('off'));
    const view = await start();
    authFetch.mockImplementation(async () => answer('ask', reason('a')));
    listen.mock.calls[0][1]();
    await view.settle();
    void view.result().close({ chatId: 'A' }, async () => 'done');
    await view.settle();
    expect(view.result().ask?.list?.reasons).toHaveLength(1);
  });
});
