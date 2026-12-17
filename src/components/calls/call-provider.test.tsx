// v2.0-b CallProvider and the CallController it runs: flag off renders children only and makes no request;
// the answer flow (microphone first, claim, answer, uncertain, release), two sessions, mute/hold, hang-up,
// pagehide keepalive and the lost-call bar. No DOM: the controller is driven directly with fakes.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CallController, type CallInfo, type ControllerDeps, type MineInfo, type SessionLike } from '@/lib/calls/call-controller';
import { CallProvider } from './call-provider';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const info = (id: string, name = 'Asha'): CallInfo => ({
  id, started_at: '2027-01-01T00:00:00.000Z', conversation_id: null,
  contact: { id: 'c', name, phone: '+91 ••••• 1234' }, number: { id: 'n', label: 'Sales' },
});
const mine = (id: string, status: 'connecting' | 'live'): MineInfo => ({ ...info(id), status, accepted_at: status === 'live' ? '2027-01-01T00:00:05.000Z' : null });

type Reply = { status: number; body?: unknown };
interface Harness {
  deps: ControllerDeps;
  requests: { url: string; method: string; body?: string; keepalive?: boolean }[];
  routes: Map<string, Reply | ((n: number) => Reply)>;
  sessions: (SessionLike & { started: number; applied: string[]; closed: boolean; muted: boolean; held: boolean; state?: (s: RTCPeerConnectionState) => void })[];
  notices: string[];
  channel: { posted: unknown[]; onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown): void; close(): void };
  storage: Map<string, string>;
  mic: ReturnType<typeof vi.fn<() => Promise<MediaStream>>>;
  sessionFails: boolean;
  applyFails: boolean;
}

function harness(): Harness {
  const h = {
    requests: [], routes: new Map(), sessions: [], notices: [], storage: new Map(), sessionFails: false,
  } as unknown as Harness;
  const counts = new Map<string, number>();
  h.channel = { posted: [], onmessage: null, postMessage(m) { this.posted.push(m); }, close() {} };
  const track = { readyState: 'live', stop: vi.fn() };
  h.mic = vi.fn<() => Promise<MediaStream>>(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }) as unknown as MediaStream);
  h.deps = {
    fetch: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      h.requests.push({ url, method, body: init.body as string | undefined, keepalive: init.keepalive });
      const key = `${method} ${url}`;
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      const route = h.routes.get(key);
      const reply = typeof route === 'function' ? route(n) : route ?? { status: 404 };
      return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
    },
    getMic: () => h.mic(),
    createSession: () => {
      const session = {
        started: 0, applied: [] as string[], closed: false, muted: false, held: false, state: undefined as undefined | ((s: RTCPeerConnectionState) => void),
        async start() { session.started++; if (h.sessionFails) throw new Error('no'); return 'v=0 answer'; },
        async startOutbound() { session.started++; if (h.sessionFails) throw new Error('no'); return 'v=0 offer'; },
        async applyAnswer(sdp: string) { if (h.applyFails) throw new Error('no'); session.applied.push(sdp); },
        setMuted(m: boolean) { session.muted = m; },
        setHeld(v: boolean) { session.held = v; },
        onState(fn: (s: RTCPeerConnectionState) => void) { session.state = fn; return () => {}; },
        async sampleQuality() { return null; },
        close() { session.closed = true; },
      };
      h.sessions.push(session);
      return session;
    },
    channel: h.channel,
    storage: { getItem: (k) => h.storage.get(k) ?? null, setItem: (k, v) => { h.storage.set(k, v); } },
    notify: (key) => { h.notices.push(key); },
    webrtcSupported: true,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  };
  return h;
}

const active = (ringing: CallInfo[] = [], mineCalls: MineInfo[] = []) => ({ status: 200, body: { enabled: true, poll_ms: 4000, ringing, mine: mineCalls } });
const posts = (h: Harness, suffix: string) => h.requests.filter((r) => r.method !== 'GET' && r.url.endsWith(suffix));

