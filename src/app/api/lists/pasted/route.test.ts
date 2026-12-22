import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudienceFilterError } from '@/lib/audience/filter';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ session: vi.fn(), mutation: vi.fn(), permission: vi.fn(), create: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.permission }));
vi.mock('@/lib/audience/lists', () => ({ createPastedList: h.create }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
import { POST } from './route';

const scope = { accountId: randomUUID(), userId: randomUUID(), role: 'agent' as const };
const body = { text: '+919876543210', consentConfirmed: true };
const created = { list: { id: randomUUID(), name: 'Pasted', member_count: 1, created_at: 'now' }, counts: { pasted: 1, completed: 0, duplicates: 0, invalid: 0, new_contacts: 1, opted_out: 0 } };
const request = (text = JSON.stringify(body), headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/lists/pasted', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: text });

describe('POST /api/lists/pasted', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', 'true');
    h.session.mockResolvedValue(scope);
    h.limit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: Date.now() + 60_000 });
    h.create.mockResolvedValue(created);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is a plain 404 before the session while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', '');
    expect((await POST(request())).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });

  it('creates the list in the session\'s workspace and answers counts only', async () => {
    const response = await POST(request());
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual(created);
    expect(h.create).toHaveBeenCalledWith(scope, body);
    expect(h.permission).toHaveBeenCalledWith(scope, 'campaigns.send');
    expect(h.limit).toHaveBeenCalledWith(`pastedList:${scope.userId}`, { limit: 10, windowMs: 60_000 });
  });

  it('refuses signed-out callers, viewers, a missing CSRF proof and a member without the permission', async () => {
    h.session.mockRejectedValueOnce(new AuthError('Sign in', 401));
    expect((await POST(request())).status).toBe(401);
    h.session.mockResolvedValueOnce({ ...scope, role: 'viewer' });
    expect((await POST(request())).status).toBe(403);
    h.mutation.mockRejectedValueOnce(new AuthError('Invalid CSRF proof', 403));
    expect((await POST(request())).status).toBe(403);
    h.permission.mockRejectedValueOnce(new ForbiddenError('No'));
    expect((await POST(request())).status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('refuses over the rate limit, over 64 KiB and malformed JSON', async () => {
    h.limit.mockResolvedValueOnce({ success: false, limit: 10, remaining: 0, reset: Date.now() + 60_000 });
    expect((await POST(request())).status).toBe(429);
    expect((await POST(request('{}', { 'content-length': '70000' }))).status).toBe(413);
    expect((await POST(request(JSON.stringify({ text: 'x'.repeat(65 * 1024) })))).status).toBe(413);
    expect((await POST(request('{'))).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('answers an input error with its message', async () => {
    h.create.mockRejectedValueOnce(new AudienceFilterError('No valid numbers found'));
    const response = await POST(request());
    expect([response.status, await response.json()]).toEqual([400, { error: 'No valid numbers found' }]);
  });
});
