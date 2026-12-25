// The browser test call (ca1-e 3.8): every state of TestCallController over a fake browser and a fake room (no DOM, no
// LiveKit), and the panel's markup for each state.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import {
  AGENT_JOIN_MS, browserTestCall, GOODBYE_MS, micReason, TEST_CALL_REASONS, TestCallController, TestCallPanelView,
  type TestCallBrowser, type TestCallState, type TestRoom, type TestRoomHandlers,
} from './test-call-panel';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
/** The library's room, played by the test: real event names, no network. */
const lk = vi.hoisted(() => ({ rooms: [] as unknown[], connect: async () => {} }));
vi.mock('livekit-client', async (original) => {
  const { RoomEvent, Track } = await original<typeof import('livekit-client')>();
  const { EventEmitter } = await import('node:events');
  class Room extends EventEmitter {
    remoteParticipants = new Map();
    localParticipant = { setMicrophoneEnabled: async () => {} };
    canPlaybackAudio = true;
    constructor() { super(); lk.rooms.push(this); }
    connect() { return lk.connect(); }
    async disconnect() {}
  }
  return { Room, RoomEvent, Track };
});

const AGENT = 'aaaaaaaa-3333-4333-8333-333333333333';
const CALL = 'bbbbbbbb-4444-4444-8444-444444444444';
const TOKEN = 'browser.jwt.token';
const STARTED = { call_id: CALL, url: 'wss://bodhinox-test.livekit.cloud', token: TOKEN, expires_in: 120, max_call_seconds: 300 };

const domError = (name: string) => Object.assign(new Error(name), { name });
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

interface Timer { fn: () => void; at: number; every: number | null }

/** A browser the test drives: a clock it moves, a microphone it grants or refuses, a server and a room it plays. */
function fakeBrowser(options: {
  mic?: () => Promise<unknown>; start?: () => Response | Promise<Response>; connect?: (handlers: TestRoomHandlers) => Promise<void>; enableMic?: () => Promise<void>;
  detail?: () => Response;
} = {}) {
  let now = 1_000_000, next = 1;
  const timers = new Map<number, Timer>();
  const requests: { url: string; init?: RequestInit }[] = [];
  const stopped = vi.fn();
  const room = { enableMic: vi.fn(options.enableMic ?? (async () => {})), startAudio: vi.fn(async () => {}), disconnect: vi.fn(async () => {}) } satisfies TestRoom;
  let handlers: TestRoomHandlers | null = null;
  const connect = vi.fn(async (_url: string, _token: string, given: TestRoomHandlers) => {
    handlers = given;
    await options.connect?.(given);
    return room;
  });
  const browser: TestCallBrowser = {
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url === '/api/voice/test-calls') return (options.start ?? (() => reply(201, STARTED)))();
      if (url.endsWith('/end')) return reply(200, { ended: true });
      return (options.detail ?? (() => reply(200, { status: 'completed', reason: 'agent_ended' })))();
    },
    getMic: async () => {
      await options.mic?.();
      return { getTracks: () => [{ stop: stopped }] };
    },
    connect,
    now: () => now,
    setTimeout: (fn, ms) => { timers.set(next, { fn, at: now + ms, every: null }); return next++; },
    clearTimeout: (handle) => { timers.delete(handle as number); },
    setInterval: (fn, ms) => { timers.set(next, { fn, at: now + ms, every: ms }); return next++; },
    clearInterval: (handle) => { timers.delete(handle as number); },
  };
  /** Moves the clock and runs what is due, in time order. */
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at;
      if (due[1].every === null) timers.delete(due[0]);
      else due[1].at += due[1].every;
      due[1].fn();
      await settle();
    }
    now = until;
  };
  const controller = new TestCallController(browser, AGENT);
  const seen: TestCallState['phase'][] = [];
  controller.subscribe(() => { if (seen.at(-1) !== controller.getState().phase) seen.push(controller.getState().phase); });
  return {
    controller, room, connect, requests, stopped, advance, seen, timers,
    room$: () => handlers!,
    posts: (suffix: string) => requests.filter((request) => request.url.endsWith(suffix) && request.init?.method === 'POST'),
  };
}

/** A test in which the AI has joined and the member is talking. */
async function talking(options: Parameters<typeof fakeBrowser>[0] = {}) {
  const fake = fakeBrowser(options);
  await fake.controller.start();
  fake.room$().onAgentJoined();
  await settle();
  expect(fake.controller.getState().phase).toBe('talking');
  return fake;
}