let h: Harness;
let c: CallController;
beforeEach(() => {
  h = harness();
  c = new CallController(h.deps);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('CallProvider', () => {
  it('renders its children only and builds nothing when the build switch is off', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    const createDeps = vi.fn();
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
        <CallProvider createDeps={createDeps}><p>page</p></CallProvider>
      </NextIntlClientProvider>,
    );
    expect(html).toBe('<p>page</p>');
    expect(createDeps).not.toHaveBeenCalled();
  });
});

describe('CallController', () => {
  it('stops polling when calling is off for the member', async () => {
    const timers: number[] = [];
    c = new CallController({ ...h.deps, setTimeout: (_fn, ms) => { timers.push(ms); return 0; } });
    h.routes.set('GET /api/calls/active', { status: 200, body: { enabled: false } });
    c.start();
    await vi.waitFor(() => expect(timers).toEqual([300_000]));
    expect(c.getSnapshot().enabled).toBe(false);
  });

  it('backs off on 429', async () => {
    const timers: number[] = [];
    c = new CallController({ ...h.deps, setTimeout: (_fn, ms) => { timers.push(ms); return 0; } });
    c.start();
    h.routes.set('GET /api/calls/active', { status: 429 });
    await c.poll();
    await c.poll();
    expect(timers.slice(-2)).toEqual([8_000, 16_000]);
  });

  it('shows a ringing call', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    await c.poll();
    expect(c.getSnapshot()).toMatchObject({ enabled: true, ringing: [{ id: A, contact: { name: 'Asha' } }] });
  });

  it('asks for the microphone first: denied means a message and no claim', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    await c.poll();
    h.mic.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    await c.answer(A);
    expect(c.getSnapshot().bannerError).toEqual({ id: A, key: 'micDenied' });
    expect(posts(h, '/claim')).toEqual([]);
    expect(c.getSnapshot().ringing.map((x) => x.id)).toEqual([A]);
  });

  it('a claim taken by a teammate closes the banner with a message', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 409, body: { code: 'claimed' } });
    await c.poll();
    await c.answer(A);
    expect(h.notices).toEqual(['teammateAnswering']);
    expect(c.getSnapshot().ringing).toEqual([]);
    expect(posts(h, '/answer')).toEqual([]);
  });

  it('happy path: claim, then answer with the session SDP; the call goes live with its accepted time', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 200, body: { status: 'accepted', accepted_at: '2027-01-01T00:00:05.000Z' } });
    await c.poll();
    await c.answer(A);
    expect(h.requests.filter((r) => r.method === 'POST').map((r) => r.url)).toEqual([`/api/calls/${A}/claim`, `/api/calls/${A}/answer`]);
    expect(JSON.parse(posts(h, '/answer')[0].body!)).toEqual({ sdp: 'v=0 answer' });
    expect(c.getSnapshot().sessions).toMatchObject([{ id: A, status: 'live', acceptedAt: Date.parse('2027-01-01T00:00:05.000Z') }]);
    expect(c.getSnapshot().ringing).toEqual([]);
  });

  it('an unclear answer (202) stays connecting, is never re-posted, and goes live when the audio connects', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 202, body: { status: 'uncertain' } });
    await c.poll();
    await c.answer(A);
    expect(c.getSnapshot().sessions).toMatchObject([{ id: A, status: 'connecting' }]);
    expect(h.notices).toEqual(['answerUncertain']);
    h.routes.set('GET /api/calls/active', active([], [mine(A, 'connecting')]));
    await c.poll();
    await c.answer(A);
    expect(posts(h, '/answer')).toHaveLength(1);
    h.sessions[0].state!('connected');
    expect(c.getSnapshot().sessions).toMatchObject([{ id: A, status: 'live' }]);
  });

  it('an unclear answer is live at once when the audio connected before the reply; still ringing on the server keeps it', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, () => { h.sessions[0].state!('connected'); return { status: 202, body: { status: 'uncertain' } }; });
    await c.poll();
    await c.answer(A);
    expect(c.getSnapshot().sessions).toMatchObject([{ id: A, status: 'live' }]);
    await c.poll();
    expect(c.getSnapshot().sessions).toHaveLength(1);
    // Gone from both lists: over.
    h.routes.set('GET /api/calls/active', active());
    await c.poll();
    expect(c.getSnapshot().sessions).toEqual([]);
    expect(h.notices).toEqual(['answerUncertain', 'callEnded']);
  });

  it('a poll that started before the answer settled does not close the live call', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 200, body: { status: 'accepted', accepted_at: '2027-01-01T00:00:05.000Z' } });
    await c.poll();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const real = h.deps.fetch;
    (c as unknown as { deps: ControllerDeps }).deps.fetch = async (url, init) => {
      const reply = await real(url, init);
      if (url === '/api/calls/active') await gate;
      return reply;
    };
    const slow = c.poll();
    await c.answer(A);
    release();
    await slow;
    expect(c.getSnapshot().sessions).toMatchObject([{ id: A, status: 'live' }]);
    expect(h.notices).toEqual([]);
  });

  it('End while the answer is on its way closes the call without a second message', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/hangup`, { status: 200, body: { status: 'released' } });
    let ended: Promise<void> | undefined;
    h.routes.set(`POST /api/calls/${A}/answer`, () => { ended = c.end(A); return { status: 409, body: { code: 'not_claimed' } }; });
    await c.poll();
    await c.answer(A);
    await ended;
    expect(c.getSnapshot().sessions).toEqual([]);
    expect(c.getSnapshot().busy).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('End while the accept is on its way silences our side at once and hangs up only after the answer settled', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 200, body: { status: 'accepted', accepted_at: '2027-01-01T00:00:05.000Z' } });
    h.routes.set(`POST /api/calls/${A}/hangup`, { status: 200, body: { status: 'ending' } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const real = h.deps.fetch;
    (c as unknown as { deps: ControllerDeps }).deps.fetch = async (url, init) => {
      const reply = await real(url, init);
      if (url.endsWith('/answer')) await gate;
      return reply;
    };
    await c.poll();
    const answering = c.answer(A);
    await vi.waitFor(() => expect(posts(h, '/answer')).toHaveLength(1));
    const ending = c.end(A);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sessions[0].closed).toBe(true);
    expect(c.getSnapshot().ending).toEqual([A]);
    expect(posts(h, '/hangup')).toEqual([]);
    release();
    await Promise.all([answering, ending]);
    expect(posts(h, '/hangup')).toHaveLength(1);
    expect(c.getSnapshot()).toMatchObject({ sessions: [], ending: [], busy: [] });
    expect(h.notices).toEqual([]);
  });

  it('an unclear hang-up keeps the lost-call bar so End can be pressed again; a 404 is a finished call', async () => {
    h.routes.set('GET /api/calls/active', active([], [mine(A, 'connecting'), mine(B, 'live')]));
    h.routes.set(`POST /api/calls/${A}/hangup`, (n) => (n === 1
      ? { status: 202, body: { status: 'uncertain' } } : { status: 200, body: { status: 'ending' } }));
    await c.poll();
    await c.end(A);
    expect(h.notices).toEqual(['hangupUncertain']);
    expect(c.getSnapshot().lost.map((x) => x.id)).toEqual([A, B]);
    await c.end(A);
    await c.end(B); // no route set: 404
    expect(c.getSnapshot().lost).toEqual([]);
    expect(h.notices).toEqual(['hangupUncertain']);
  });

  it('a refused answer lets the call ring here again; a rejected request also gives the claim back', async () => {
    h.routes.set('GET /api/calls/active', active([info(A), info(B)]));
    for (const id of [A, B]) h.routes.set(`POST /api/calls/${id}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 409, body: { code: 'refused' } });
    h.routes.set(`POST /api/calls/${B}/answer`, { status: 400, body: { code: 'invalid' } });
    await c.poll();
    await c.answer(A);
    await c.answer(B);
    expect(h.notices).toEqual(['answerFailed', 'answerFailed']);
    expect(h.sessions.map((s) => s.closed)).toEqual([true, true]);
    expect(h.requests.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual([`/api/calls/${B}/claim`]);
    await c.poll();
    expect(c.getSnapshot().ringing.map((x) => x.id)).toEqual([A, B]);
    // Over for good: not shown again.
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 409, body: { code: 'ended' } });
    await c.answer(A);
    await c.poll();
    expect(c.getSnapshot().ringing.map((x) => x.id)).toEqual([B]);
  });

  it('wake polls at once without waiting for the timer, but not twice at a time nor after a 429', async () => {
    h.routes.set('GET /api/calls/active', active());
    const polls = () => h.requests.filter((r) => r.url === '/api/calls/active').length;
    const idle = () => new Promise((resolve) => setTimeout(resolve, 10));
    c.wake();
    expect(polls()).toBe(0); // not started
    c.start();
    c.wake();
    expect(polls()).toBe(1);
    await idle();
    h.routes.set('GET /api/calls/active', active([info(A)]));
    c.wake();
    await idle();
    expect(c.getSnapshot().ringing.map((x) => x.id)).toEqual([A]);
    h.routes.set('GET /api/calls/active', { status: 429 });
    await c.poll();
    const before = polls();
    c.wake();
    expect(polls()).toBe(before);
    c.stop();
  });

  it('a call that ended before the claim says so', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 409, body: { code: 'ended' } });
    await c.poll();
    await c.answer(A);
    expect(h.notices).toEqual(['callEnded']);
  });

  it('gives the claim back when the session cannot start', async () => {
    h.sessionFails = true;
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`DELETE /api/calls/${A}/claim`, { status: 200, body: { released: true } });
    await c.poll();
    await c.answer(A);
    expect(h.requests.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual([`/api/calls/${A}/claim`]);
    expect(posts(h, '/answer')).toEqual([]);
    expect(h.notices).toEqual(['answerFailed']);
  });

  it('answering a second call holds the first; with two sessions no third is answered', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    for (const id of [A, B]) {
      h.routes.set(`POST /api/calls/${id}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
      h.routes.set(`POST /api/calls/${id}/answer`, { status: 200, body: { status: 'accepted', accepted_at: '2027-01-01T00:00:05.000Z' } });
    }
    await c.poll();
    await c.answer(A);
    h.routes.set('GET /api/calls/active', active([info(B, 'Ben')], [mine(A, 'live')]));
    await c.poll();
    await c.answer(B);
    expect(h.sessions[0].held).toBe(true);
    expect(c.getSnapshot().sessions.map((s) => [s.id, s.held])).toEqual([[A, true], [B, false]]);
    const third = '44444444-4444-4444-8444-444444444444';
    h.routes.set('GET /api/calls/active', active([info(third)], [mine(A, 'live'), mine(B, 'live')]));
    await c.poll();
    await c.answer(third);
    expect(posts(h, `/${third}/claim`)).toEqual([]);
    // Swap: resuming A holds B.
    c.toggleHold(A);
    expect([h.sessions[0].held, h.sessions[1].held]).toEqual([false, true]);
  });

  it('mute and hold toggle; End posts hang-up once and closes the session', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 200, body: { status: 'accepted', accepted_at: '2027-01-01T00:00:05.000Z' } });
    h.routes.set(`POST /api/calls/${A}/hangup`, { status: 200, body: { status: 'ending' } });
    await c.poll();
    await c.answer(A);
    c.toggleMute(A);
    expect([h.sessions[0].muted, c.getSnapshot().sessions[0].muted]).toEqual([true, true]);
    c.toggleHold(A);
    expect([h.sessions[0].held, c.getSnapshot().sessions[0].held]).toEqual([true, true]);
    await Promise.all([c.end(A), c.end(A)]);
    expect(posts(h, '/hangup')).toHaveLength(1);
    expect(h.sessions[0].closed).toBe(true);
    expect(c.getSnapshot().sessions).toEqual([]);
    // A late poll that still lists the call does not bring it back.
    h.routes.set('GET /api/calls/active', active([], [mine(A, 'live')]));
    await c.poll();
    expect(c.getSnapshot().lost).toEqual([]);
  });

  it('pagehide sends a keepalive hang-up for every live call', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    h.routes.set(`POST /api/calls/${A}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
    h.routes.set(`POST /api/calls/${A}/answer`, { status: 200, body: { status: 'accepted' } });
    await c.poll();
    await c.answer(A);
    c.pagehide();
    await vi.waitFor(() => expect(posts(h, '/hangup')).toEqual([{ url: `/api/calls/${A}/hangup`, method: 'POST', body: undefined, keepalive: true }]));
  });

  it('a call of mine with no session here and no heartbeat from another tab is the lost-call bar', async () => {
    h.routes.set('GET /api/calls/active', active([], [mine(A, 'live')]));
    c.start();
    await vi.waitFor(() => expect(c.getSnapshot().lost.map((x) => x.id)).toEqual([A]));
    // Another tab says it holds the call: no lost bar there.
    h.channel.onmessage!({ data: { type: 'live', ids: [A] } });
    expect(c.getSnapshot().lost).toEqual([]);
    c.stop();
  });

  it('decline posts reject and drops the call; silence hides it in this tab only', async () => {
    h.routes.set('GET /api/calls/active', active([info(A), info(B)]));
    h.routes.set(`POST /api/calls/${A}/reject`, { status: 200, body: { status: 'rejected', meta: 'ok' } });
    await c.poll();
    await c.decline(A);
    c.silence(B);
    expect(c.getSnapshot().ringing).toEqual([]);
    expect(posts(h, '/reject')).toHaveLength(1);
    expect(posts(h, `/${B}/reject`)).toEqual([]);
  });
});

