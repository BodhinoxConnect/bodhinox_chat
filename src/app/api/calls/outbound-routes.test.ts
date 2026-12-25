// v2.0-c routes with the libraries mocked: the switch gate (404 before any session read), role, calls.use / calls.settings,
// CSRF, rate limits, body validation, status mapping, and what responses never carry.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CALL = '33333333-3333-4333-8333-333333333333';
const CONVERSATION = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'owner', restricted: false, mutationOk: true, spent: '' as string, limits: [] as string[], session: vi.fn(),
  listCalls: vi.fn(), placeCall: vi.fn(), getOutboundSession: vi.fn(), getConversationCallState: vi.fn(), listCallPermissions: vi.fn(),
  requestCallPermission: vi.fn(), syncCallPermission: vi.fn(), setPermissionSettings: vi.fn(),
}));
vi.mock('@/lib/auth/account', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  const { NextResponse } = await import('next/server');
  const ctx = () => { h.session(); return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } }; };
  return {
    getCurrentAccount: async () => ctx(),
    requireRole: async (min: 'agent') => {
      const out = ctx();
      if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
      return out;
    },
    toErrorResponse: (error: { status?: number; message?: string }) => NextResponse.json({ error: error.message ?? 'x' }, { status: error.status ?? 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requireSession: async () => ({ userId: USER }), assertMutation: async () => { if (!h.mutationOk) throw new ForbiddenError('Invalid request origin'); } };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requirePermission: async () => { if (h.restricted) throw new ForbiddenError('off for your role'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: async (key: string) => { h.limits.push(key); return { success: !h.spent || !key.startsWith(h.spent) }; },
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/calls/call-list', () => ({ listCalls: h.listCalls, parseCallFilter: () => ({}) }));
vi.mock('@/lib/voice/call-list', () => ({ listAllCalls: vi.fn() }));
vi.mock('@/lib/calls/outbound', () => ({ placeCall: h.placeCall, getOutboundSession: h.getOutboundSession }));
vi.mock('@/lib/whatsapp/calling/permissions', () => ({
  getConversationCallState: h.getConversationCallState, listCallPermissions: h.listCallPermissions, parsePermissionFilter: () => ({}),
  requestCallPermission: h.requestCallPermission, syncCallPermission: h.syncCallPermission, setPermissionSettings: h.setPermissionSettings,
}));

import { CallError } from '@/lib/calls/errors';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { PUT as settingsPUT } from '../whatsapp/numbers/[id]/calling/permissions/route';
import { GET as sessionGET } from './[id]/session/route';
import { POST as checkPOST } from './permissions/check/route';
import { GET as permissionsGET, POST as permissionsPOST } from './permissions/route';
import { GET as listGET, POST as placePOST } from './route';

const request = (method: string, body?: unknown, query = '') =>
  new Request(`http://localhost/api/calls${query}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const params = { params: Promise.resolve({ id: CALL }) };
const place = { call_id: CALL, conversation_id: CONVERSATION, sdp_offer: 'v=0' };
const settings = { auto_request: true, template_name: 'call_me', template_language: 'en_US' };
const routes: { name: string; run: (body?: unknown) => Promise<Response>; mutation: boolean; limit: string }[] = [
  { name: 'place', run: (body = place) => placePOST(request('POST', body)), mutation: true, limit: 'calls:place:' },
  { name: 'session', run: () => sessionGET(request('GET'), params), mutation: false, limit: 'calls:session:' },
  { name: 'permission state', run: () => permissionsGET(request('GET', undefined, `?conversation_id=${CONVERSATION}`)), mutation: false, limit: 'calls:permissions:' },
  { name: 'permission list', run: () => permissionsGET(request('GET')), mutation: false, limit: 'calls:permissions:' },
  { name: 'ask', run: (body = { conversation_id: CONVERSATION, body: 'hi' }) => permissionsPOST(request('POST', body)), mutation: true, limit: 'calls:permission-request:' },
  { name: 'check', run: (body = { conversation_id: CONVERSATION }) => checkPOST(request('POST', body)), mutation: true, limit: 'calls:permission-check:' },
  { name: 'settings', run: (body = settings) => settingsPUT(request('PUT', body), params), mutation: true, limit: 'callingSettings:' },
];
const [placeRoute, , , , ask, check, settingsRoute] = routes;
const libs = [h.placeCall, h.getOutboundSession, h.getConversationCallState, h.listCallPermissions, h.requestCallPermission, h.syncCallPermission, h.setPermissionSettings];

beforeEach(() => {
  vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_CALL_ICE_SERVERS', JSON.stringify([{ urls: 'stun:stun.example.com' }]));
  Object.assign(h, { role: 'owner', restricted: false, mutationOk: true, spent: '', limits: [] });
  for (const fn of [...libs, h.session, h.listCalls]) fn.mockReset();
  h.listCalls.mockResolvedValue({ calls: [], next_cursor: null });
  h.placeCall.mockResolvedValue({ id: CALL, status: 'dialing' });
  h.getOutboundSession.mockResolvedValue({ status: 'dialing', sdp_answer: 'v=0 answer' });
  h.getConversationCallState.mockResolvedValue({ status: 'granted', can_call: true });
  h.listCallPermissions.mockResolvedValue({ permissions: [], next_cursor: null });
  h.requestCallPermission.mockResolvedValue({ messageId: 'm1', via: 'freeform' });
  h.syncCallPermission.mockResolvedValue({ status: 'none', can_call: false });
  h.setPermissionSettings.mockResolvedValue({ enabled: true });
});
afterEach(() => vi.unstubAllEnvs());

describe('outbound calling routes', () => {
  it('answer 404 before the session is read while either switch is off; the call list keeps working', async () => {
    for (const off of ['WHATSAPP_CALLING_OUTBOUND_ENABLED', 'WHATSAPP_CALLING_ENABLED']) {
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
      vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
      vi.stubEnv(off, '');
      for (const route of routes) expect((await route.run()).status, route.name).toBe(404);
      expect(h.session).not.toHaveBeenCalled();
      for (const fn of libs) expect(fn).not.toHaveBeenCalled();
    }
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', '');
    expect((await listGET(request('GET'))).status).toBe(200);
  });

  it('refuse viewers, restricted roles, a failed CSRF check and a spent limit', async () => {
    for (const route of routes) {
      Object.assign(h, { role: 'viewer', restricted: false, mutationOk: true, spent: '' });
      expect((await route.run()).status, route.name).toBe(403);
      Object.assign(h, { role: 'owner', restricted: true });
      expect((await route.run()).status, route.name).toBe(403);
      h.restricted = false;
      if (route.mutation) {
        h.mutationOk = false;
        expect((await route.run()).status, route.name).toBe(403);
        h.mutationOk = true;
      }
      h.spent = route.limit;
      expect((await route.run()).status, route.name).toBe(429);
    }
    for (const fn of libs) expect(fn).not.toHaveBeenCalled();
  });

  it('take strict bodies', async () => {
    const bad: [(body?: unknown) => Promise<Response>, unknown[]][] = [
      [placeRoute.run, [{}, { ...place, extra: 1 }, { ...place, call_id: 'x' }, { ...place, sdp_offer: 4 }]],
      [ask.run, [{}, { conversation_id: 'x' }, { conversation_id: CONVERSATION, source: 'auto_missed' }]],
      [check.run, [{}, { conversation_id: CONVERSATION, status: 'granted' }]],
      [settingsRoute.run, [{}, { ...settings, calling_enabled: true }, { ...settings, auto_request: 'yes' }]],
    ];
    for (const [run, bodies] of bad) for (const body of bodies) expect((await run(body)).status, JSON.stringify(body)).toBe(400);
    for (const fn of libs) expect(fn).not.toHaveBeenCalled();
  });

  it('place maps its three outcomes', async () => {
    const ok = await placeRoute.run();
    expect([ok.status, await ok.json(), ok.headers.get('cache-control')]).toEqual([201, { id: CALL, status: 'dialing' }, 'private, no-store']);
    expect(h.placeCall).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'owner' }, { callId: CALL, conversationId: CONVERSATION, sdpOffer: 'v=0' });
    h.placeCall.mockResolvedValueOnce({ id: CALL, status: 'uncertain' });
    const unclear = await placeRoute.run();
    expect([unclear.status, await unclear.json()]).toEqual([202, { id: CALL, code: 'uncertain' }]);
    h.placeCall.mockRejectedValueOnce(new CallError('no_permission', 409));
    expect((await placeRoute.run()).status).toBe(409);
    h.placeCall.mockRejectedValueOnce(new CallError('refused', 422, 138001));
    const refused = await placeRoute.run();
    expect([refused.status, await refused.json()]).toEqual([422, { error: 'refused', code: 'refused', meta_error_code: 138001 }]);
  });

  it('ask maps sent, unclear and refused', async () => {
    const ok = await ask.run();
    expect([ok.status, await ok.json()]).toEqual([201, { message_id: 'm1', via: 'freeform' }]);
    expect(h.requestCallPermission.mock.calls[0][0]).toEqual({ accountId: ACCOUNT, userId: USER, role: 'owner', conversationId: CONVERSATION, body: 'hi', source: 'agent' });
    h.requestCallPermission.mockRejectedValueOnce(new UncertainDispatchError());
    const unclear = await ask.run();
    expect([unclear.status, await unclear.json()]).toEqual([202, { code: 'uncertain' }]);
    h.requestCallPermission.mockRejectedValueOnce(new CallError('limit_24h', 409));
    expect((await ask.run()).status).toBe(409);
  });

  it('ICE servers come only with a chat that can be called; the SDP answer only from the session route', async () => {
    expect(await (await routes[2].run()).json()).toEqual({ status: 'granted', can_call: true, ice_servers: [{ urls: 'stun:stun.example.com' }] });
    expect(await (await check.run()).json()).toEqual({ status: 'none', can_call: false });
    expect(await (await routes[1].run()).json()).toEqual({ status: 'dialing', sdp_answer: 'v=0 answer' });
    expect((await permissionsGET(request('GET', undefined, '?conversation_id=nope'))).status).toBe(404);
  });

  it('settings are for admins and pass a refusal through', async () => {
    h.role = 'agent';
    expect((await settingsRoute.run()).status).toBe(403);
    h.role = 'admin';
    expect(await (await settingsRoute.run()).json()).toEqual({ calling: { enabled: true } });
    expect(h.setPermissionSettings).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin' }), CALL, { autoRequest: true, templateName: 'call_me', templateLanguage: 'en_US' });
    h.setPermissionSettings.mockRejectedValueOnce(new CallError('invalid_template', 400));
    expect((await settingsRoute.run()).status).toBe(400);
  });
});