describe('starting a browser test call', () => {
  it('asks for the microphone first, then the server, then joins and talks', async () => {
    const fake = fakeBrowser();
    await fake.controller.start();
    expect(fake.seen).toEqual(['asking_mic', 'connecting']);
    // The permission was all that was wanted from the first microphone.
    expect(fake.stopped).toHaveBeenCalledTimes(1);
    expect(fake.requests[0]).toMatchObject({ url: '/api/voice/test-calls', init: { method: 'POST', body: JSON.stringify({ agent_id: AGENT }) } });
    expect(fake.connect).toHaveBeenCalledWith(STARTED.url, TOKEN, expect.anything());
    expect(fake.room.enableMic).toHaveBeenCalledTimes(1);
    expect(fake.controller.getState()).toMatchObject({ phase: 'connecting', callId: CALL });

    fake.room$().onAgentJoined();
    expect(fake.controller.getState()).toMatchObject({ phase: 'talking', secondsLeft: 300, reason: null });
    expect(fake.seen).toEqual(['asking_mic', 'connecting', 'talking']);
  });

  it('talks at once when the AI was in the room before the microphone was on', async () => {
    const made: { fake?: ReturnType<typeof fakeBrowser> } = {};
    made.fake = fakeBrowser({ enableMic: async () => { made.fake!.room$().onAgentJoined(); } });
    await made.fake.controller.start();
    expect(made.fake.controller.getState().phase).toBe('talking');
  });

  it.each([
    ['NotAllowedError', 'mic_denied'], ['SecurityError', 'mic_denied'], ['NotFoundError', 'mic_missing'], ['OverconstrainedError', 'mic_missing'],
    ['NotReadableError', 'mic_busy'], ['AbortError', 'mic_busy'], ['TypeError', 'mic_failed'],
  ])('a microphone that fails with %s says %s and creates nothing', async (name, reason) => {
    const fake = fakeBrowser({ mic: async () => { throw domError(name); } });
    await fake.controller.start();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason, callId: null });
    // Not one request: no call, no room.
    expect(fake.requests).toEqual([]);
    expect(fake.connect).not.toHaveBeenCalled();
    expect(micReason(domError(name))).toBe(reason);
  });

  it.each([
    [503, 'not_configured'], [409, 'ai_off'], [409, 'line_off'], [409, 'no_agent'], [409, 'plan_off'], [409, 'workspace_suspended'],
    [429, 'test_limit'], [502, 'dispatch_failed'],
  ])('a start refused with %i %s shows that sentence and never opens a room', async (status, code) => {
    const fake = fakeBrowser({ start: () => reply(status, { error: code, code }) });
    await fake.controller.start();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: code, callId: null });
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fake.posts('/end')).toEqual([]);
  });

  it.each([
    [429, {}, 'rate_limited'], [403, { error: 'Forbidden' }, 'forbidden'], [404, { code: 'not_found' }, 'unavailable'],
    [500, { code: 'bvc_secret_looking_code' }, 'start_failed'], [200, STARTED, 'start_failed'],
  ])('a reply of %i without a known code is a fixed sentence, never the code', async (status, body, reason) => {
    const fake = fakeBrowser({ start: () => reply(status, body) });
    await fake.controller.start();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason });
  });

  it('a start request that never reaches the server fails without a room', async () => {
    const fake = fakeBrowser({ start: () => { throw new TypeError('offline'); } });
    await fake.controller.start();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'start_failed' });
  });

  it('a second click while one test is starting does nothing', async () => {
    const fake = fakeBrowser();
    const first = fake.controller.start();
    await fake.controller.start();
    await first;
    expect(fake.requests.filter((request) => request.url === '/api/voice/test-calls')).toHaveLength(1);
    expect(fake.connect).toHaveBeenCalledTimes(1);
  });

  it('409 test_running offers to end the other test, and ending it frees the start', async () => {
    const other = 'cccccccc-5555-4555-8555-555555555555';
    const fake = fakeBrowser({ start: () => reply(409, { error: 'test_running', code: 'test_running', call_id: other }) });
    await fake.controller.start();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'test_running', callId: other });
    await fake.controller.endOther();
    expect(fake.posts(`/api/voice/test-calls/${other}/end`)).toHaveLength(1);
    expect(fake.controller.getState()).toMatchObject({ phase: 'idle', reason: null, callId: null });
  });
});

