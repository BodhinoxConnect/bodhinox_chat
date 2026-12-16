// v2.0-h routes with the libraries mocked: the switch gates (404 before any session read), role, calls.use, CSRF, rate limits,
// id and body validation, status mapping and no-store headers. Same harness as routes.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';

const h = vi.hoisted(() => ({
  role: 'agent', restricted: false, mutationOk: true, rateOk: true,
  requireRole: vi.fn(), assertMutation: vi.fn(),
  lib: {
    inviteToCall: vi.fn(), bridgeSession: vi.fn(), bridgeIce: vi.fn(), joinBridge: vi.fn(), answerBridge: vi.fn(),
    markBridgeLive: vi.fn(), leaveBridge: vi.fn(), handOverCall: vi.fn(), hangupAsBridgeOwner: vi.fn(),
  },
  redirect: { redirectCall: vi.fn(), listCallTargets: vi.fn() },
}));

vi.mock('@/lib/auth/account', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  const { NextResponse } = await import('next/server');
  h.requireRole.mockImplementation(async (min: 'agent') => {
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } };
  });
  return {
    requireRole: h.requireRole,
    toErrorResponse: (error: { status?: number; message?: string }) =>
      NextResponse.json({ error: error.message ?? 'Internal server error' }, { status: error.status ?? 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.assertMutation.mockImplementation(async () => { if (!h.mutationOk) throw new ForbiddenError('Invalid request origin'); });
  return { requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role }), assertMutation: h.assertMutation };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requirePermission: async () => { if (h.restricted) throw new ForbiddenError('This feature is turned off for your role'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: h.rateOk }),
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/calls/bridge', () => h.lib);
vi.mock('@/lib/calls/redirect', () => h.redirect);

import { CallError } from '@/lib/calls/errors';
import { POST as invite } from './[id]/bridge/route';
import { POST as handover } from './[id]/bridge/handover/route';
import { POST as redirect } from './[id]/redirect/route';
import { GET as targets } from './[id]/targets/route';
import { POST as answer } from './bridges/[bridgeId]/answer/route';
import { POST as hangup } from './bridges/[bridgeId]/hangup/route';
import { POST as ice } from './bridges/[bridgeId]/ice/route';
import { POST as join } from './bridges/[bridgeId]/join/route';
import { POST as leave } from './bridges/[bridgeId]/leave/route';
import { POST as live } from './bridges/[bridgeId]/live/route';
import { GET as session } from './bridges/[bridgeId]/session/route';

type Handler = (request: Request, ctx: { params: Promise<{ id: string; bridgeId: string }> }) => Promise<Response>;
interface Route { handler: Handler; method: 'GET' | 'POST'; lib: ReturnType<typeof vi.fn>; body?: unknown; bad?: unknown[] }
const bridge: Record<string, Route> = {
  invite: { handler: invite as Handler, method: 'POST', lib: h.lib.inviteToCall, body: { user_id: USER }, bad: [null, {}, { user_id: 'x' }, { user_id: USER, extra: 1 }] },
  handover: { handler: handover as Handler, method: 'POST', lib: h.lib.handOverCall },
  session: { handler: session as Handler, method: 'GET', lib: h.lib.bridgeSession },
  ice: { handler: ice as Handler, method: 'POST', lib: h.lib.bridgeIce },
  join: { handler: join as Handler, method: 'POST', lib: h.lib.joinBridge, body: { sdp_offer: SDP }, bad: [null, {}, { sdp_offer: 'hello' }, { sdp_offer: 'v=0' + 'a'.repeat(20_001) }] },
  answer: { handler: answer as Handler, method: 'POST', lib: h.lib.answerBridge, body: { sdp_answer: SDP }, bad: [null, {}, { sdp_answer: 'hello' }] },
  live: { handler: live as Handler, method: 'POST', lib: h.lib.markBridgeLive },
  leave: { handler: leave as Handler, method: 'POST', lib: h.lib.leaveBridge },
  hangup: { handler: hangup as Handler, method: 'POST', lib: h.lib.hangupAsBridgeOwner },
};
const ringing: Record<string, Route> = {
  redirect: {
    handler: redirect as Handler, method: 'POST', lib: h.redirect.redirectCall, body: { user_ids: [USER] },
    bad: [null, {}, { user_ids: [] }, { user_ids: ['x'] }, { user_ids: Array(6).fill(USER) }, { take: false }, { take: true, user_ids: [USER] }],
  },
  targets: { handler: targets as Handler, method: 'GET', lib: h.redirect.listCallTargets },
};
const routes = { ...bridge, ...ringing };
const send = (route: Route, body: unknown = route.body, id = ID) => route.handler(
  new Request('http://localhost/api/calls/x', { method: route.method, ...(route.method === 'POST' ? { body: JSON.stringify(body ?? null) } : {}) }),
  { params: Promise.resolve({ id, bridgeId: id }) });

const ON = {
  WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_BRIDGE_ENABLED: 'true',
  WHATSAPP_CALL_TURN_URLS: 'turn:turn.example.invalid:3478', WHATSAPP_CALL_TURN_SECRET: 'test-only-turn-secret',
};
beforeEach(() => {
  Object.assign(process.env, ON);
  Object.assign(h, { role: 'agent', restricted: false, mutationOk: true, rateOk: true });
  h.requireRole.mockClear();
  for (const { lib } of Object.values(routes)) lib.mockReset().mockResolvedValue({ status: 'ended' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { for (const key of Object.keys(ON)) delete process.env[key]; vi.restoreAllMocks(); });
const untouched = () => { for (const [name, { lib }] of Object.entries(routes)) expect(lib, name).not.toHaveBeenCalled(); };

describe('v2.0-h call routes', () => {
  it('answer 404 before the session while their switch is off, or the bridge has no relay', async () => {
    for (const [key, group] of [['WHATSAPP_CALL_BRIDGE_ENABLED', bridge], ['WHATSAPP_CALL_TURN_URLS', bridge], ['WHATSAPP_CALL_TURN_SECRET', bridge],
      ['WHATSAPP_CALLING_ENABLED', routes]] as [string, Record<string, Route>][]) {
      Object.assign(process.env, ON);
      delete process.env[key];
      for (const [name, route] of Object.entries(group)) expect((await send(route)).status, `${name} without ${key}`).toBe(404);
    }
    expect(h.requireRole).not.toHaveBeenCalled();
    untouched();
  });

  it('redirect and targets need only the calling switch', async () => {
    delete process.env.WHATSAPP_CALL_BRIDGE_ENABLED;
    for (const [name, route] of Object.entries(ringing)) expect((await send(route)).status, name).toBe(200);
  });

  it('refuse viewers, restricted roles, a failed CSRF check and a spent rate limit', async () => {
    for (const [name, route] of Object.entries(routes)) {
      for (const [state, status] of [[{ role: 'viewer' }, 403], [{ restricted: true }, 403], [{ mutationOk: false }, 403], [{ rateOk: false }, 429]] as const) {
        if ('mutationOk' in state && route.method === 'GET') continue;
        Object.assign(h, { role: 'agent', restricted: false, mutationOk: true, rateOk: true }, state);
        expect((await send(route)).status, `${name} ${JSON.stringify(state)}`).toBe(status);
      }
    }
    untouched();
  });

  it('refuse an id that is not a UUID and an invalid body', async () => {
    for (const [name, route] of Object.entries(routes)) {
      expect((await send(route, route.body, 'not-a-uuid')).status, name).toBe(404);
      for (const bad of route.bad ?? []) expect((await send(route, bad)).status, `${name} ${JSON.stringify(bad)?.slice(0, 60)}`).toBe(400);
    }
    untouched();
  });

  it('pass the member and id on, answer no-store, and turn library errors into their status', async () => {
    for (const [name, route] of Object.entries(routes)) {
      const response = await send(route);
      expect(response.status, name).toBe(name === 'invite' ? 201 : 200);
      expect(response.headers.get('Cache-Control'), name).toBe('private, no-store');
      expect(route.lib.mock.calls[0].slice(0, 2), name).toEqual([{ accountId: ACCOUNT, userId: USER, role: 'agent' }, ID]);
      route.lib.mockRejectedValueOnce(new CallError('bridge_state', 409));
      const failed = await send(route);
      expect([failed.status, await failed.json()], name).toEqual([409, { error: 'bridge_state', code: 'bridge_state' }]);
    }
    h.role = 'admin';
    await send(routes.redirect, { take: true });
    expect(h.redirect.redirectCall).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'admin' }), ID, { take: true });
  });

  it('an unclear hang-up is 202', async () => {
    h.lib.hangupAsBridgeOwner.mockResolvedValueOnce({ status: 'uncertain' });
    const response = await send(routes.hangup);
    expect([response.status, await response.json()]).toEqual([202, { status: 'uncertain' }]);
  });
});
