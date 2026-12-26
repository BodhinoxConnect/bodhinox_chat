// v2.2-e: saved views, ticket fields and ticket settings: off is a 404 before the session is read, who may change what, the
// CSRF proof and rate limit on every write, and the session's workspace and member whatever the body says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  role: 'viewer', csrf: true, allowed: true, sessions: 0,
  lib: Object.fromEntries(['listTicketViews', 'createTicketView', 'updateTicketView', 'deleteTicketView', 'listTicketFields', 'createTicketField', 'updateTicketField',
    'deleteTicketField', 'getTicketSettings', 'saveTicketSettings'].map((name) => [name, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => { h.sessions++; return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }; },
    assertMutation: async () => { if (!h.csrf) throw new ForbiddenError('CSRF'); },
  };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: h.allowed }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/customer-tickets/views', () => h.lib);
vi.mock('@/lib/customer-tickets/fields', () => h.lib);
vi.mock('@/lib/customer-tickets/settings', () => h.lib);

import { TicketConfigError } from '@/lib/customer-tickets/errors';
import * as views from './views/route';
import * as view from './views/[id]/route';
import * as fields from './fields/route';
import * as field from './fields/[id]/route';
import * as settings from './settings/route';

const BODY = { name: 'x', account_id: 'other', user_id: 'other' };
const request = (method: string) => new Request('http://localhost/api/tickets/x', { method, ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(BODY) }) });
const context = (id: string) => ({ params: Promise.resolve({ id }) });
type Call = [name: string, run: (id?: string) => Promise<Response>, lib: string];
const reads: Call[] = [
  ['GET views', () => views.GET(request('GET')), 'listTicketViews'],
  ['GET fields', () => fields.GET(request('GET')), 'listTicketFields'],
  ['GET settings', () => settings.GET(request('GET')), 'getTicketSettings'],
];
const ownWrites: Call[] = [
  ['POST views', () => views.POST(request('POST')), 'createTicketView'],
  ['PATCH view', (id = ID) => view.PATCH(request('PATCH'), context(id)), 'updateTicketView'],
  ['DELETE view', (id = ID) => view.DELETE(request('DELETE'), context(id)), 'deleteTicketView'],
];
const adminWrites: Call[] = [
  ['POST fields', () => fields.POST(request('POST')), 'createTicketField'],
  ['PATCH field', (id = ID) => field.PATCH(request('PATCH'), context(id)), 'updateTicketField'],
  ['DELETE field', (id = ID) => field.DELETE(request('DELETE'), context(id)), 'deleteTicketField'],
  ['PUT settings', () => settings.PUT(request('PUT')), 'saveTicketSettings'],
];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { role: 'viewer', csrf: true, allowed: true, sessions: 0 });
  for (const fn of Object.values(h.lib)) fn.mockResolvedValue({ id: ID });
  vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('ticket configuration routes (v2.2-e)', () => {
  it.each([...reads, ...ownWrites, ...adminWrites])('%s is 404 without reading the session while the switch is off', async (_name, run, lib) => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '1');
    const res = await run();
    expect([res.status, await res.json()]).toEqual([404, { error: 'Not found', code: 'not_found' }]);
    expect(h.sessions).toBe(0);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it.each([...reads, ...ownWrites])('%s is open to a viewer', async (_name, run, lib) => {
    expect((await run()).status).toBeLessThan(300);
    expect(h.lib[lib]).toHaveBeenCalledOnce();
  });

  it.each(adminWrites)('%s needs an admin', async (_name, run, lib) => {
    for (const role of ['viewer', 'agent']) {
      h.role = role;
      expect((await run()).status, role).toBe(403);
    }
    expect(h.lib[lib]).not.toHaveBeenCalled();
    h.role = 'admin';
    expect((await run()).status).toBeLessThan(300);
  });

  it.each([...ownWrites, ...adminWrites])('%s needs the CSRF proof and passes the rate limit', async (_name, run, lib) => {
    h.role = 'admin';
    h.csrf = false;
    expect((await run()).status).toBe(403);
    Object.assign(h, { csrf: true, allowed: false });
    expect((await run()).status).toBe(429);
    expect(h.lib[lib]).not.toHaveBeenCalled();
  });

  it('writes use the session\'s workspace and member, never the body\'s', async () => {
    h.role = 'admin';
    for (const [, run] of [...ownWrites, ...adminWrites]) await run();
    expect(h.lib.createTicketView.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, BODY]);
    expect(h.lib.updateTicketView.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, ID, BODY]);
    expect(h.lib.deleteTicketView.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, ID]);
    expect(h.lib.createTicketField.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, BODY]);
    expect(h.lib.updateTicketField.mock.calls[0].slice(1)).toEqual([ACCOUNT, ID, BODY]);
    expect(h.lib.deleteTicketField.mock.calls[0].slice(1)).toEqual([ACCOUNT, ID]);
    expect(h.lib.saveTicketSettings.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, BODY]);
  });

  it('an id that is no uuid is 404 and a refusal keeps its code', async () => {
    h.role = 'admin';
    for (const [name, run, lib] of [ownWrites[1], ownWrites[2], adminWrites[1], adminWrites[2]]) {
      expect((await run('nope')).status, name).toBe(404);
      expect(h.lib[lib], name).not.toHaveBeenCalled();
    }
    h.lib.createTicketField.mockRejectedValue(new TicketConfigError('limit'));
    const res = await adminWrites[0][1]();
    expect([res.status, (await res.json()).code]).toEqual([409, 'limit']);
  });
});
