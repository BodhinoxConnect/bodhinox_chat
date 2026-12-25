// v2.0-d call history routes with the library mocked: the switch gate, roles, the export checks in order, limits,
// error codes and headers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({
  role: 'agent', restricted: false, masked: false, rateOk: true,
  getCurrentAccount: vi.fn(), requireRole: vi.fn(), requirePermission: vi.fn(), checkRateLimit: vi.fn(),
  listCalls: vi.fn(), missedConversationIds: vi.fn(), exportCallsCsv: vi.fn(), listAllCalls: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  const { NextResponse } = await import('next/server');
  const ctx = () => ({ db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } });
  h.getCurrentAccount.mockImplementation(async () => ctx());
  h.requireRole.mockImplementation(async (min: 'agent') => {
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return ctx();
  });
  return {
    getCurrentAccount: h.getCurrentAccount, requireRole: h.requireRole,
    toErrorResponse: (error: { status?: number; message?: string }) =>
      NextResponse.json({ error: error.status ? error.message : 'Internal server error' }, { status: error.status ?? 500 }),
  };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.requirePermission.mockImplementation(async () => { if (h.restricted) throw new ForbiddenError('This feature is turned off for your role'); });
  return { requirePermission: h.requirePermission };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 1, windowMs: 1 } },
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/inbox/masking-apply', async (original) => ({ ...(await original<object>()), resolvePhoneMask: async () => h.masked }));
vi.mock('@/lib/calls/call-list', async (original) => ({
  ...(await original<object>()), listCalls: h.listCalls, missedConversationIds: h.missedConversationIds, exportCallsCsv: h.exportCallsCsv,
}));

vi.mock('@/lib/voice/call-list', () => ({ listAllCalls: h.listAllCalls }));

import { CallError } from '@/lib/calls/errors';
import { GET as exportGET } from './export/route';
import { GET as missedGET } from './missed/route';
import { GET as listGET } from './route';

const get = (handler: (request: Request) => Promise<Response>, query = '') => handler(new Request(`http://localhost/api/calls${query}`));
const tenant = (role: string) => ({ accountId: ACCOUNT, userId: USER, role });

beforeEach(() => {
  process.env.WHATSAPP_CALLING_ENABLED = 'true';
  Object.assign(h, { role: 'agent', restricted: false, masked: false, rateOk: true });
  for (const fn of [h.listCalls, h.missedConversationIds, h.exportCallsCsv, h.checkRateLimit]) fn.mockReset();
  h.checkRateLimit.mockImplementation(async () => ({ success: h.rateOk }));
  h.getCurrentAccount.mockClear(); h.requireRole.mockClear(); h.requirePermission.mockClear();
  h.listCalls.mockResolvedValue({ calls: [], next_cursor: null });
  h.missedConversationIds.mockResolvedValue(['c1']);
  h.exportCallsCsv.mockResolvedValue({ csv: '\uFEFF"x"\r\n', rows: 1 });
});
afterEach(() => { delete process.env.WHATSAPP_CALLING_ENABLED; delete process.env.VOICE_AGENT_ENABLED; });

