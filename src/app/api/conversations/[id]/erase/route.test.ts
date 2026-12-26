// POST /api/conversations/{id}/erase (A01 225): the switch, session, Origin/CSRF proof, admin role and rate limit come
// before the queued request; fixed codes for refusals.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({ role: 'admin', signedIn: true, mutationOk: true, allowed: true, found: true, busy: false, custom: false, calls: [] as unknown[][] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's', ...(h.custom ? { customRole: { id: 'r' } } : {}) };
  },
  assertMutation: async () => {
    if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin');
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: h.allowed, limit: 1, remaining: 0, reset: Date.now() + 1000 }),
}));
vi.mock('@/lib/inbox/chat-delete-job', () => ({
  requestChatDelete: async (...args: unknown[]) => {
    h.calls.push(args);
    if (h.busy) throw new (await import('@/lib/inbox/chat-delete-guard')).ChatBusyError();
    return h.found;
  },
}));

import { POST } from './route';

const call = (body: unknown = { action: 'clear' }, id = CHAT) => POST(new Request(`http://localhost/api/conversations/${id}/erase`,
  { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.stubEnv('INBOX_CHAT_DELETE_ENABLED', 'true');
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, allowed: true, found: true, busy: false, custom: false, calls: [] });
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/conversations/[id]/erase', () => {
  it('queues either action for an admin or owner in their own workspace', async () => {
    for (const [role, action] of [['admin', 'clear'], ['owner', 'delete']] as const) {
      h.role = role;
      const res = await call({ action });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ queued: true });
      expect(h.calls.pop()).toEqual([{ accountId: ACCOUNT, userId: USER, role }, CHAT, action]);
    }
  });

  it('answers 404 while the switch is off, before anything else', async () => {
    h.signedIn = false;
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('INBOX_CHAT_DELETE_ENABLED', value);
      expect((await call()).status).toBe(404);
    }
    expect(h.calls).toEqual([]);
  });

  it('refuses agents and viewers, a missing session, a failed CSRF check and too many requests', async () => {
    for (const role of ['agent', 'viewer']) {
      h.role = role;
      expect((await call()).status).toBe(403);
    }
    // A custom role with Manage in chats reaches the route as an admin.
    Object.assign(h, { role: 'admin', custom: true });
    expect((await call()).status).toBe(403);
    Object.assign(h, { role: 'owner', custom: false });
    h.mutationOk = false;
    expect((await call()).status).toBe(403);
    h.mutationOk = true;
    h.allowed = false;
    expect((await call()).status).toBe(429);
    h.signedIn = false;
    expect((await call()).status).toBe(401);
    expect(h.calls).toEqual([]);
  });

  it('refuses an unknown action, a bad body or id, and a chat that is not here', async () => {
    for (const body of [{}, { action: 'archive' }, 'not json', 'null']) expect((await call(body)).status).toBe(400);
    expect((await call({ action: 'clear' }, 'x')).status).toBe(400);
    expect(h.calls).toEqual([]);
    h.found = false;
    expect((await call()).status).toBe(404);
  });

  it('answers 409 while a contact merge moves the chat', async () => {
    h.busy = true;
    const res = await call();
    expect([res.status, await res.json()]).toEqual([409, { error: 'chat_busy' }]);
  });
});