describe('placing a call (v2.0-c)', () => {
  const who = { contact: { id: 'c', name: 'Asha', phone: null }, number: { id: 'n', label: 'Sales' } };
  const ID = '99999999-9999-4999-8999-999999999999';
  const session = `GET /api/calls/${ID}/session`;
  const place = () => c.placeCall('conv', who, []);
  const placed = () => h.requests.filter((r) => r.url === '/api/calls');
  beforeEach(() => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(ID);
    // Timers fire at once, except the active poll's own.
    c = new CallController({ ...h.deps, setTimeout: (fn, ms) => { if (ms === 1_000) queueMicrotask(fn); return 0; } });
    h.routes.set('GET /api/calls/active', active());
    h.routes.set('POST /api/calls', { status: 201, body: { id: ID, status: 'dialing' } });
    h.routes.set(session, { status: 200, body: { status: 'dialing', sdp_answer: 'v=0 meta' } });
    c.start();
  });
  afterEach(() => { c.stop(); vi.restoreAllMocks(); });

  it('asks for the microphone first; a denial sends nothing', async () => {
    h.mic.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await place();
    expect(h.notices).toEqual(['outbound.micDenied']);
    expect(placed()).toEqual([]);
    expect(h.sessions).toEqual([]);
    expect(c.getSnapshot()).toMatchObject({ sessions: [], busy: [] });
  });

  it('shows the session before posting and applies the answer exactly once', async () => {
    let seen: unknown;
    h.routes.set('POST /api/calls', () => { seen = c.getSnapshot().sessions.map((s) => [s.id, s.status, s.call.direction]); return { status: 201, body: {} }; });
    h.routes.set(session, (n) => ({ status: 200, body: { status: 'dialing', sdp_answer: n < 3 ? null : 'v=0 meta' } }));
    await place();
    expect(seen).toEqual([[ID, 'connecting', 'outbound']]);
    expect(placed()).toHaveLength(1);
    expect(JSON.parse(placed()[0].body!)).toEqual({ call_id: ID, conversation_id: 'conv', sdp_offer: 'v=0 offer' });
    expect(h.sessions[0].applied).toEqual(['v=0 meta']);
    expect(h.requests.filter((r) => r.url.endsWith('/session'))).toHaveLength(3);
    h.routes.set('GET /api/calls/active', active([], [{ ...mine(ID, 'live'), direction: 'outbound' }]));
    await c.poll();
    expect(c.getSnapshot().sessions[0]).toMatchObject({ id: ID, status: 'live' });
    expect(h.notices).toEqual([]);
  });

  it('an unclear result closes our side and is never posted again', async () => {
    for (const reply of [{ status: 202, body: { id: ID, code: 'uncertain' } }, { status: 502 }]) {
      h.notices.length = 0;
      h.routes.set('POST /api/calls', reply);
      const before = placed().length;
      await place();
      await c.poll();
      expect(placed()).toHaveLength(before + 1);
      expect(h.notices).toEqual(['outbound.callUncertain']);
      expect(c.getSnapshot().sessions).toEqual([]);
      expect(h.sessions.at(-1)!.closed).toBe(true);
    }
  });

  it('a refusal is named', async () => {
    const cases: [number, string, string][] = [
      [409, 'no_permission', 'outbound.callNoPermission'], [409, 'busy', 'outbound.callBusy'], [422, 'refused', 'outbound.callRefused'],
    ];
    for (const [status, code, notice] of cases) {
      h.notices.length = 0;
      h.routes.set('POST /api/calls', { status, body: { code } });
      await place();
      expect(h.notices).toEqual([notice]);
      expect(c.getSnapshot()).toMatchObject({ sessions: [], busy: [] });
    }
  });

  it('refuses a second call here while one is open, and End hangs up', async () => {
    h.routes.set('GET /api/calls/active', active([], [{ ...mine(ID, 'connecting'), direction: 'outbound' }]));
    await place();
    await place();
    expect(placed()).toHaveLength(1);
    h.routes.set(`POST /api/calls/${ID}/hangup`, { status: 200, body: { status: 'ending' } });
    await c.end(ID);
    expect(posts(h, '/hangup')).toHaveLength(1);
    expect(c.getSnapshot()).toMatchObject({ sessions: [], lost: [] });
  });

  it('End while the request is on its way hangs up after it, and applies nothing', async () => {
    h.routes.set(`POST /api/calls/${ID}/hangup`, { status: 200, body: { status: 'ending' } });
    let ended: Promise<void> | undefined;
    h.routes.set('POST /api/calls', () => { ended = c.end(ID); return { status: 201, body: {} }; });
    await place();
    await ended;
    const order = h.requests.filter((r) => r.method === 'POST').map((r) => r.url);
    expect(order).toEqual(['/api/calls', `/api/calls/${ID}/hangup`]);
    expect(h.sessions[0].applied).toEqual([]);
    expect(c.getSnapshot().sessions).toEqual([]);
  });

  it('a call that is over before it was answered is closed', async () => {
    h.routes.set(session, { status: 200, body: { status: 'failed', sdp_answer: null } });
    await place();
    expect(h.notices).toEqual(['callEnded']);
    expect(c.getSnapshot().sessions).toEqual([]);
  });

  it('an answer that cannot be applied ends the call', async () => {
    h.applyFails = true;
    h.routes.set(`POST /api/calls/${ID}/hangup`, { status: 200, body: { status: 'ending' } });
    await place();
    expect(h.notices).toEqual(['outbound.callFailed']);
    expect(posts(h, '/hangup')).toHaveLength(1);
  });
});