describe('a room that does not work out', () => {
  it('"Could not connect": the call is ended on the server', async () => {
    // livekit-client says "disconnected" before connect() rejects; when only the sound is blocked, the AI was seen first.
    for (const before of [(): void => {}, (room: TestRoomHandlers) => room.onDisconnected(),
      (room: TestRoomHandlers) => { room.onAgentJoined(); room.onAgentLeft(); room.onDisconnected(); }]) {
      const fake = fakeBrowser({ connect: async (room) => { before(room); throw new Error('websocket blocked'); } });
      await fake.controller.start();
      await settle();
      expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'connect_failed', callId: CALL });
      expect(fake.posts(`/api/voice/test-calls/${CALL}/end`)).toHaveLength(1);
    }
  });

  it('an AI that came and went while the room was still opening did not join', async () => {
    const fake = fakeBrowser({ connect: async (room) => { room.onAgentJoined(); room.onAgentLeft(); } });
    await fake.controller.start();
    expect(fake.controller.getState().phase).toBe('connecting');
    await fake.advance(AGENT_JOIN_MS);
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'agent_absent' });
  });

  it('"The AI did not join" 20 s after the reply: leaves the room and ends the call', async () => {
    const fake = fakeBrowser();
    await fake.controller.start();
    await fake.advance(AGENT_JOIN_MS - 1);
    expect(fake.controller.getState().phase).toBe('connecting');
    await fake.advance(1);
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'agent_absent' });
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.posts('/end')).toHaveLength(1);
  });

  it('the 20 s count from the reply, also while the room is still connecting', async () => {
    let open!: () => void;
    const fake = fakeBrowser({ connect: () => new Promise<void>((resolve) => { open = resolve; }) });
    void fake.controller.start();
    await settle();
    await fake.advance(AGENT_JOIN_MS);
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'agent_absent' });
    expect(fake.posts('/end')).toHaveLength(1);
    // The room that opens too late is left at once and does not bring the test back.
    open();
    await settle();
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.controller.getState().phase).toBe('failed');
    expect(fake.posts('/end')).toHaveLength(1);
  });

  it('an AI that joined in time is not cut off at 20 s', async () => {
    const fake = await talking();
    await fake.advance(AGENT_JOIN_MS + 5_000);
    expect(fake.controller.getState().phase).toBe('talking');
    expect(fake.posts('/end')).toEqual([]);
  });

  it('a gate that refused the claim: the room ends, the call is read once and its reason is shown', async () => {
    const fake = fakeBrowser({ detail: () => reply(200, { status: 'failed', reason: 'workspace_busy' }) });
    await fake.controller.start();
    fake.room$().onDisconnected();
    await settle();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'workspace_busy', callId: CALL });
    expect(fake.posts('/end')).toHaveLength(1);
    expect(fake.requests.filter((request) => request.url === `/api/voice/calls/${CALL}`)).toHaveLength(1);
    // End first, then read: the server has settled the call by then.
    expect(fake.requests.map((request) => request.url).slice(-2)).toEqual([`/api/voice/test-calls/${CALL}/end`, `/api/voice/calls/${CALL}`]);
  });

  it('a room that ends before the AI came, with no reason to read, says the AI did not join', async () => {
    for (const detail of [() => reply(404, { code: 'not_found' }), () => reply(200, { status: 'missed', reason: 'test_cancelled' }), () => reply(200, { status: 'failed', reason: 'technical' })]) {
      const fake = fakeBrowser({ detail });
      await fake.controller.start();
      fake.room$().onDisconnected();
      await settle();
      expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'agent_absent' });
    }
  });

  it('a microphone that cannot be opened in the room ends the call', async () => {
    const fake = fakeBrowser({ enableMic: async () => { throw domError('NotReadableError'); } });
    await fake.controller.start();
    await settle();
    expect(fake.controller.getState()).toMatchObject({ phase: 'failed', reason: 'mic_busy' });
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.posts('/end')).toHaveLength(1);
  });
});

