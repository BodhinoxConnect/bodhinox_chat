// The settings routes of connected booking apps: the switch, role, permission, CSRF, error codes and the one-time
// Zoho address. Tenancy and real rows: external-bookings.integration.test.ts and cross-tenant.routes.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({
  session: vi.fn(), mutation: vi.fn(), permission: vi.fn(), limit: vi.fn(), list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.permission }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/integrations/external-bookings/store', async (original) => ({
  ...(await original<typeof import('@/lib/integrations/external-bookings/store')>()),
  listConnections: h.list, createConnection: h.create, updateConnection: h.update, deleteConnection: h.remove,
}));

import { CalendlyConnectError } from '@/lib/integrations/external-bookings/calendly-api';
import { BookingConnectionInputError } from '@/lib/integrations/external-bookings/store';
import { GET, POST } from './route';
import { DELETE, PATCH } from './[id]/route';

const ID = '33333333-3333-4333-8333-333333333333';
const req = (method: string, body?: unknown) =>
  new Request('https://crm.test/api/appointments/external-connections', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const writes = () => [POST(req('POST', {})), PATCH(req('PATCH', { enabled: false }), params()), DELETE(req('DELETE'), params())];
const all = async () => (await Promise.all([GET(req('GET')), ...writes()])).map((r) => r.status);
const stores = [h.list, h.create, h.update, h.remove];

beforeEach(() => {
  vi.stubEnv('EXTERNAL_BOOKINGS_ENABLED', 'true');
  h.session.mockResolvedValue({ accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' });
  h.limit.mockResolvedValue({ success: true, limit: 1, remaining: 1, reset: 0 });
  h.list.mockResolvedValue([{ id: ID }]);
  h.create.mockResolvedValue({ connection: { id: ID }, url: null });
  h.update.mockResolvedValue({ id: ID });
  h.remove.mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('/api/appointments/external-connections', () => {
  it('answers 404 before looking at the caller while the switch is off', async () => {
    vi.stubEnv('EXTERNAL_BOOKINGS_ENABLED', '');
    expect(await all()).toEqual([404, 404, 404, 404]);
    expect(h.session).not.toHaveBeenCalled();
  });

  it('refuses an agent and a member without the permission', async () => {
    h.session.mockResolvedValue({ accountId: 'a', userId: 'u', role: 'agent' });
    expect(await all()).toEqual([403, 403, 403, 403]);
    h.session.mockResolvedValue({ accountId: 'a', userId: 'u', role: 'admin' });
    h.permission.mockRejectedValue(new ForbiddenError('no'));
    expect(await all()).toEqual([403, 403, 403, 403]);
    expect(h.permission.mock.calls.every((c) => c[1] === 'appointments.settings')).toBe(true);
    for (const mock of stores) expect(mock).not.toHaveBeenCalled();
  });

  it('refuses a change without the CSRF proof', async () => {
    h.mutation.mockRejectedValue(new ForbiddenError('csrf'));
    expect((await Promise.all(writes())).map((r) => r.status)).toEqual([403, 403, 403]);
    for (const mock of stores) expect(mock).not.toHaveBeenCalled();
  });

  it('shows the Zoho address once, and none for Calendly', async () => {
    h.create.mockResolvedValueOnce({ connection: { id: ID }, url: 'https://crm.test/x' });
    const zoho = await POST(req('POST', { provider: 'zoho_bookings' }));
    expect([zoho.status, await zoho.json()]).toEqual([201, { connection: { id: ID }, url: 'https://crm.test/x' }]);
    expect(zoho.headers.get('cache-control')).toContain('no-store');
    expect(await (await POST(req('POST', { provider: 'calendly' }))).json()).toEqual({ connection: { id: ID } });
    expect(await (await GET(req('GET'))).json()).toEqual({ connections: [{ id: ID }] });
  });

  it.each([
    ['invalid_name', 400], ['service_not_found', 422], ['connection_limit', 409],
    ['calendly_token_invalid', 422], ['calendly_exists', 409], ['calendly_connected', 409], ['calendly_unavailable', 502],
  ])('answers %s with %i', async (code, status) => {
    h.create.mockRejectedValueOnce(code.startsWith('calendly_') ? new CalendlyConnectError(code as never) : new BookingConnectionInputError(code as never));
    const res = await POST(req('POST', {}));
    expect([res.status, (await res.json()).code]).toEqual([status, code]);
  });

  it('answers 404 for an unknown or malformed id', async () => {
    h.update.mockResolvedValue(null);
    h.remove.mockResolvedValue(false);
    expect((await PATCH(req('PATCH', {}), params())).status).toBe(404);
    expect((await DELETE(req('DELETE'), params())).status).toBe(404);
    h.update.mockClear();
    expect((await PATCH(req('PATCH', {}), params('x'))).status).toBe(404);
    expect(h.update).not.toHaveBeenCalled();
  });
});
