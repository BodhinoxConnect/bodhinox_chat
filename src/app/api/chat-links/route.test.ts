// The tracked link routes: the switch, the role, error codes, the public address and the CSV. Tenancy and the checks
// against real rows: src/lib/chat-links/chat-links.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), limit: vi.fn(), list: vi.fn(), names: vi.fn(), create: vi.fn(), update: vi.fn(), details: vi.fn(), source: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<typeof import('@/lib/auth/account')>()), requireRole: h.requireRole }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/chat-links/store', async (original) => ({
  ...(await original<typeof import('@/lib/chat-links/store')>()), listLinks: h.list, listLinkNames: h.names, createLink: h.create, updateLink: h.update, linkDetails: h.details,
}));
vi.mock('@/lib/chat-links/attribute', () => ({ conversationChatSource: h.source }));

import { ChatLinkInputError } from '@/lib/chat-links/store';
import { ConversationNotFoundError } from '@/lib/meta-ads/conversation-referral';
import { GET as SOURCE } from '@/app/api/conversations/[id]/chat-link/route';
import { GET, POST } from './route';
import { GET as DETAILS, PATCH } from './[id]/route';
import { GET as EXPORT } from './export/route';

const ID = '33333333-3333-4333-8333-333333333333';
const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' };
const link = { id: ID, code: 'ABC2345', name: '=SUM(A1)', number: '919876543210', created_at: '2026-12-17T00:00:00.000Z', clicks_90d: 3, chats: 2, contacts: 1, archived_at: null };
const req = (method: string, body?: unknown) => new Request('https://crm.test/api/chat-links', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const names = () => GET(new Request('https://crm.test/api/chat-links?names=1'));
const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const adminRoutes = () => Promise.all([GET(req('GET')), POST(req('POST', {})), DETAILS(req('GET'), params()), PATCH(req('PATCH', {}), params()), EXPORT()]);

beforeEach(() => {
  vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://crm.test');
  h.requireRole.mockResolvedValue(ctx);
  h.limit.mockResolvedValue({ success: true, limit: 1, remaining: 1, reset: 0 });
  h.list.mockResolvedValue([link]);
  h.create.mockResolvedValue(link);
  h.update.mockResolvedValue(link);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('/api/chat-links', () => {
  it('answers 404 before looking at the caller while the switch is off', async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    expect([...(await adminRoutes()), await names(), await SOURCE(req('GET'), params())].map((r) => r.status)).toEqual(Array(7).fill(404));
    expect(h.requireRole).not.toHaveBeenCalled();
  });

  it('needs an admin everywhere but the inbox badge and the names', async () => {
    h.requireRole.mockImplementation(async (role: string) => { if (role === 'admin') throw new ForbiddenError('Insufficient workspace role'); return ctx; });
    expect((await adminRoutes()).map((r) => r.status)).toEqual(Array(5).fill(403));
    h.names.mockResolvedValue([{ id: ID, name: 'Poster', archived: false }]);
    expect(await (await names()).json()).toEqual({ links: [{ id: ID, name: 'Poster', archived: false }] });
    expect(h.list).not.toHaveBeenCalled();
    h.source.mockResolvedValue({ name: 'Poster', createdAt: '2026-12-17T00:00:00.000Z' });
    expect(await (await SOURCE(req('GET'), params())).json()).toEqual({ source: { name: 'Poster', created_at: '2026-12-17T00:00:00.000Z' } });
    h.source.mockRejectedValue(new ConversationNotFoundError());
    expect((await SOURCE(req('GET'), params())).status).toBe(404);
  });

  it('returns the public address with a new, changed and listed link', async () => {
    const created = await POST(req('POST', { name: 'x' }));
    expect(created.status).toBe(201);
    expect((await created.json()).link.url).toBe('https://crm.test/c/ABC2345');
    expect((await (await PATCH(req('PATCH', { name: 'y' }), params())).json()).link.url).toBe('https://crm.test/c/ABC2345');
    expect((await (await GET(req('GET'))).json()).links[0].url).toBe('https://crm.test/c/ABC2345');
  });

  it.each([['link_limit', 409], ['total_limit', 409], ['number_not_found', 422], ['tag_not_found', 422], ['invalid', 400]] as const)('maps %s to %i', async (code, status) => {
    h.create.mockRejectedValue(new ChatLinkInputError(code));
    const res = await POST(req('POST', {}));
    expect([res.status, (await res.json()).code]).toEqual([status, code]);
  });

  it('is 404 for a link that is not this workspace\'s or an id that is not one', async () => {
    h.update.mockResolvedValue(null);
    h.details.mockResolvedValue(null);
    for (const id of [ID, "x' OR 1=1"]) {
      expect((await PATCH(req('PATCH', {}), params(id))).status).toBe(404);
      expect((await DETAILS(req('GET'), params(id))).status).toBe(404);
    }
  });

  it('stops a flood of changes', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 1, remaining: 0, reset: Date.now() + 1000 });
    expect((await POST(req('POST', {}))).status).toBe(429);
    expect((await PATCH(req('PATCH', {}), params())).status).toBe(429);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('exports CSV with formulas neutralised', async () => {
    const res = await EXPORT();
    expect(res.headers.get('content-disposition')).toContain('attachment');
    const [head, row] = (await res.text()).split('\r\n');
    expect(head).toContain('"Clicks (90 days)"');
    expect(row).toBe(`"'=SUM(A1)","ABC2345","https://crm.test/c/ABC2345","+919876543210","2026-12-17T00:00:00.000Z","3","2","1",""`);
    h.list.mockResolvedValue([{ ...link, clicks_90d: 10_001 }]);
    expect((await (await EXPORT()).text()).split('\r\n')[1]).toContain(',"10000+","2","1",');
  });
});
