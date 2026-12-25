// GET/PUT /api/webchat/widgets/[id]/agent-rules (v1.5-j): 404 while WEBCHAT_ENABLED or WEBCHAT_AI_ENABLED is off (before
// the session); admins and owners only; PUT needs Origin + CSRF and is rate-limited; a malformed id is 404; a bad body is
// 400; a save forgets the widget gate. The real tenancy and RLS: src/lib/webchat/agent-rules-store.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const AGENT = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({
  role: 'admin', rateOk: true, session: vi.fn(), mutation: vi.fn(), tenant: vi.fn(), widgetRows: [] as unknown[],
  load: vi.fn(), agents: vi.fn(), replace: vi.fn(), forget: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session,
  resolveSession: async () => null,
  resolveEnrollmentSession: async () => null,
  assertMutation: h.mutation,
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: h.rateOk, limit: 30, remaining: 0, reset: Date.now() + 1000 }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => { h.tenant(ctx); return fn({ $queryRaw: async () => h.widgetRows }); },
}));
vi.mock('@/lib/webchat/agent-rules-store', () => ({ loadAgentRulesTx: h.load, listRuleAgentsTx: h.agents, replaceAgentRules: h.replace }));
vi.mock('@/lib/webchat/public-config', () => ({ forgetWidgetGate: h.forget }));

import { GET, PUT } from './route';
import { ForbiddenError } from '@/lib/auth/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { WebchatError } from '@/lib/webchat/widgets';

const rule = { pattern: '/pricing*', agent_id: AGENT, greeting: 'Hi', starters: ['Plans?'] };
const url = (id: string) => `http://localhost/api/webchat/widgets/${id}/agent-rules`;
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id = WIDGET) => GET(new Request(url(id)), params(id));
const put = (body: unknown, id = WIDGET) => PUT(new Request(url(id), {
  method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }), params(id));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
  h.role = 'admin';
  h.rateOk = true;
  h.widgetRows = [{ id: WIDGET }];
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.mutation.mockResolvedValue(undefined);
  h.load.mockResolvedValue([rule]);
  h.agents.mockResolvedValue([{ id: AGENT, name: 'Sales', webchat: true }]);
  h.replace.mockImplementation(async (_tx, _ctx, _id, rules) => ({ rules, publicKey: 'wk_abcdefghijklmnopqrstuvwx' }));
});

describe('switches', () => {
  it.each([['WEBCHAT_ENABLED', 'false'], ['WEBCHAT_AI_ENABLED', '']])('answers 404 when %s is off, before the session', async (name, value) => {
    vi.stubEnv(name, value);
    for (const res of [await get(), await put({ rules: [rule] })]) expect(res.status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.replace).not.toHaveBeenCalled();
  });
});

describe('access', () => {
  it.each(['viewer', 'agent'])('refuses a %s with 403', async (role) => {
    h.role = role;
    for (const res of [await get(), await put({ rules: [rule] })]) expect(res.status).toBe(403);
    expect(h.replace).not.toHaveBeenCalled();
  });

  it('checks Origin + CSRF on PUT (not GET) before any write', async () => {
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await get()).status).toBe(200);
    expect((await put({ rules: [rule] })).status).toBe(403);
    expect(h.replace).not.toHaveBeenCalled();
  });

  it('answers 429 when rate-limited', async () => {
    h.rateOk = false;
    expect((await put({ rules: [rule] })).status).toBe(429);
    expect(h.replace).not.toHaveBeenCalled();
  });
});

describe('GET', () => {
  it('returns the rules and the agents', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ rules: [rule], agents: [{ id: AGENT, name: 'Sales', webchat: true }] });
    expect(h.tenant).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' });
  });

  it('answers 404 for a malformed id and for a missing or foreign widget', async () => {
    expect((await get('nope')).status).toBe(404);
    expect(h.tenant).not.toHaveBeenCalled();
    h.widgetRows = [];
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(h.load).not.toHaveBeenCalled();
  });
});

describe('PUT', () => {
  it('saves the normalised rules and forgets the gate', async () => {
    const res = await put({ rules: [{ ...rule, pattern: 'https://shop.example.com/pricing/', greeting: '  Hi  ' }] });
    expect(res.status).toBe(200);
    const saved = [{ ...rule, pattern: '/pricing' }];
    expect(await res.json()).toEqual({ rules: saved });
    expect(h.replace).toHaveBeenCalledWith(expect.anything(), { accountId: ACCOUNT, userId: USER }, WIDGET, saved);
    expect(h.forget).toHaveBeenCalledWith('wk_abcdefghijklmnopqrstuvwx');
  });

  it.each([
    ['not JSON', '{'], ['no rules key', {}], ['an extra key', { rules: [], x: 1 }], ['a regular expression', { rules: [{ ...rule, pattern: '(.*)' }] }],
    ['eleven rules', { rules: Array.from({ length: 11 }, (_, i) => ({ ...rule, pattern: `/p${i}` })) }],
  ])('answers 400 for %s', async (_label, body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
    expect(h.replace).not.toHaveBeenCalled();
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed id, and maps store errors', async () => {
    expect((await put({ rules: [] }, 'nope')).status).toBe(404);
    h.replace.mockRejectedValueOnce(new WebchatError('not_found'));
    expect((await put({ rules: [] })).status).toBe(404);
    h.replace.mockRejectedValueOnce(new PlanLimitError('ai_assistant'));
    expect(await (await put({ rules: [rule] })).json()).toEqual({ error: 'plan_limit' });
    h.replace.mockRejectedValueOnce(new WebchatError('invalid_request'));
    expect((await put({ rules: [rule] })).status).toBe(400);
    expect(h.forget).not.toHaveBeenCalled();
  });
});
