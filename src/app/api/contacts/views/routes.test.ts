// A07 (176): saved contact views: off is a 404 before the session is read, a viewer may use their own, every write needs the CSRF
// proof, the rate limit and a small body, and the session's workspace and member count, whatever the body says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  signedIn: true, csrf: true, allowed: true, sessions: 0,
  lib: Object.fromEntries(['listContactViews', 'createContactView', 'reorderContactViews', 'updateContactView', 'deleteContactView'].map((name) => [name, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError, UnauthorizedError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => { h.sessions++; if (!h.signedIn) throw new UnauthorizedError(); return { userId: USER, accountId: ACCOUNT, role: 'viewer', sessionId: 's' }; },
    assertMutation: async () => { if (!h.csrf) throw new ForbiddenError('CSRF'); },
  };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: () => ({ success: h.allowed }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/contacts/views', async (original) => ({ ...(await original<object>()), ...h.lib }));

import { ContactViewError } from '@/lib/contacts/views';
import * as views from './route';
import * as view from './[id]/route';

const BODY = { name: 'x', account_id: 'other', user_id: 'other' };
const request = (method: string, body: unknown = BODY) => new Request('http://localhost/api/contacts/views', { method,
  ...(method === 'GET' || method === 'DELETE' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const context = (id: string) => ({ params: Promise.resolve({ id }) });
type Call = [name: string, run: (id?: string, body?: unknown) => Promise<Response>, lib: string];
const read: Call = ['GET', () => views.GET(request('GET')), 'listContactViews'];
const POST: Call = ['POST', (_id, body) => views.POST(request('POST', body)), 'createContactView'];
const PUT: Call = ['PUT', (_id, body) => views.PUT(request('PUT', body)), 'reorderContactViews'];
const PATCH: Call = ['PATCH', (id = ID, body) => view.PATCH(request('PATCH', body), context(id)), 'updateContactView'];
const DELETE: Call = ['DELETE', (id = ID) => view.DELETE(request('DELETE'), context(id)), 'deleteContactView'];
const writes = [POST, PUT, PATCH, DELETE];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { signedIn: true, csrf: true, allowed: true, sessions: 0 });
  for (const fn of Object.values(h.lib)) fn.mockReset().mockResolvedValue({ id: ID });
  vi.stubEnv('CONTACT_TOOLS_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('saved contact view routes (A07)', () => {
  it.each([read, ...writes])('%s is 404 without reading the session while the switch is off', async (_name, run, lib) => {
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('CONTACT_TOOLS_ENABLED', value);
      const res = await run();
      expect([res.status, (await res.json()).code]).toEqual([404, 'not_found']);
    }
    expect(h.sessions).toBe(0);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it.each([read, ...writes])('%s is open to a viewer, not to a stranger, and is never cached', async (_name, run, lib) => {
    const res = await run();
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    h.signedIn = false;
    expect((await run()).status).toBe(401);
    expect(h.lib[lib]).toHaveBeenCalledOnce();
  });

  it.each(writes)('%s needs the CSRF proof and passes the rate limit', async (_name, run, lib) => {
    h.csrf = false;
    expect((await run()).status).toBe(403);
    Object.assign(h, { csrf: true, allowed: false });
    expect((await run()).status).toBe(429);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it.each([POST, PUT, PATCH])('%s refuses a body over 8 KB', async (_name, run, lib) => {
    const res = await run(ID, { name: 'x'.repeat(9000) });
    expect([res.status, await res.json()]).toEqual([413, { error: 'too_large', code: 'too_large' }]);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it("writes use the session's workspace and member", async () => {
    for (const [, run] of writes) await run();
    expect(h.lib.createContactView.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, BODY]);
    expect(h.lib.reorderContactViews.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, BODY]);
    expect(h.lib.updateContactView.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, ID, BODY]);
    expect(h.lib.deleteContactView.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, ID]);
  });

  it('an id that is no uuid is 404, a body that is no JSON is 400, and a refusal keeps its code', async () => {
    for (const [name, run, lib] of [PATCH, DELETE]) {
      expect((await run('nope')).status, name).toBe(404);
      expect(h.lib[lib], name).not.toHaveBeenCalled();
    }
    const broken = await views.POST(new Request('http://localhost/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }));
    expect([broken.status, (await broken.json()).code]).toEqual([400, 'invalid_view']);
    h.lib.createContactView.mockRejectedValue(new ContactViewError('limit'));
    const res = await POST[1]();
    expect([res.status, await res.json()]).toEqual([409, { error: 'limit', code: 'limit' }]);
  });
});