describe('while talking', () => {
  it('counts the time left from joining, once a second', async () => {
    const fake = await talking();
    await fake.advance(61_000);
    expect(fake.controller.getState().secondsLeft).toBe(239);
    await fake.advance(239_000);
    expect(fake.controller.getState()).toMatchObject({ phase: 'talking', secondsLeft: 0 });
  });

  it('ends the test 10 s after the longest call time, through the end route', async () => {
    const fake = await talking();
    await fake.advance(STARTED.max_call_seconds * 1000 + GOODBYE_MS - 1);
    expect(fake.controller.getState().phase).toBe('talking');
    await fake.advance(1);
    expect(fake.controller.getState()).toMatchObject({ phase: 'ended', reason: 'time_limit', callId: CALL, secondsLeft: null });
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.posts(`/api/voice/test-calls/${CALL}/end`)).toHaveLength(1);
  });

  it('"The AI left the call": ends the test at once, through the end route', async () => {
    const fake = await talking();
    fake.room$().onAgentLeft();
    await settle();
    expect(fake.controller.getState()).toMatchObject({ phase: 'ended', reason: 'agent_left', callId: CALL });
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.posts('/end')).toHaveLength(1);
    // No timer is left to fire later.
    expect(fake.timers.size).toBe(0);
  });

  it('a room the server closed, or a network that is gone for good, shows "ended"', async () => {
    const fake = await talking();
    fake.room$().onDisconnected();
    await settle();
    expect(fake.controller.getState()).toMatchObject({ phase: 'ended', reason: 'call_ended' });
    expect(fake.posts('/end')).toHaveLength(1);
  });

  it('"End call" leaves the room, tells the server once and asks nothing more', async () => {
    const fake = await talking();
    await fake.controller.end();
    expect(fake.controller.getState()).toMatchObject({ phase: 'ended', reason: 'by_you', callId: CALL });
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.posts(`/api/voice/test-calls/${CALL}/end`)).toHaveLength(1);
    expect(fake.posts('/end')[0].init).toMatchObject({ method: 'POST', keepalive: true });
    expect(fake.requests.some((request) => request.url === `/api/voice/calls/${CALL}`)).toBe(false);
  });

  it('never connects again by itself, whatever the room says afterwards', async () => {
    const fake = await talking();
    await fake.controller.end();
    const handlers = fake.room$();
    handlers.onAgentJoined(); handlers.onAgentLeft(); handlers.onDisconnected(); handlers.onSoundBlocked(true); handlers.onMicStopped(true);
    await fake.advance(STARTED.max_call_seconds * 1000 + GOODBYE_MS + AGENT_JOIN_MS);
    expect(fake.controller.getState()).toMatchObject({ phase: 'ended', reason: 'by_you', soundBlocked: false, micStopped: false });
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.posts('/end')).toHaveLength(1);
    expect(fake.posts('/api/voice/test-calls')).toHaveLength(1);
  });

  it('"Cancel" while connecting ends the call too', async () => {
    const fake = fakeBrowser();
    await fake.controller.start();
    await fake.controller.end();
    expect(fake.controller.getState()).toMatchObject({ phase: 'ended', reason: 'by_you' });
    expect(fake.posts('/end')).toHaveLength(1);
  });

  it('cancelled while the server was still answering: the call it made is ended and no room is joined', async () => {
    let answer!: (response: Response) => void;
    const fake = fakeBrowser({ start: () => new Promise<Response>((resolve) => { answer = resolve; }) });
    const starting = fake.controller.start();
    await settle();
    await fake.controller.end();
    answer(reply(201, STARTED));
    await starting;
    await settle();
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fake.posts(`/api/voice/test-calls/${CALL}/end`)).toHaveLength(1);
    expect(fake.controller.getState().phase).toBe('ended');
  });

  it('shows "Turn sound on" when the browser blocks sound, and starts it inside the click', async () => {
    const fake = await talking();
    fake.room$().onSoundBlocked(true);
    expect(fake.controller.getState().soundBlocked).toBe(true);
    await fake.controller.turnSoundOn();
    expect(fake.room.startAudio).toHaveBeenCalledTimes(1);
    expect(fake.controller.getState().soundBlocked).toBe(false);
  });

  it('"Your microphone stopped": the call goes on and can be ended', async () => {
    const fake = await talking();
    fake.room$().onMicStopped(true);
    expect(fake.controller.getState()).toMatchObject({ phase: 'talking', micStopped: true });
    // It came back: the sentence goes away.
    fake.room$().onMicStopped(false);
    expect(fake.controller.getState()).toMatchObject({ phase: 'talking', micStopped: false });
    await fake.controller.end();
    expect(fake.controller.getState().phase).toBe('ended');
  });

  it('a panel that goes away ends its running test, and an idle one sends nothing', async () => {
    const fake = await talking();
    fake.controller.dispose();
    await settle();
    expect(fake.room.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.posts('/end')).toHaveLength(1);
    const idle = fakeBrowser();
    idle.controller.dispose();
    await settle();
    expect(idle.requests).toEqual([]);
  });

  it('can start again after an end, with a new call', async () => {
    const fake = await talking();
    await fake.controller.end();
    await fake.controller.start();
    expect(fake.controller.getState().phase).toBe('connecting');
    expect(fake.posts('/api/voice/test-calls')).toHaveLength(2);
  });

  it('keeps the token out of its state', async () => {
    const fake = await talking();
    expect(JSON.stringify(fake.controller.getState())).not.toContain(TOKEN);
    await fake.controller.end();
    expect(JSON.stringify(fake.controller.getState())).not.toContain(TOKEN);
  });
});

