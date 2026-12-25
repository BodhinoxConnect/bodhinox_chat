// The browser test-call routes (ca1-e 3.8) with the library replaced: 404 before the session while the switch is off, the
// order role -> mutation origin -> permission -> limit -> body, every refusal code, and that no reply carries a claim.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const AGENT = 'aaaaaaaa-3333-4333-8333-333333333333';
const CALL = 'bbbbbbbb-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'agent', restricted: false, badOrigin: false, rateOk: true, order: [] as string[],
  requireRole: vi.fn(), requirePermission: vi.fn(), assertMutation: vi.fn(), checkRateLimit: vi.fn(),
  startTestCall: vi.fn(), endTestCall: vi.fn(), testCallsConfigured: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const { AuthError, ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  h.requireRole.mockImplementation(async (min: 'agent') => {
    h.order.push('role');
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } };
  });
  return {
    requireRole: h.requireRole,
    toErrorResponse: (error: unknown) => Response.json({ error: error instanceof AuthError ? error.message : 'Internal server error' },
      { status: error instanceof AuthError ? error.status : 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.assertMutation.mockImplementation(async () => { h.order.push('mutation'); if (h.badOrigin) throw new ForbiddenError('Invalid request origin'); });
  return { requireSession: async () => ({}), assertMutation: h.assertMutation };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.requirePermission.mockImplementation(async () => { h.order.push('permission'); if (h.restricted) throw new ForbiddenError('This feature is turned off for your role'); });
  return { requirePermission: h.requirePermission };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 1, windowMs: 1 } }, checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/voice/test-call', async (original) => ({
  ...(await original<object>()), startTestCall: h.startTestCall, endTestCall: h.endTestCall, testCallsConfigured: h.testCallsConfigured,
}));

import { TestCallError, type TestCallCode } from '@/lib/voice/test-call';
import { POST as endPOST } from './[id]/end/route';
import { GET, POST } from './route';

const start = (body: unknown = { agent_id: AGENT }) => POST(new Request('http://localhost/api/voice/test-calls', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' },
}));
const status = () => GET(new Request('http://localhost/api/voice/test-calls'));
const end = (id = CALL) => endPOST(new Request(`http://localhost/api/voice/test-calls/${id}/end`, { method: 'POST' }), { params: Promise.resolve({ id }) });
const member = { accountId: ACCOUNT, userId: USER, role: 'agent' };
const STARTED = { call_id: CALL, url: 'wss://bodhinox-test.livekit.cloud', token: 'browser.jwt.token', expires_in: 120, max_call_seconds: 300 };
const ALL: [string, () => Promise<Response>][] = [['status', status], ['start', start], ['end', end]];

beforeEach(() => {
  process.env.VOICE_AGENT_ENABLED = 'true';
  Object.assign(h, { role: 'agent', restricted: false, badOrigin: false, rateOk: true, order: [] });
  for (const fn of [h.startTestCall, h.endTestCall, h.testCallsConfigured, h.checkRateLimit]) fn.mockReset();
  h.checkRateLimit.mockImplementation(async () => { h.order.push('limit'); return { success: h.rateOk }; });
  h.startTestCall.mockImplementation(async () => { h.order.push('work'); return STARTED; });
  h.endTestCall.mockImplementation(async () => { h.order.push('work'); return { ended: true }; });
  h.testCallsConfigured.mockReturnValue(true);
  h.requireRole.mockClear(); h.requirePermission.mockClear(); h.assertMutation.mockClear();
});

describe.each(ALL)('test-call route: %s', (name, send) => {
  it.each([undefined, 'false', 'TRUE', '1'])('answers 404 before the session is read while the switch is %j', async (value) => {
    if (value === undefined) delete process.env.VOICE_AGENT_ENABLED;
    else process.env.VOICE_AGENT_ENABLED = value;
    const response = await send();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found', code: 'not_found' });
    expect(h.order).toEqual([]);
    expect(h.requireRole).not.toHaveBeenCalled();
  });

  it('runs the checks in their order, as an agent with voice.use', async () => {
    expect((await send()).status).toBeLessThan(300);
    expect(h.order).toEqual(name === 'status' ? ['role', 'permission', 'limit'] : ['role', 'mutation', 'permission', 'limit', 'work']);
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(h.requirePermission).toHaveBeenCalledWith(member, 'voice.use');
  });

  it('refuses a viewer before anything else', async () => {
    h.role = 'viewer';
    expect((await send()).status).toBe(403);
    expect(h.order).toEqual(['role']);
  });

  it('refuses a member whose voice.use was taken away, and does no work', async () => {
    h.restricted = true;
    expect((await send()).status).toBe(403);
    expect(h.order.at(-1)).toBe('permission');
    expect(h.startTestCall).not.toHaveBeenCalled();
    expect(h.endTestCall).not.toHaveBeenCalled();
  });

  it('answers 429 over the limit, and does no work', async () => {
    h.rateOk = false;
    expect((await send()).status).toBe(429);
    expect(h.order.at(-1)).toBe('limit');
    expect(h.startTestCall).not.toHaveBeenCalled();
    expect(h.endTestCall).not.toHaveBeenCalled();
  });

  it('is private and never stored', async () => {
    expect((await send()).headers.get('cache-control')).toBe('private, no-store');
  });
});

