// spam-a routes: POST /api/inbox/spam, GET/PUT /api/inbox/spam/settings, GET/POST /api/inbox/whatsapp-block. Roles, the
// switches, validation, the rate limit and the proxy's CSRF check. Real tenancy: the *.integration.test.ts files.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'agent', mark: vi.fn(), read: vi.fn(), save: vi.fn(), request: vi.fn(), status: vi.fn(),
  limit: vi.fn(), mutation: vi.fn(), resolve: vi.fn(), tenants: [] as unknown[] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }),
  resolveSession: h.resolve, resolveEnrollmentSession: async () => null, assertMutation: h.mutation,
}));
vi.mock('@/lib/data/server', () => ({ createClient: async () => ({ from: () => {
  const b: Record<string, unknown> = {};
  b.select = () => b; b.eq = () => b; b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
  return b;
} }) }));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()),
  withTenant: async (tenant: unknown, work: (tx: unknown) => unknown) => { h.tenants.push(tenant); return work({}); } }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/inbox/spam/actions', () => ({ setConversationSpam: h.mark }));
vi.mock('@/lib/inbox/spam/settings', async (original) => ({ ...(await original<typeof import('@/lib/inbox/spam/settings')>()),
  readSpamSettings: h.read, saveSpamSettings: h.save }));
vi.mock('@/lib/whatsapp/user-block', () => ({ requestWhatsAppBlock: h.request, readWhatsAppBlock: h.status }));

import { ForbiddenError } from '@/lib/auth/errors';
import { proxy } from '@/proxy';
import * as block from '../whatsapp-block/route';
import * as spam from './route';
import * as settings from './settings/route';

const req = (method: string, body: unknown) => new Request('http://x/api', { method, body: JSON.stringify(body) });
const post = (body: unknown) => spam.POST(req('POST', body));
const put = (body: unknown) => settings.PUT(req('PUT', body));
const ask = (body: unknown) => block.POST(req('POST', body));
const blockState = (id = CHAT) => block.GET(new Request(`http://x/api?conversation_id=${id}`));
const rules = { detect_links: true, detect_repeats: false, blocked_words: ['casino'] };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_BLOCK_USERS_ENABLED', 'true');
  h.role = 'agent';
  h.tenants = [];
  h.limit.mockResolvedValue({ success: true, limit: 1, remaining: 1, reset: 0 });
  h.mark.mockResolvedValue({ spam: true, reason: 'manual' });
  h.read.mockResolvedValue(rules);
  h.save.mockImplementation(async (_tx: unknown, _ctx: unknown, input: unknown) => input);
  h.request.mockResolvedValue({ state: 'blocking' });
  h.status.mockResolvedValue({ state: 'none', error_code: null });
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/inbox/spam', () => {
  it('an agent marks and unmarks, as themselves', async () => {
    const res = await post({ conversation_id: CHAT, action: 'mark' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ spam: true, reason: 'manual' });
    expect(h.tenants).toEqual([{ accountId: ACCOUNT, userId: USER, role: 'agent' }]);
    await post({ conversation_id: CHAT, action: 'unmark' });
    expect(h.mark.mock.calls.map((call) => call[3])).toEqual([true, false]);
  });
  it('refuses a viewer', async () => {
    h.role = 'viewer';
    expect((await post({ conversation_id: CHAT, action: 'mark' })).status).toBe(403);
    expect(h.mark).not.toHaveBeenCalled();
  });
  it('is 404 for a chat out of reach and 400 for another channel', async () => {
    h.mark.mockResolvedValueOnce('not_found');
    expect((await post({ conversation_id: CHAT, action: 'mark' })).status).toBe(404);
    h.mark.mockResolvedValueOnce('not_whatsapp');
    expect((await post({ conversation_id: CHAT, action: 'mark' })).status).toBe(400);
  });
  it.each([null, {}, { conversation_id: 'x', action: 'mark' }, { conversation_id: CHAT, action: 'delete' }])('refuses %j', async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(h.mark).not.toHaveBeenCalled();
  });
});

describe('/api/inbox/spam/settings', () => {
  it('is for admins only, since it shows the blocked words', async () => {
    expect((await settings.GET()).status).toBe(403);
    expect((await put(rules)).status).toBe(403);
    h.role = 'admin';
    expect(await (await settings.GET()).json()).toEqual({ settings: rules });
    expect(await (await put(rules)).json()).toEqual({ settings: rules });
  });
  it('refuses bad rules with a plain message', async () => {
    h.role = 'admin';
    const res = await put({ ...rules, blocked_words: ['a'] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: 'invalid_settings', error: expect.stringContaining('100 blocked words') });
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('/api/inbox/whatsapp-block', () => {
  it('agents read, admins ask', async () => {
    expect(await (await blockState()).json()).toEqual({ state: 'none', error_code: null });
    expect((await ask({ conversation_id: CHAT, action: 'block' })).status).toBe(403);
    expect(h.request).not.toHaveBeenCalled();
    h.role = 'admin';
    const res = await ask({ conversation_id: CHAT, action: 'block' });
    expect([res.status, await res.json()]).toEqual([202, { state: 'blocking' }]);
  });
  it('gives the refusal as a code, and 404 and 400', async () => {
    h.role = 'admin';
    h.request.mockResolvedValueOnce({ refused: 'window_closed' });
    const res = await ask({ conversation_id: CHAT, action: 'block' });
    expect([res.status, (await res.json()).code]).toEqual([409, 'window_closed']);
    h.request.mockResolvedValueOnce(null);
    expect((await ask({ conversation_id: CHAT, action: 'unblock' })).status).toBe(404);
    h.status.mockResolvedValueOnce(null);
    expect((await blockState()).status).toBe(404);
    expect((await blockState('x')).status).toBe(400);
    expect((await ask({ conversation_id: CHAT, action: 'report' })).status).toBe(400);
  });
});

describe('every route', () => {
  const calls = () => [
    ['spam', () => post({ conversation_id: CHAT, action: 'mark' })], ['rules', () => settings.GET()], ['save rules', () => put(rules)],
    ['block state', () => blockState()], ['block', () => ask({ conversation_id: CHAT, action: 'block' })],
  ] as const;
  it('is 404 not_available while its own switch is off', async () => {
    h.role = 'owner';
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
    const statuses = async () => Promise.all(calls().map(async ([, call]) => (await call()).status));
    expect(await statuses()).toEqual([404, 404, 404, 200, 202]);
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_BLOCK_USERS_ENABLED', '');
    expect(await statuses()).toEqual([200, 200, 200, 404, 404]);
    expect(await (await blockState()).json()).toMatchObject({ code: 'not_available' });
  });
  it('limits how often a member writes', async () => {
    h.role = 'owner';
    h.limit.mockResolvedValue({ success: false, limit: 1, remaining: 0, reset: Date.now() + 1000 });
    const statuses = [await post({ conversation_id: CHAT, action: 'mark' }), await put(rules), await ask({ conversation_id: CHAT, action: 'block' })];
    expect(statuses.map((res) => res.status)).toEqual([429, 429, 429]);
    expect([h.mark, h.save, h.request].some((fn) => fn.mock.calls.length)).toBe(false);
  });
  it.each(['spam', 'spam/settings', 'whatsapp-block'])('sits behind the proxy’s CSRF check: %s', async (path) => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const res = await proxy(new NextRequest(`https://crm.test/api/inbox/${path}`, { method: path.endsWith('settings') ? 'PUT' : 'POST',
      headers: { cookie: 'bnx_access=jwt' }, body: '{}' }));
    expect(res.status).toBe(403);
  });
});