describe('the events of livekit-client', () => {
  type FakeRoom = { emit(event: string, ...args: unknown[]): boolean; localParticipant: object };
  const open = async (connect: (room: FakeRoom) => Promise<void> = async () => {}) => {
    lk.rooms.length = 0;
    lk.connect = () => connect(lk.rooms[0] as FakeRoom);
    const handlers = { onAgentJoined: vi.fn(), onAgentLeft: vi.fn(), onDisconnected: vi.fn(), onSoundBlocked: vi.fn(), onMicStopped: vi.fn() } satisfies TestRoomHandlers;
    const joined = await browserTestCall().connect(STARTED.url, TOKEN, handlers).then(() => true, () => false);
    return { room: lk.rooms[0] as FakeRoom, handlers, joined };
  };

  it('a microphone that is lost is only muted by the library: that is reported, and so is its return', async () => {
    const { room, handlers } = await open();
    room.emit('trackMuted', {}, { identity: 'the AI' });
    room.emit('trackUnmuted', {}, { identity: 'the AI' });
    expect(handlers.onMicStopped).not.toHaveBeenCalled();
    room.emit('trackMuted', {}, room.localParticipant);
    expect(handlers.onMicStopped).toHaveBeenLastCalledWith(true);
    room.emit('trackUnmuted', {}, room.localParticipant);
    expect(handlers.onMicStopped).toHaveBeenLastCalledWith(false);
  });

  it('a microphone that is taken off and put back after a reconnect does not stay "stopped"', async () => {
    const { room, handlers } = await open();
    room.emit('localTrackUnpublished', {}, room.localParticipant);
    expect(handlers.onMicStopped).toHaveBeenLastCalledWith(true);
    room.emit('localTrackPublished', { isMuted: false }, room.localParticipant);
    expect(handlers.onMicStopped).toHaveBeenLastCalledWith(false);
    room.emit('localTrackPublished', { isMuted: true }, room.localParticipant);
    expect(handlers.onMicStopped).toHaveBeenLastCalledWith(true);
  });

  it('a connection that fails rejects', async () => {
    const { joined } = await open(async (room) => { room.emit('disconnected'); throw new Error('blocked'); });
    expect(joined).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------ view

/** Short stand-ins with the keys of Voice.testCall; the last test here compares them with messages/en.json. */
const TEXT = {
  title: 'Test call', note: 'A test call may be recorded and is stored like any other call.', start: 'Start test call', startAgain: 'Start again',
  end: 'End call', cancel: 'Cancel', turnSoundOn: 'Turn sound on', endRunning: 'End the running test', viewCall: 'Open this call',
  timeLeft: '{time} left', micStopped: 'Your microphone stopped.',
  state: { askingMic: 'Allow the microphone.', connecting: 'Connecting', talking: 'You are talking to the AI.' },
  reasons: Object.fromEntries(TEST_CALL_REASONS.map((reason) => [reason, `sentence for ${reason}`])) as Record<string, string>,
};
TEXT.reasons.agent_left = 'The AI left the call';
TEXT.reasons.agent_absent = 'The AI did not join';

const state = (change: Partial<TestCallState>): TestCallState =>
  ({ phase: 'idle', reason: null, callId: null, secondsLeft: null, soundBlocked: false, micStopped: false, ...change });
const view = (change: Partial<TestCallState>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ Voice: { testCall: TEXT } }} timeZone="UTC">
    <TestCallPanelView state={state(change)} onStart={() => {}} onEnd={() => {}} onEndOther={() => {}} onSoundOn={() => {}} />
  </NextIntlClientProvider>);

describe('test call panel', () => {
  it('idle: the note that the call may be recorded, tied to the Start button', () => {
    const html = view({});
    expect(html).toContain(TEXT.note);
    expect(html).toContain(TEXT.start);
    expect(html).toMatch(/id="agent-calls-test-start"[^>]*aria-describedby="agent-calls-test-note"|aria-describedby="agent-calls-test-note"[^>]*id="agent-calls-test-start"/);
    for (const absent of [TEXT.end, TEXT.cancel, TEXT.turnSoundOn, TEXT.viewCall, 'agent-calls-test-time']) expect(html).not.toContain(absent);
  });

  it.each([['asking_mic', TEXT.state.askingMic], ['connecting', TEXT.state.connecting]] as const)('%s: says so in the status and offers Cancel', (phase, text) => {
    const html = view({ phase });
    expect(html).toMatch(new RegExp(`role="status"[^>]*>[^<]*${text}`));
    expect(html).toContain(TEXT.cancel);
    expect(html).not.toContain(TEXT.start);
    expect(html).not.toContain('agent-calls-test-time');
  });

  it('talking: End call and the time left, with the timer outside the status that is read aloud', () => {
    const html = view({ phase: 'talking', secondsLeft: 125, callId: 'c' });
    expect(html).toContain(TEXT.end);
    expect(html).toContain('2:05 left');
    const status = /<p role="status"[^>]*>(.*?)<\/p>/.exec(html)![1];
    expect(status).toContain(TEXT.state.talking);
    expect(status).not.toContain('2:05');
    expect(html).not.toMatch(/aria-live/);
    // The "talking" sign moves only when motion is allowed, and it is decoration.
    expect(html).toContain('motion-safe:animate-pulse');
    expect(status).toContain('aria-hidden');
    expect(html).not.toContain(TEXT.viewCall);
  });

  it('talking: "Turn sound on" only when sound is blocked, and the microphone sentence only when it stopped', () => {
    expect(view({ phase: 'talking', secondsLeft: 5 })).not.toContain(TEXT.turnSoundOn);
    expect(view({ phase: 'talking', secondsLeft: 5, soundBlocked: true })).toContain(TEXT.turnSoundOn);
    expect(view({ phase: 'talking', secondsLeft: 5 })).not.toContain(TEXT.micStopped);
    expect(view({ phase: 'talking', secondsLeft: 5, micStopped: true })).toContain(TEXT.micStopped);
  });

  it('ended: the reason in words, a link to the call page and Start again', () => {
    const html = view({ phase: 'ended', reason: 'agent_left', callId: CALL });
    expect(html).toContain('The AI left the call');
    expect(html).toContain(`href="/inbox/calls/ai/${CALL}"`);
    expect(html).toContain(TEXT.startAgain);
    expect(html).not.toContain(TEXT.end);
  });

  it('failed: the sentence, and a link only when a call exists', () => {
    const html = view({ phase: 'failed', reason: 'agent_absent', callId: CALL });
    expect(html).toContain('The AI did not join');
    expect(html).toContain(`href="/inbox/calls/ai/${CALL}"`);
    expect(view({ phase: 'failed', reason: 'mic_denied' })).not.toContain('/inbox/calls/ai/');
  });

  it('test_running: a button to end the first test, and no link to it', () => {
    const html = view({ phase: 'failed', reason: 'test_running', callId: CALL });
    expect(html).toContain(TEXT.endRunning);
    expect(html).not.toContain('/inbox/calls/ai/');
    expect(view({ phase: 'failed', reason: 'line_off' })).not.toContain(TEXT.endRunning);
  });

  it.each(TEST_CALL_REASONS)('has a sentence for %s and never shows the code', (reason) => {
    const html = view({ phase: reason === 'by_you' || reason === 'agent_left' || reason === 'time_limit' || reason === 'call_ended' ? 'ended' : 'failed', reason });
    expect(html).toContain(TEXT.reasons[reason]);
    expect(html).not.toContain(`>${reason}<`);
  });

  it('uses logical classes only (Arabic mirrors by itself) and ids that start with agent-calls-', () => {
    const html = view({ phase: 'talking', secondsLeft: 9, soundBlocked: true, micStopped: true }) + view({ phase: 'failed', reason: 'test_running', callId: CALL });
    expect(html).not.toMatch(/\b(?:[a-z]+:)*(?:ml|mr|pl|pr|left|right)-|\btext-(?:left|right)\b/);
    for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) expect(id).toMatch(/^agent-calls-/);
  });

  it('messages/en.json has every key the panel uses', () => {
    const catalogue = en.Voice.testCall;
    const keys = (value: object, prefix = ''): string[] => Object.entries(value).flatMap(([key, inner]) =>
      (typeof inner === 'object' && inner ? keys(inner, `${prefix}${key}.`) : [`${prefix}${key}`]));
    expect(keys(catalogue).sort()).toEqual(keys(TEXT).sort());
  });
});
