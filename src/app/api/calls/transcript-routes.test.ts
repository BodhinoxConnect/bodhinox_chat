// v2.0-e2: the call transcript route with the library mocked: the switch gate, roles, permissions, CSRF, rate limits, answers.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CALL = '33333333-3333-4333-8333-333333333333';
const REC = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'agent', denied: '', mutationOk: true, blocked: '', limits: [] as string[], configured: true,
  requireRole: vi.fn(), read: vi.fn(), enqueue: vi.fn(), room: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/auth/account', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  h.requireRole.mockImplementation(async (min: 'agent') => {
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } };
  });
  return {
    requireRole: h.requireRole,
    toErrorResponse: (error: { status?: number; message?: string }) => Response.json({ error: error.message }, { status: error.status ?? 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role }),
    assertMutation: async () => { if (!h.mutationOk) throw new ForbiddenError('Invalid request origin'); },
  };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requirePermission: async (_ctx: unknown, permission: string) => { if (permission === h.denied) throw new ForbiddenError('Off for your role'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { aiAssistUser: {}, aiAssistAccount: {} },
  checkRateLimit: async (key: string) => { h.limits.push(key); return { success: key !== h.blocked }; },
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/calls/recordings', () => ({ auditPlayback: h.audit }));
vi.mock('@/lib/calls/transcript-flag', () => ({ callTranscriptsConfigured: () => h.configured }));
vi.mock('@/lib/calls/transcripts', () => ({ readTranscript: h.read, enqueueCallTranscript: h.enqueue, requireCallTranscriptRoom: h.room }));

import { AiMemberLimitError } from '@/lib/ai/member-limits';
import { CallError } from '@/lib/calls/errors';
import { GET, POST } from './[id]/transcript/route';

const params = (id = CALL) => ({ params: Promise.resolve({ id }) });
const get = (query = '', id = CALL) => GET(new Request(`http://localhost/api/calls/x/transcript${query}`), params(id));
const post = (id = CALL) => POST(new Request('http://localhost/api/calls/x/transcript', { method: 'POST' }), params(id));
const ready = { recording_id: REC, status: 'ready', text: 'what was said', language: 'en', error: null, can_request: false };

beforeEach(() => {
  process.env.WHATSAPP_CALLING_ENABLED = process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
  Object.assign(h, { role: 'agent', denied: '', mutationOk: true, blocked: '', limits: [], configured: true });
  h.requireRole.mockClear();
  h.read.mockReset().mockResolvedValue(ready);
  h.enqueue.mockReset().mockResolvedValue('queued');
  h.room.mockReset().mockResolvedValue(undefined);
  h.audit.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllEnvs(); delete process.env.WHATSAPP_CALLING_ENABLED; delete process.env.WHATSAPP_CALL_RECORDING_ENABLED; });

it('answers 404 before the session is read while either switch is off', async () => {
  for (const off of ['WHATSAPP_CALL_RECORDING_ENABLED', 'WHATSAPP_CALLING_ENABLED']) {
    process.env.WHATSAPP_CALLING_ENABLED = process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
    delete process.env[off];
    expect([(await get()).status, (await post()).status]).toEqual([404, 404]);
  }
  expect(h.requireRole).not.toHaveBeenCalled();
});

it('needs the role, the permissions, the rate limits and, to ask, a same-origin request', async () => {
  h.role = 'viewer';
  expect([(await get()).status, (await post()).status]).toEqual([403, 403]);
  h.role = 'agent';
  h.denied = 'calls.use';
  expect([(await get()).status, (await post()).status]).toEqual([403, 403]);
  h.denied = 'ai.assist';
  expect((await post()).status).toBe(403);
  h.denied = '';
  h.mutationOk = false;
  expect((await post()).status).toBe(403);
  h.mutationOk = true;
  h.blocked = `calls:transcript:${USER}`;
  expect((await get()).status).toBe(429);
  h.blocked = `calls:transcript-state:${USER}`;
  expect((await get('?state=1')).status).toBe(429);
  for (h.blocked of [`calls:action:${USER}`, `ai-assist:${USER}`, `ai-assist-acct:${ACCOUNT}`]) expect((await post()).status).toBe(429);
  expect(h.read).not.toHaveBeenCalled();
  expect(h.enqueue).not.toHaveBeenCalled();
});

it('serves the text privately, audited, and without what only we need to know', async () => {
  const response = await get();
  expect([response.status, response.headers.get('cache-control')]).toEqual([200, 'private, no-store']);
  expect(await response.json()).toEqual({ status: 'ready', text: 'what was said', language: 'en', error: null, can_request: false });
  expect(h.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER }), CALL, 'calls.transcript.viewed');
  h.audit.mockRejectedValue(new Error('db down'));
  expect((await get()).status).toBe(500);
});

it('leaves the text out, and audits nothing, for a page that only waits', async () => {
  expect((await (await get('?state=1')).json()).text).toBeNull();
  h.read.mockResolvedValue({ ...ready, status: 'pending', text: null });
  expect((await (await get()).json()).status).toBe('pending');
  expect(h.audit).not.toHaveBeenCalled();
});

it('counts a page that waits apart from a member who reads', async () => {
  h.blocked = `calls:transcript-state:${USER}`;
  expect((await get()).status).toBe(200);
  h.blocked = `calls:transcript:${USER}`;
  expect((await get('?state=1')).status).toBe(200);
  expect(h.limits).toEqual([`calls:transcript:${USER}`, `calls:transcript-state:${USER}`]);
});

it("checks the member's own AI limit before it queues, only with the switch on and when they can ask (backlog 367)", async () => {
  h.room.mockRejectedValue(new AiMemberLimitError('own limit'));
  h.read.mockResolvedValue({ ...ready, status: 'failed', text: null, can_request: true });
  expect((await post()).status).toBe(202);
  expect(h.room).not.toHaveBeenCalled();
  h.enqueue.mockClear();
  vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
  expect((await post()).status).toBe(402);
  expect(h.room).toHaveBeenCalledExactlyOnceWith(ACCOUNT, USER, REC);
  expect(h.enqueue).not.toHaveBeenCalled();
  h.read.mockResolvedValue(ready);
  h.enqueue.mockResolvedValue('exists');
  expect((await post()).status).toBe(200);
  expect(h.room).toHaveBeenCalledOnce();
});

it('asks for a transcript of a call the member can see', async () => {
  for (const [result, status, body] of [['queued', 202, { status: 'pending' }], ['exists', 200, { status: 'exists' }],
    ['limit', 409, { error: 'limit', code: 'limit' }], ['not_available', 409, { error: 'not_available', code: 'not_available' }]] as const) {
    h.enqueue.mockResolvedValue(result);
    const response = await post();
    expect([response.status, await response.json()]).toEqual([status, body]);
  }
  expect(h.enqueue).toHaveBeenCalledWith({ accountId: ACCOUNT, recordingId: REC, requestedBy: USER });
  h.enqueue.mockClear();
  h.configured = false;
  expect((await post()).status).toBe(409);
  h.configured = true;
  h.read.mockRejectedValue(new CallError('not_found', 404));
  expect([(await post()).status, (await get()).status, (await post('x')).status, (await get('', 'x')).status]).toEqual([404, 404, 404, 404]);
  expect(h.enqueue).not.toHaveBeenCalled();
});