describe('call history routes', () => {
  it('answer 404 while the switch is off, before any session read', async () => {
    delete process.env.WHATSAPP_CALLING_ENABLED;
    for (const handler of [listGET, missedGET, exportGET]) expect((await get(handler)).status).toBe(404);
    for (const fn of [h.getCurrentAccount, h.requireRole, h.checkRateLimit, h.listCalls, h.missedConversationIds, h.exportCallsCsv])
      expect(fn).not.toHaveBeenCalled();
  });

  it('list and missed marks serve any member, privately', async () => {
    h.role = 'viewer';
    const list = await get(listGET, '?tab=missed&limit=5');
    expect([list.status, list.headers.get('cache-control'), await list.json()]).toEqual([200, 'private, no-store', { calls: [], next_cursor: null }]);
    expect(h.listCalls).toHaveBeenCalledWith(tenant('viewer'), expect.objectContaining({ tab: 'missed', limit: 5 }));
    const missed = await get(missedGET);
    expect([missed.status, await missed.json()]).toEqual([200, { conversation_ids: ['c1'] }]);
  });

  it('refuse a bad filter or cursor and a spent limit', async () => {
    for (const [query, code] of [['?tab=x', 'invalid_filter'], ['?cursor=x', 'invalid_cursor']]) {
      const res = await get(listGET, query);
      expect([res.status, await res.json()]).toEqual([400, { error: code, code }]);
    }
    h.rateOk = false;
    expect((await get(listGET)).status).toBe(429);
    expect((await get(missedGET)).status).toBe(429);
    expect(h.listCalls).not.toHaveBeenCalled();
  });

  it('export needs an admin with contacts.export who sees numbers', async () => {
    expect((await get(exportGET)).status).toBe(403);
    Object.assign(h, { role: 'admin', restricted: true });
    expect((await get(exportGET)).status).toBe(403);
    expect(h.requirePermission).toHaveBeenLastCalledWith(tenant('admin'), 'contacts.export');
    Object.assign(h, { restricted: false, masked: true });
    expect((await get(exportGET)).status).toBe(403);
    Object.assign(h, { masked: false, rateOk: false });
    expect((await get(exportGET)).status).toBe(429);
    expect(h.exportCallsCsv).not.toHaveBeenCalled();
  });

  it('export sends a private CSV attachment, or too_many', async () => {
    h.role = 'admin';
    const ok = await get(exportGET, '?tab=outgoing');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(ok.headers.get('content-disposition')).toMatch(/^attachment; filename="calls-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(h.exportCallsCsv).toHaveBeenCalledWith(tenant('admin'), expect.objectContaining({ tab: 'outgoing' }));
    h.exportCallsCsv.mockRejectedValueOnce(new CallError('too_many', 400));
    const many = await get(exportGET);
    expect([many.status, await many.json()]).toEqual([400, { error: 'too_many', code: 'too_many' }]);
  });
});

describe('the combined list (ca1-e)', () => {
  beforeEach(() => {
    h.listAllCalls.mockReset().mockResolvedValue({ calls: [{ kind: 'voice' }], next_cursor: null });
    process.env.VOICE_AGENT_ENABLED = 'true';
  });

  it('stays WhatsApp only unless the request asks for voice and voice is on', async () => {
    expect((await get(listGET, '?source=voice')).status).toBe(200);
    delete process.env.VOICE_AGENT_ENABLED;
    expect((await get(listGET, '?include=voice')).status).toBe(200);
    expect(h.listCalls).toHaveBeenCalledTimes(2);
    expect(h.listAllCalls).not.toHaveBeenCalled();
  });

  it('serves both, or AI calls alone while WhatsApp calling is off', async () => {
    const both = await get(listGET, '?include=voice&tab=missed');
    expect([both.status, both.headers.get('cache-control'), await both.json()]).toEqual([200, 'private, no-store', { calls: [{ kind: 'voice' }], next_cursor: null }]);
    expect(h.listAllCalls).toHaveBeenLastCalledWith(tenant('agent'), expect.objectContaining({ tab: 'missed' }), { whatsapp: true });
    delete process.env.WHATSAPP_CALLING_ENABLED;
    expect((await get(listGET, '?include=voice')).status).toBe(200);
    expect(h.listAllCalls).toHaveBeenLastCalledWith(tenant('agent'), expect.anything(), { whatsapp: false });
    expect(h.listCalls).not.toHaveBeenCalled();
  });

  it('is 404 before the session is read with both off, and for WhatsApp calls alone while WhatsApp calling is off', async () => {
    delete process.env.WHATSAPP_CALLING_ENABLED;
    expect((await get(listGET)).status).toBe(404);
    delete process.env.VOICE_AGENT_ENABLED;
    expect((await get(listGET, '?include=voice')).status).toBe(404);
    expect(h.getCurrentAccount).not.toHaveBeenCalled();
  });

  it('refuses a bad filter, a spent limit and a failed voice read as a whole', async () => {
    for (const query of ['?include=voice&source=ai', '?include=voice&line_id=1'])
      expect((await get(listGET, query)).status, query).toBe(400);
    h.listAllCalls.mockRejectedValueOnce(new Error('voice read failed'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await get(listGET, '?include=voice')).status).toBe(500);
    h.rateOk = false;
    expect((await get(listGET, '?include=voice')).status).toBe(429);
  });
});
