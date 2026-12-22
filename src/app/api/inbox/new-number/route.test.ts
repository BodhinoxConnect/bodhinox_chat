import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const PHONE = '+919876543210';
const h = vi.hoisted(() => ({ role: 'agent', contact: vi.fn(), available: vi.fn(), limit: vi.fn(), db: {} }));

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async (minimum: AccountRole) => {
    if (!hasMinRole(h.role as AccountRole, minimum)) throw new ForbiddenError('Insufficient workspace role');
    return { db: h.db, accountId: ACCOUNT, userId: USER, role: h.role };
  },
}));
vi.mock('@/lib/inbox/open-by-phone', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/open-by-phone')>()), contactForNewNumber: h.contact, newNumberAvailable: h.available,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { PlanLimitError } from '@/lib/billing/entitlements';
import { NewNumberError } from '@/lib/inbox/open-by-phone';
import { GET, POST } from './route';

const post = (body: unknown = { phone: PHONE }) => POST(new Request('http://localhost/api/inbox/new-number', { method: 'POST', body: JSON.stringify(body) }));
const logs = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('INBOX_NEW_NUMBER_ENABLED', 'true');
  h.role = 'agent';
  h.available.mockResolvedValue(true);
  h.contact.mockResolvedValue({ contactId: 'c1', created: true, phone: '919876543210' });
  h.limit.mockResolvedValue({ success: true, limit: 20, remaining: 19, reset: Date.now() + 60_000 });
});
afterEach(() => {
  expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain('9876543210');
  vi.unstubAllEnvs();
});

describe('/api/inbox/new-number (ie-c)', () => {
  it('GET tells any member whether they may use it, never cached', async () => {
    h.role = 'viewer';
    h.available.mockResolvedValue(false);
    const res = await GET();
    expect(await res.json()).toEqual({ available: false });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(h.available).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'viewer' });
  });
  it('POST is 404 while the switch is off and looks nothing up', async () => {
    vi.stubEnv('INBOX_NEW_NUMBER_ENABLED', '');
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not_available' });
    expect(h.contact).not.toHaveBeenCalled();
  });
  it('refuses a viewer', async () => {
    h.role = 'viewer';
    expect((await post()).status).toBe(403);
    expect(h.contact).not.toHaveBeenCalled();
  });
  it('answers 429 past the per-member limit and looks nothing up', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 20, remaining: 0, reset: Date.now() + 60_000 });
    expect((await post()).status).toBe(429);
    expect(h.limit).toHaveBeenCalledWith(`inboxNewNumber:${USER}`, expect.objectContaining({ limit: 20 }));
    expect(h.contact).not.toHaveBeenCalled();
  });
  it.each([['phone_masked', 403], ['invalid_phone', 400], ['contact_blocked', 409]] as const)('maps %s to %i', async (code, status) => {
    h.contact.mockRejectedValue(new NewNumberError(code));
    const res = await post();
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(body.error).not.toContain('newNumber');
  });
  it('maps the plan limit to 402 and an unknown error to 500', async () => {
    h.contact.mockRejectedValueOnce(Object.assign(Object.create(PlanLimitError.prototype), { message: 'Upgrade for more.' }));
    const res = await post();
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'Upgrade for more.', code: 'plan_limit' });
    h.contact.mockRejectedValueOnce(new Error(`db failed for ${PHONE}`));
    expect((await post()).status).toBe(500);
  });
  it('answers the contact id, never cached, and passes an odd body on as no number', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ contact_id: 'c1', created: true, phone: '919876543210' });
    expect(h.contact).toHaveBeenCalledWith(h.db, { accountId: ACCOUNT, userId: USER, role: 'agent' }, PHONE);
    await POST(new Request('http://localhost/api/inbox/new-number', { method: 'POST', body: 'not json' }));
    expect(h.contact).toHaveBeenLastCalledWith(h.db, expect.anything(), undefined);
  });
});
