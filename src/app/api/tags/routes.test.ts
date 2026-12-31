// A07 (150): the tag routes: off is a 404 before the session is read, every member lists, only admins change or see where a tag is used,
// every write needs the CSRF proof, the rate limit and a small body, and the session's workspace and member count, whatever the body says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  signedIn: true, csrf: true, allowed: true, role: 'admin', sessions: 0, limits: [] as unknown[][],
  lib: Object.fromEntries(['listManagedTags', 'tagUsage', 'updateTag', 'deleteTag', 'bulkTags'].map((name) => [name, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError, UnauthorizedError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => { h.sessions++; if (!h.signedIn) throw new UnauthorizedError(); return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }; },
    assertMutation: async () => { if (!h.csrf) throw new ForbiddenError('CSRF'); },
  };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: (...args: unknown[]) => { h.limits.push(args); return { success: h.allowed }; },
  rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/contacts/tag-manage', async (original) => ({ ...(await original<object>()), ...h.lib }));

import { TagManageError } from '@/lib/contacts/tag-manage';
import * as tags from './route';
import * as tag from './[id]/route';
import * as bulk from './bulk/route';

const BODY = { name: 'x', account_id: 'other', user_id: 'other' };
const request = (method: string, body: unknown = BODY, query = '') => new Request(`http://localhost/api/tags${query}`, { method,
  ...(method === 'GET' || method === 'DELETE' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const context = (id: string) => ({ params: Promise.resolve({ id }) });
type Call = [name: string, run: (id?: string, body?: unknown) => Promise<Response>, lib: string];
const LIST: Call = ['GET list', () => tags.GET(request('GET')), 'listManagedTags'];
const USAGE: Call = ['GET usage', () => bulk.GET(request('GET', null, `?ids=${ID},${ACCOUNT}`)), 'tagUsage'];
const PATCH: Call = ['PATCH', (id = ID, body) => tag.PATCH(request('PATCH', body), context(id)), 'updateTag'];
const DELETE: Call = ['DELETE', (id = ID) => tag.DELETE(request('DELETE'), context(id)), 'deleteTag'];
const BULK: Call = ['POST bulk', (_id, body) => bulk.POST(request('POST', body)), 'bulkTags'];
const writes = [PATCH, DELETE, BULK], all = [LIST, USAGE, ...writes];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { signedIn: true, csrf: true, allowed: true, role: 'admin', sessions: 0, limits: [] });
  for (const fn of Object.values(h.lib)) fn.mockReset().mockResolvedValue({ id: ID });
  vi.stubEnv('CONTACT_TOOLS_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('tag routes (A07)', () => {
  it.each(all)('%s is 404 without reading the session while the switch is off', async (_name, run, lib) => {
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('CONTACT_TOOLS_ENABLED', value);
      const res = await run();
      expect([res.status, (await res.json()).code]).toEqual([404, 'not_found']);
    }
    expect(h.sessions).toBe(0);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it.each(all)('%s: an admin may, a stranger may not, and it is never cached', async (_name, run, lib) => {
    const res = await run();
    expect([res.status, res.headers.get('Cache-Control')]).toEqual([200, 'private, no-store']);
    h.signedIn = false;
    expect((await run()).status).toBe(401);
    expect(h.lib[lib]).toHaveBeenCalledOnce();
  });

  it('agents and viewers list, and are refused everything else', async () => {
    for (const role of ['agent', 'viewer']) {
      h.role = role;
      expect((await LIST[1]()).status).toBe(200);
      for (const [name, run, lib] of [USAGE, ...writes]) {
        expect((await run()).status, `${role} ${name}`).toBe(403);
        expect(h.lib[lib], name).not.toHaveBeenCalled();
      }
    }
  });

  it.each(writes)('%s needs the CSRF proof and passes the rate limit', async (_name, run, lib) => {
    h.csrf = false;
    expect((await run()).status).toBe(403);
    Object.assign(h, { csrf: true, allowed: false });
    expect((await run()).status).toBe(429);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it('allows ten bulk requests a minute for each member', async () => {
    await BULK[1]();
    expect(h.limits).toEqual([[`tags:bulk:${USER}`, { limit: 10, windowMs: 60_000 }]]);
  });

  it.each([PATCH, BULK])('%s refuses a body over 8 KB and a body that is no JSON', async (name, run, lib) => {
    const res = await run(ID, { name: 'x'.repeat(9000) });
    expect([res.status, await res.json()]).toEqual([413, { error: 'too_large', code: 'too_large' }]);
    const broken = new Request('http://localhost/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    const bad = await (name === 'PATCH' ? tag.PATCH(broken, context(ID)) : bulk.POST(broken));
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_tag']);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it("uses the session's workspace, member and role, and passes the ids on", async () => {
    for (const [, run] of all) await run();
    const who = { accountId: ACCOUNT, userId: USER, role: 'admin' };
    expect(h.lib.listManagedTags.mock.calls[0][1]).toBe(ACCOUNT);
    expect(h.lib.tagUsage.mock.calls[0].slice(1)).toEqual([ACCOUNT, [ID, ACCOUNT]]);
    expect(h.lib.updateTag.mock.calls[0]).toEqual([who, ID, BODY]);
    expect(h.lib.deleteTag.mock.calls[0]).toEqual([who, ID]);
    expect(h.lib.bulkTags.mock.calls[0]).toEqual([who, BODY]);
  });

  it('an id that is no uuid is 404, and a refusal keeps its code', async () => {
    for (const [name, run, lib] of [PATCH, DELETE]) {
      expect((await run('nope')).status, name).toBe(404);
      expect(h.lib[lib], name).not.toHaveBeenCalled();
    }
    h.lib.updateTag.mockRejectedValue(new TagManageError('name_taken'));
    const res = await PATCH[1]();
    expect([res.status, await res.json()]).toEqual([409, { error: 'name_taken', code: 'name_taken' }]);
  });
});
