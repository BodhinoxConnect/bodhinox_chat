// v2.0-b /api/calls routes with the call library mocked: the switch gate (404 before any session read), role,
// calls.use, CSRF, rate limits, id and body validation, status mapping and no-store headers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CALL = '33333333-3333-4333-8333-333333333333';
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';

const h = vi.hoisted(() => ({
  role: 'agent', restricted: false, mutationOk: true, rateOk: true,
  getCurrentAccount: vi.fn(), requireRole: vi.fn(), assertMutation: vi.fn(), requirePermission: vi.fn(),
  claimCall: vi.fn(), releaseClaim: vi.fn(), answerCall: vi.fn(), rejectCall: vi.fn(), hangupCall: vi.fn(), listActiveCalls: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  const { NextResponse } = await import('next/server');
  const ctx = () => ({ db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } });
  h.getCurrentAccount.mockImplementation(async () => ctx());
  h.requireRole.mockImplementation(async (min: 'agent') => {
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return ctx();
  });
  return {
    getCurrentAccount: h.getCurrentAccount,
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
  h.requirePermission.mockImplementation(async () => { if (h.restricted) throw new ForbiddenError('This feature is turned off for your role'); });
  return { requirePermission: h.requirePermission };
});
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: h.rateOk }),
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/calls/call-actions', () => ({
  claimCall: h.claimCall, releaseClaim: h.releaseClaim, answerCall: h.answerCall, rejectCall: h.rejectCall,
  hangupCall: h.hangupCall, listActiveCalls: h.listActiveCalls,
}));

import { CallError } from '@/lib/calls/errors';
import { GET as activeGET } from './active/route';
import { POST as answerPOST } from './[id]/answer/route';
import { DELETE as claimDELETE, POST as claimPOST } from './[id]/claim/route';
import { POST as hangupPOST } from './[id]/hangup/route';
import { POST as rejectPOST } from './[id]/reject/route';