describe.each([['start', start], ['end', end]] as [string, () => Promise<Response>][])('test-call route: %s changes something', (_name, send) => {
  it('refuses a request from another origin before the permission and the limit', async () => {
    h.badOrigin = true;
    expect((await send()).status).toBe(403);
    expect(h.order).toEqual(['role', 'mutation']);
    expect(h.startTestCall).not.toHaveBeenCalled();
    expect(h.endTestCall).not.toHaveBeenCalled();
  });
});

describe('GET /api/voice/test-calls', () => {
  it('says whether tests are set up, and nothing else', async () => {
    expect(await (await status()).json()).toEqual({ available: true });
    h.testCallsConfigured.mockReturnValue(false);
    expect(await (await status()).json()).toEqual({ available: false });
  });

  it('does not check the mutation origin for a read', async () => {
    await status();
    expect(h.assertMutation).not.toHaveBeenCalled();
  });
});

describe('POST /api/voice/test-calls', () => {
  it('starts a test for the member of the session and answers 201 with the token of one room', async () => {
    const response = await start();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(STARTED);
    expect(h.startTestCall).toHaveBeenCalledWith(member, AGENT);
  });

  it('counts starts per member: 10 an hour', async () => {
    await start();
    expect(h.checkRateLimit).toHaveBeenCalledWith(`voice:test-call:${USER}`, { limit: 10, windowMs: 3_600_000 });
  });

  it.each([
    ['no body', ''], ['not JSON', '{'], ['an array', []], ['no agent', {}], ['not a UUID', { agent_id: 'legacy' }], ['a number', { agent_id: 7 }],
    ['an extra field', { agent_id: AGENT, account_id: ACCOUNT }], ['a room', { agent_id: AGENT, room: 'app_x' }],
    ['a phone number', { agent_id: AGENT, to: '+911234567890' }],
  ])('answers 400 for %s and starts nothing', async (_name, body) => {
    const response = await start(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid', code: 'invalid' });
    expect(h.startTestCall).not.toHaveBeenCalled();
  });

  it.each([
    ['not_configured', 503], ['ai_off', 409], ['line_off', 409], ['no_agent', 409], ['plan_off', 409], ['workspace_suspended', 409],
    ['test_limit', 429], ['dispatch_failed', 502],
  ] as [TestCallCode, number][])('answers %s with %i and its code only', async (code, expected) => {
    h.startTestCall.mockRejectedValue(new TestCallError(code));
    const response = await start();
    expect(response.status).toBe(expected);
    expect(await response.json()).toEqual({ error: code, code });
  });

  it('409 test_running names the member\'s own open test, so the panel can end it', async () => {
    h.startTestCall.mockRejectedValue(new TestCallError('test_running', CALL));
    const response = await start();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'test_running', code: 'test_running', call_id: CALL });
  });

  it('an unexpected error is a plain 500 without its message', async () => {
    h.startTestCall.mockRejectedValue(new Error(`bvc_${'c'.repeat(43)} leaked for app_room`));
    const response = await start();
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('bvc_');
    expect(text).not.toContain('app_room');
  });
});

describe('POST /api/voice/test-calls/[id]/end', () => {
  it('ends the test of the path for the member of the session', async () => {
    const response = await end();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ended: true });
    expect(h.endTestCall).toHaveBeenCalledWith(member, CALL);
  });

  it('answers 404 for an id that is not a UUID, without asking the library', async () => {
    for (const id of ['legacy', '1', `${CALL}x`, "' OR 1=1 --"]) {
      const response = await end(id);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found', code: 'not_found' });
    }
    expect(h.endTestCall).not.toHaveBeenCalled();
  });

  it('answers 404 for a call the member may not end, as for one that does not exist', async () => {
    h.endTestCall.mockRejectedValue(new TestCallError('not_found'));
    const response = await end();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found', code: 'not_found' });
  });
});
