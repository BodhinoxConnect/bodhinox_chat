import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const TICKET = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'agent', csrf: true, allowed: true, sessions: 0, list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => { h.sessions++; return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }; },
    assertMutation: async () => { if (!h.csrf) throw new ForbiddenError('CSRF'); },
  };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: h.allowed }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/customer-tickets/core', () => ({ listTicketPage: h.list, getTicket: h.get, createTicket: h.create, updateTicket: h.update }));

import { AppointmentError } from '@/lib/appointments/types';
import { GET, POST } from './route';
import { GET as GET_ONE, PATCH } from './[id]/route';

const get = (query = '') => GET(new Request(`http://localhost/api/tickets${query}`));
const post = (body: unknown) => POST(new Request('http://localhost/api/tickets', { method: 'POST', body: JSON.stringify(body) }));
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const getOne = (id = TICKET) => GET_ONE(new Request('http://localhost/api/tickets/x'), context(id));
const patch = (body: unknown, id = TICKET) => PATCH(new Request('http://localhost/api/tickets/x', { method: 'PATCH', body: JSON.stringify(body) }), context(id));

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { role: 'agent', csrf: true, allowed: true, sessions: 0 });
  vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
  h.list.mockResolvedValue({ tickets: [], nextCursor: 'more' });
  h.get.mockResolvedValue({ ticket: { id: TICKET }, events: [{ id: 'e' }], fields: [{ id: 'f' }], notice: null });
  h.create.mockResolvedValue({ id: TICKET });
  h.update.mockResolvedValue({ id: TICKET });
});

describe('/api/tickets (v2.2-d)', () => {
  it.each(['1', ''])('is 404 without reading the session while the switch is %j', async (value) => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', value);
    for (const res of [await get(), await post({ subject: 'x' }), await getOne(), await patch({ status: 'solved' })]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not found', code: 'not_found' });
    }
    expect(h.sessions).toBe(0);
  });

  it('a viewer reads and cannot write', async () => {
    h.role = 'viewer';
    const res = await get(`?contact_id=${TICKET}&status=open&limit=50`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(h.list.mock.calls[0].slice(1)).toEqual([ACCOUNT, { id: undefined, conversationId: undefined, contactId: TICKET, status: 'open', limit: 50, filters: {}, cursor: undefined }]);
    expect(await res.json()).toEqual({ tickets: [], next_cursor: 'more' });
    expect(await (await getOne()).json()).toEqual({ item: { id: TICKET }, events: [{ id: 'e' }], fields: [{ id: 'f' }], customer_notice: null });
    expect((await post({ subject: 'x' })).status).toBe(403);
    expect((await patch({ status: 'solved' })).status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('writes need the CSRF proof and pass the rate limit', async () => {
    h.csrf = false;
    expect((await post({ subject: 'x' })).status).toBe(403);
    expect((await patch({ status: 'solved' })).status).toBe(403);
    Object.assign(h, { csrf: true, allowed: false });
    expect((await post({ subject: 'x' })).status).toBe(429);
    expect((await patch({ status: 'solved' })).status).toBe(429);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('writes use the session\'s workspace and member, never the body\'s', async () => {
    const body = { subject: 'x', account_id: 'other', created_by: 'other' };
    expect((await post(body)).status).toBe(201);
    expect(h.create.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, body]);
    expect((await patch({ status: 'solved' })).status).toBe(200);
    expect(h.update.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, TICKET, { status: 'solved' }]);
  });

  it('an id that is no uuid is 404, a closed ticket 409', async () => {
    expect((await getOne('nope')).status).toBe(404);
    expect((await patch({ status: 'solved' }, 'nope')).status).toBe(404);
    expect(h.get).not.toHaveBeenCalled();
    h.update.mockRejectedValue(new AppointmentError('conflict'));
    const res = await patch({ status: 'open' });
    expect([res.status, (await res.json()).code]).toEqual([409, 'conflict']);
  });

  it('reads the page\'s filters and cursor, 50 at a time (v2.2-e)', async () => {
    await get(`?statuses=open,nope&priority=high&assigned_to=me&team_id=${TICKET}&overdue=1&q=%2312&cursor=abc`);
    expect(h.list.mock.calls[0][2]).toMatchObject({
      limit: 50, cursor: 'abc', filters: { statuses: ['open'], priority: 'high', assignedTo: 'me', teamId: TICKET, overdue: true, q: '#12' },
    });
  });
});