describe('sending a ringing call to a teammate (v2.0-h)', () => {
  const watched = { ...info(B), ringing_for: 'Ravi' };
  const full = (body: object) => ({ status: 200, body: { enabled: true, poll_ms: 4000, ringing: [], mine: [], ...body } });

  it('reads the new lists, and clears them when calling is off', async () => {
    const invite = { bridge_id: 'b', expires_at: 'x', from: { name: 'Asha' }, call: info(A) };
    const bridge = { bridge_id: 'b2', call_id: A, role: 'host', status: 'live', handed_over: false, peer: { id: 'r', name: 'Ravi' } };
    h.routes.set('GET /api/calls/active', full({ watching: [watched], bridge_enabled: true, invites: [invite], bridges: [bridge] }));
    await c.poll();
    expect(c.getSnapshot()).toMatchObject({ watching: [watched], bridgeEnabled: true, invites: [invite], bridges: [bridge] });
    h.routes.set('GET /api/calls/active', { status: 200, body: { enabled: false } });
    await c.poll();
    expect(c.getSnapshot()).toMatchObject({ watching: [], bridgeEnabled: false, invites: [], bridges: [] });
    // An answer without them (an older server) is the same as none.
    h.routes.set('GET /api/calls/active', active([info(A)]));
    await c.poll();
    expect(c.getSnapshot()).toMatchObject({ watching: [], bridgeEnabled: false, invites: [], bridges: [] });
  });

  it('redirect stops the ringing here and says so; a refusal keeps it ringing', async () => {
    h.routes.set('GET /api/calls/active', active([info(A)]));
    await c.poll();
    const notices: [object, string][] = [[{ status: 500 }, 'sendFailed'], [{ status: 409, body: { code: 'target_unavailable' } }, 'transfer.targetUnavailable'],
      [{ status: 409, body: { code: 'claimed' } }, 'teammateAnswering'], [{ status: 409, body: { code: 'ended' } }, 'callEnded']];
    for (const [reply, notice] of notices) {
      h.routes.set(`POST /api/calls/${A}/redirect`, reply as { status: number });
      await c.redirect(A, ['ravi']);
      expect(h.notices.pop()).toBe(notice);
      expect(c.getSnapshot().ringing).toHaveLength(1);
    }
    h.routes.set(`POST /api/calls/${A}/redirect`, { status: 200, body: { status: 'redirected' } });
    await c.redirect(A, ['ravi']);
    expect(JSON.parse(posts(h, '/redirect').at(-1)!.body!)).toEqual({ user_ids: ['ravi'] });
    expect(h.notices).toEqual(['callSent']);
    expect(c.getSnapshot()).toMatchObject({ ringing: [], busy: [] });
  });

  it('takeOver asks for the call, polls, then answers it, also when the poll does not ring it for this admin', async () => {
    for (const rings of [true, false]) {
      h = harness();
      c = new CallController(h.deps);
      h.routes.set('GET /api/calls/active', (n) => (n === 1 || !rings ? full({ watching: [watched] }) : active([info(B)])));
      h.routes.set(`POST /api/calls/${B}/redirect`, { status: 200, body: { status: 'redirected' } });
      h.routes.set(`POST /api/calls/${B}/claim`, { status: 200, body: { sdp_offer: 'v=0 offer', ice_servers: [] } });
      h.routes.set(`POST /api/calls/${B}/answer`, { status: 200, body: { status: 'accepted' } });
      await c.poll();
      await c.takeOver(B);
      expect(h.requests.map((r) => `${r.method} ${r.url.split('/').pop()}`)).toEqual(['GET active', 'POST redirect', 'GET active', 'POST claim', 'POST answer']);
      expect(JSON.parse(posts(h, '/redirect')[0].body!)).toEqual({ take: true });
      expect(c.getSnapshot()).toMatchObject({ watching: [], sessions: [{ id: B, status: 'live' }] });
    }
  });

  it('takeOver without a microphone sends nothing, so the call keeps ringing for the teammate', async () => {
    h.routes.set('GET /api/calls/active', full({ watching: [watched] }));
    await c.poll();
    h.mic.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    await c.takeOver(B);
    expect(posts(h, '/redirect')).toEqual([]);
    expect(c.getSnapshot()).toMatchObject({ bannerError: { id: B, key: 'micDenied' }, busy: [], watching: [{ id: B }] });
  });

  it('takeOver refused: nothing is answered', async () => {
    h.routes.set('GET /api/calls/active', full({ watching: [watched] }));
    await c.poll();
    h.routes.set(`POST /api/calls/${B}/redirect`, { status: 409, body: { code: 'claimed' } });
    await c.takeOver(B);
    expect(h.notices).toEqual(['teammateAnswering']);
    expect(posts(h, '/claim')).toEqual([]);
  });
});
