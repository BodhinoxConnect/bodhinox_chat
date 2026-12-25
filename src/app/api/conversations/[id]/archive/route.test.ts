// POST /api/conversations/{id}/archive: 404 before the session while off; then session, Origin/CSRF, role, rate limit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'agent', mutationOk: true, limited: false, sessions: 0, transactions: 0, rows: [] as unknown[] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
  assertMutation: async () => {
    if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin');
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({ error: 'rate_limited' }, { status: 429 }),
}));
// Unless h.rows is set, every transaction finds nothing: another workspace's chat, or a hidden one.
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, run: (tx: unknown) => unknown) => {
    h.transactions += 1;
    return run({ $queryRaw: async () => h.rows, $executeRaw: async () => 0 });
  },
}));

import { POST } from './route';

const call = (body: unknown = BODY, id = CONVERSATION) => POST(
  new Request('http://localhost/api/conversations/x/archive', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const BODY = { archived: true };

beforeEach(() => {
  Object.assign(h, { role: 'agent', mutationOk: true, limited: false, sessions: 0, transactions: 0, rows: [] });
  vi.stubEnv('INBOX_ARCHIVE_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/conversations/{id}/archive', () => {
  it('is not there while switched off, before any session is read', async () => {
    vi.stubEnv('INBOX_ARCHIVE_ENABLED', '');
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not_available' });
    expect(h.sessions).toBe(0);
  });
  it('refuses a viewer, a failed Origin/CSRF check and too many requests, changing nothing', async () => {
    h.role = 'viewer';
    expect((await call()).status).toBe(403);
    h.role = 'agent';
    h.mutationOk = false;
    expect((await call()).status).toBe(403);
    h.mutationOk = true;
    h.limited = true;
    expect((await call()).status).toBe(429);
    expect(h.transactions).toBe(0);
  });
  it('answers 404 for a malformed id and for a chat the member cannot see', async () => {
    expect((await call(BODY, 'nope')).status).toBe(404);
    expect(h.transactions).toBe(0);
    const res = await call();
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(await res.json()).toMatchObject({ code: 'not_found' });
  });
  it('answers 409 for an open chat, and for a spam chat while spam protection is on', async () => {
    h.rows = [{ status: 'open', spam: false }];
    expect(await (await call()).json()).toMatchObject({ code: 'not_resolved' });
    h.rows = [{ status: 'closed', spam: true }];
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'spam_chat' });
  });
  it.each([{}, { archived: 'yes' }, null])('refuses a body without a true or false (%j)', async (body) => {
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_request' });
    expect(h.transactions).toBe(0);
  });
});
