// The Customer tickets console routes behave like every other /api/platform route: 404 to non-admins,
// 401 signed out, MFA first, the 'support' permission (super admin and support, not billing), and the
// CSRF / origin check on Retry. A malformed outbox id never reaches the database, and neither answer
// carries a link secret.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';

const ADMIN = 'ops@bodhinox.test';
const OUTBOX = '55555555-5555-4555-8555-555555555555';
const SECRET_IN = 'in-secret-'.padEnd(40, 'x');
const SECRET_OUT = 'out-secret-'.padEnd(40, 'y');

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  staffRole: null as string | null,
  badOrigin: false,
  tickets: { load: vi.fn(), retry: vi.fn<(email: string, id: string) => Promise<void>>(async () => undefined) },
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: async () => {
    if (h.badOrigin) throw new ForbiddenError('Invalid origin');
  },
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => true,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
}));
vi.mock('@/lib/platform/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/db')>();
  return { ...actual, platformStaffRole: async () => h.staffRole };
});
vi.mock('@/lib/platform/audit', () => ({ recordPlatformAudit: vi.fn(async () => 'audit-id'), hashRequestIp: () => 'ip-hash' }));
vi.mock('@/lib/platform/support-tickets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/support-tickets')>();
  return { ...actual, loadPlatformSupportTickets: h.tickets.load, retrySupportLinkEvent: async (email: string, id: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return actual.retrySupportLinkEvent(email, id);
    return h.tickets.retry(email, id);
  } };
});

import { GET } from './route';
import { POST } from './outbox/[id]/retry/route';

const req = (path: string, body?: unknown) => new Request(`https://crm.test${path}`,
  body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

type Call = [name: string, run: () => Promise<Response>, write: boolean];
const calls: Call[] = [
  ['tickets', () => GET(req('/api/platform/tickets')), false],
  ['retry', () => POST(req(`/api/platform/tickets/outbox/${OUTBOX}/retry`, {}), params(OUTBOX)), true],
];
const reached = () => h.tickets.load.mock.calls.length + h.tickets.retry.mock.calls.length > 0;

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  vi.stubEnv('SUPPORT_LINK_SECRET_IN', SECRET_IN);
  vi.stubEnv('SUPPORT_LINK_SECRET_OUT', SECRET_OUT);
  h.session = { userId: 'u1', sessionId: 's1', user: { email: ADMIN } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = null;
  h.badOrigin = false;
  h.tickets.load.mockResolvedValue({ source: 'projection', counts: {}, workspaces: [], ticketsSource: 'projection', tickets: [], team: null,
    supportTicketUrl: null,
    link: { inbound: true, outbound: true, pending: 0, failed: 0, failedEvents: [] } });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('platform customer tickets routes', () => {
  it.each(calls)('%s: 404 for a non-admin, 401 signed out, MFA first', async (_name, call) => {
    h.session = { userId: 'u2', sessionId: 's2', user: { email: 'owner@customer.example' } };
    expect((await call()).status).toBe(404);
    h.session = null;
    expect((await call()).status).toBe(401);
    h.session = { userId: 'u1', sessionId: 's1', user: { email: ADMIN } };
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    expect((await (await call()).json()).code).toBe('mfa_step_up_required');
    expect(reached()).toBe(false);
  });

  it.each(calls)('%s: support and super admin only, origin checked on a write, no secret in the answer', async (_name, call, write) => {
    const ok = await call();
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(text).not.toContain(SECRET_IN);
    expect(text).not.toContain(SECRET_OUT);
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'someone-else@bodhinox.test');
    h.staffRole = 'billing';
    const billing = await call();
    expect([billing.status, (await billing.json()).code]).toEqual([403, 'platform_forbidden']);
    h.staffRole = 'support';
    expect((await call()).status).toBe(200);
    if (!write) return;
    vi.clearAllMocks();
    h.badOrigin = true;
    expect((await call()).status).toBe(403);
    expect(reached()).toBe(false);
  });

  it('asks for staff emails only for roles with the support permission', async () => {
    expect((await GET(req('/api/platform/tickets'))).status).toBe(200);
    expect(h.tickets.load).toHaveBeenLastCalledWith(expect.anything(), { includeEmails: true });
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'someone-else@bodhinox.test');
    h.staffRole = 'support';
    expect((await GET(req('/api/platform/tickets'))).status).toBe(200);
    expect(h.tickets.load).toHaveBeenLastCalledWith(expect.anything(), { includeEmails: true });
    h.tickets.load.mockClear();
    h.staffRole = 'billing';
    expect((await GET(req('/api/platform/tickets'))).status).toBe(403);
    expect(h.tickets.load).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed outbox id before the database', async () => {
    const res = await POST(req('/api/platform/tickets/outbox/x/retry', {}), params('x'));
    expect(res.status).toBe(404);
    expect(h.tickets.retry).not.toHaveBeenCalled();
  });
});
