// v3.4-b: who may list and decide what AI heard in a call, and the answers. The data itself: src/lib/ai/call-details.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333', SUGGESTION = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({ role: 'agent', custom: undefined as object | undefined, signedIn: true, mutationOk: true, allowed: true, result: 'ok',
  limits: [] as unknown[][], decided: [] as unknown[][], listed: [] as unknown[][] }));

vi.mock('@/lib/auth/account', async (original) => {
  const account = await original<typeof import('@/lib/auth/account')>();
  const { ForbiddenError, UnauthorizedError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  const getCurrentAccount = async () => {
    if (!h.signedIn) throw new UnauthorizedError();
    return { db: {}, accountId: ACCOUNT, userId: USER, role: h.role, ...(h.custom && { customRole: h.custom }) };
  };
  return { ...account, getCurrentAccount, requireRole: async (min: 'agent') => {
    const ctx = await getCurrentAccount();
    if (!hasMinRole(ctx.role as 'agent', min)) throw new ForbiddenError();
    return ctx;
  } };
});
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }),
  assertMutation: async () => {
    if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin');
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async (...args: unknown[]) => { h.limits.push(args); return { success: h.allowed, remaining: 0, reset: Date.now() + 1000, limit: 1 }; },
}));
vi.mock('@/lib/contacts/ai-suggestions', () => ({
  listAiSuggestions: async (...args: unknown[]) => { h.listed.push(args); return [{ id: SUGGESTION }]; },
  decideAiSuggestion: async (_db: unknown, ...args: unknown[]) => { h.decided.push(args); return h.result; },
}));

import { GET } from './route';
import { POST } from './[suggestionId]/route';

const url = `http://localhost/api/contacts/${CONTACT}/ai-suggestions`;
const list = (id = CONTACT) => GET(new Request(url), { params: Promise.resolve({ id }) });
const decide = (body: unknown) => POST(new Request(`${url}/${SUGGESTION}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  { params: Promise.resolve({ id: CONTACT, suggestionId: SUGGESTION }) });

beforeEach(() => {
  Object.assign(h, { role: 'agent', custom: undefined, signedIn: true, mutationOk: true, allowed: true, result: 'ok', limits: [], decided: [], listed: [] });
  vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

/** A custom role (v3.2-a) with these levels; the request's own role is its level for contacts. */
const customRole = (access: { contacts: 'viewer' | 'agent' | 'admin'; calls: 'none' | 'viewer' | 'agent' | 'admin' }) =>
  Object.assign(h, { role: access.contacts, custom: { id: 'r', name: 'R', baseRole: 'admin', restricted: [], access } });

describe('a custom role sees what was heard only as far as it may open calls', () => {
  it('nothing without access to calls', async () => {
    customRole({ contacts: 'admin', calls: 'none' });
    const res = await list();
    expect([res.status, (await res.json()).suggestions]).toEqual([200, []]);
    expect((await decide({ action: 'use', current: null })).status).toBe(404);
    expect((await decide({ action: 'dismiss' })).status).toBe(404);
    expect([h.listed, h.decided]).toEqual([[], []]);
  });

  it('else by its level for calls, and decides by its level for contacts', async () => {
    customRole({ contacts: 'agent', calls: 'viewer' });
    await list();
    expect(h.listed[0][0]).toMatchObject({ role: 'viewer' });
    expect((await decide({ action: 'dismiss' })).status).toBe(200);
    expect(h.decided[0][0]).toMatchObject({ role: 'agent', callRole: 'viewer' });
  });
});

describe('GET /api/contacts/[id]/ai-suggestions', () => {
  it('lists for every member and says who may decide', async () => {
    for (const [role, can_decide] of [['owner', true], ['agent', true], ['viewer', false]] as const) {
      h.role = role;
      const res = await list();
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.json()).toEqual({ suggestions: [{ id: SUGGESTION }], can_decide });
    }
    expect(h.listed[0]).toEqual([expect.objectContaining({ accountId: ACCOUNT, userId: USER, role: 'owner' }), CONTACT]);
  });

  it('refuses a missing session, a broken id and too many requests', async () => {
    h.signedIn = false;
    expect((await list()).status).toBe(401);
    h.signedIn = true;
    expect((await list('x')).status).toBe(404);
    h.allowed = false;
    expect((await list()).status).toBe(429);
    expect(h.listed).toEqual([]);
  });
});

describe('POST /api/contacts/[id]/ai-suggestions/[suggestionId]', () => {
  it('uses and dismisses for an agent, in their own workspace', async () => {
    const used = await decide({ action: 'use', current: 'Old Name' });
    expect([used.status, await used.json()]).toEqual([200, { status: 'used' }]);
    expect(await (await decide({ action: 'dismiss' })).json()).toEqual({ status: 'dismissed' });
    const ctx = expect.objectContaining({ accountId: ACCOUNT, userId: USER, role: 'agent' });
    expect(h.decided).toEqual([[ctx, CONTACT, SUGGESTION, 'use', 'Old Name'], [ctx, CONTACT, SUGGESTION, 'dismiss', null]]);
  });

  it('answers a code when it could not be done', async () => {
    for (const [result, status] of [['decided', 409], ['changed', 409], ['not_writable', 409], ['not_found', 404]] as const) {
      h.result = result;
      const res = await decide({ action: 'use', current: null });
      expect([res.status, (await res.json()).code]).toEqual([status, result]);
    }
  });

  it('decides nothing for a viewer, without a session or the origin proof, over the limit, on a bad body or while off', async () => {
    const refused = async (status: number, body: unknown = { action: 'use', current: null }) => expect((await decide(body)).status).toBe(status);
    h.role = 'viewer'; await refused(403); h.role = 'agent';
    h.mutationOk = false; await refused(403); h.mutationOk = true;
    h.signedIn = false; await refused(401); h.signedIn = true;
    h.allowed = false; await refused(429); h.allowed = true;
    for (const body of [{}, { action: 'delete' }, { action: 'use' }, { action: 'use', current: 1 }, 'not json', 'null']) await refused(400, body);
    vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', '1');
    await refused(404);
    expect(h.decided).toEqual([]);
  });
});