type Handler = (request: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
const mutations: [string, Handler, string][] = [
  ['claim POST', claimPOST as Handler, 'POST'], ['claim DELETE', claimDELETE as Handler, 'DELETE'],
  ['answer', answerPOST as Handler, 'POST'], ['reject', rejectPOST as Handler, 'POST'], ['hangup', hangupPOST as Handler, 'POST'],
];
const libs = () => [h.claimCall, h.releaseClaim, h.answerCall, h.rejectCall, h.hangupCall, h.listActiveCalls];
const call = (handler: Handler, method: string, id = CALL, body: unknown = { sdp: SDP }) =>
  handler(new Request(`http://localhost/api/calls/${id}/x`, { method, body: method === 'DELETE' ? undefined : JSON.stringify(body) }),
    { params: Promise.resolve({ id }) });
const answer = (body: unknown) => call(answerPOST as Handler, 'POST', CALL, body);

beforeEach(() => {
  process.env.WHATSAPP_CALLING_ENABLED = 'true';
  Object.assign(h, { role: 'agent', restricted: false, mutationOk: true, rateOk: true });
  for (const fn of libs()) fn.mockReset();
  h.getCurrentAccount.mockClear(); h.requireRole.mockClear(); h.assertMutation.mockClear(); h.requirePermission.mockClear();
  h.claimCall.mockResolvedValue({ sdpOffer: 'v=0 offer' });
  h.releaseClaim.mockResolvedValue({ released: true });
  h.answerCall.mockResolvedValue({ status: 'accepted', acceptedAt: new Date('2027-01-01T00:00:00Z') });
  h.rejectCall.mockResolvedValue({ status: 'rejected', meta: 'ok' });
  h.hangupCall.mockResolvedValue({ status: 'ending' });
  h.listActiveCalls.mockResolvedValue({ enabled: true, ringing: [], mine: [] });
});
afterEach(() => {
  delete process.env.WHATSAPP_CALLING_ENABLED;
  delete process.env.WHATSAPP_CALL_ICE_SERVERS;
});

describe('/api/calls with the switch off', () => {
  it('answers 404 on every method before reading the session or calling the library', async () => {
    delete process.env.WHATSAPP_CALLING_ENABLED;
    for (const [, handler, method] of mutations) expect((await call(handler, method)).status).toBe(404);
    expect((await activeGET()).status).toBe(404);
    expect(h.getCurrentAccount).not.toHaveBeenCalled();
    expect(h.requireRole).not.toHaveBeenCalled();
    for (const fn of libs()) expect(fn).not.toHaveBeenCalled();
  });
});

describe('/api/calls mutations', () => {
  it('refuses viewers, restricted roles, a failed CSRF check and a spent rate limit without calling the library', async () => {
    for (const [name, handler, method] of mutations) {
      Object.assign(h, { role: 'viewer', restricted: false, mutationOk: true, rateOk: true });
      expect((await call(handler, method)).status, name).toBe(403);
      Object.assign(h, { role: 'agent', restricted: true });
      expect((await call(handler, method)).status, name).toBe(403);
      Object.assign(h, { restricted: false, mutationOk: false });
      expect((await call(handler, method)).status, name).toBe(403);
      Object.assign(h, { mutationOk: true, rateOk: false });
      expect((await call(handler, method)).status, name).toBe(429);
    }
    for (const fn of libs()) expect(fn).not.toHaveBeenCalled();
    expect(h.assertMutation).toHaveBeenCalledTimes(mutations.length * 4 - mutations.length);
  });

  it('answers 404 for an id that is not a UUID', async () => {
    for (const [, handler, method] of mutations) expect((await call(handler, method, 'not-a-uuid')).status).toBe(404);
    for (const fn of libs()) expect(fn).not.toHaveBeenCalled();
  });

  it('claim returns the offer and ICE servers once; failures never carry SDP', async () => {
    process.env.WHATSAPP_CALL_ICE_SERVERS = JSON.stringify([
      { urls: 'stun:stun.example.com', username: 'u', credential: 'c' }, { urls: 'turn:turn.example.com', username: 'u', credential: 'c' },
    ]);
    const ok = await call(claimPOST as Handler, 'POST');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(await ok.json()).toEqual({ sdp_offer: 'v=0 offer', ice_servers: [{ urls: 'stun:stun.example.com' }] });
    expect(h.claimCall).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'agent' }, CALL);
    for (const code of ['claimed', 'ended'] as const) {
      h.claimCall.mockRejectedValueOnce(new CallError(code, 409));
      const res = await call(claimPOST as Handler, 'POST');
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toEqual({ error: code, code });
      expect(JSON.stringify(body)).not.toContain('sdp');
    }
    expect(await (await call(claimDELETE as Handler, 'DELETE')).json()).toEqual({ released: true });
  });

  it('validates the answer body', async () => {
    for (const body of [{}, { sdp: SDP, extra: 1 }, { sdp: `${SDP}${'x'.repeat(20_001)}` }, { sdp: 'hello' }, { sdp: 5 }, null]) {
      const res = await answer(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid', code: 'invalid' });
    }
    expect(h.answerCall).not.toHaveBeenCalled();
  });

  it('maps answer and hang-up results to their statuses', async () => {
    const accepted = await answer({ sdp: SDP });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ status: 'accepted', accepted_at: '2027-01-01T00:00:00.000Z' });
    h.answerCall.mockResolvedValueOnce({ status: 'uncertain' });
    expect((await answer({ sdp: SDP })).status).toBe(202);
    h.answerCall.mockResolvedValueOnce({ status: 'ended' });
    const ended = await answer({ sdp: SDP });
    expect([ended.status, await ended.json()]).toEqual([200, { status: 'ended' }]);
    h.answerCall.mockRejectedValueOnce(new CallError('refused', 409, 138006));
    const refused = await answer({ sdp: SDP });
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'refused', code: 'refused', meta_error_code: 138006 }]);
    for (const code of ['not_claimed', 'already_answering', 'disconnected'] as const) {
      h.answerCall.mockRejectedValueOnce(new CallError(code, 409));
      expect((await answer({ sdp: SDP })).status).toBe(409);
    }
    h.answerCall.mockRejectedValueOnce(new CallError('not_found', 404));
    expect((await answer({ sdp: SDP })).status).toBe(404);

    h.hangupCall.mockResolvedValueOnce({ status: 'uncertain' });
    const unclear = await call(hangupPOST as Handler, 'POST');
    expect(unclear.status).toBe(202);
    expect(unclear.headers.get('cache-control')).toBe('private, no-store');
    for (const status of ['ending', 'released', 'ended']) {
      h.hangupCall.mockResolvedValueOnce({ status });
      expect((await call(hangupPOST as Handler, 'POST')).status).toBe(200);
    }
    const rejected = await call(rejectPOST as Handler, 'POST');
    expect(await rejected.json()).toEqual({ status: 'rejected', meta: 'ok' });
  });
});

describe('GET /api/calls/active', () => {
  it('says enabled:false to a viewer without calling the library', async () => {
    h.role = 'viewer';
    const res = await activeGET();
    expect(await res.json()).toEqual({ enabled: false });
    expect(h.listActiveCalls).not.toHaveBeenCalled();
    // The role is checked before the rate limit, so a viewer's tab writes no limiter row.
    h.rateOk = false;
    expect((await activeGET()).status).toBe(200);
  });

  it('adds the poll interval for members who may take calls, and is never cached', async () => {
    const res = await activeGET();
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ enabled: true, ringing: [], mine: [], poll_ms: 4000 });
    h.listActiveCalls.mockResolvedValueOnce({ enabled: false });
    expect(await (await activeGET()).json()).toEqual({ enabled: false });
    h.rateOk = false;
    expect((await activeGET()).status).toBe(429);
  });
});
