import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudienceFilterError, AudienceNotFoundError } from '@/lib/audience/filter';

const h = vi.hoisted(() => ({ account: vi.fn(), freeze: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<object>()), requireRole: h.account }));
vi.mock('@/lib/audience/freeze', () => ({ freezeSegment: h.freeze }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: h.limit }));
import { ForbiddenError } from '@/lib/auth/errors';
import { POST } from './route';

const segment = '00000000-0000-4000-8000-000000000001';
const scope = { accountId: '00000000-0000-4000-8000-0000000000aa', userId: '00000000-0000-4000-8000-0000000000bb', role: 'agent' };
const post = (id = segment) => POST(new Request(`http://localhost/api/segments/${id}/freeze`, { method: 'POST' }), { params: Promise.resolve({ id }) });

describe('POST /api/segments/[id]/freeze', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true');
    h.account.mockResolvedValue(scope);
    h.limit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: Date.now() + 60_000 });
    h.freeze.mockResolvedValue({ list: { id: 'l1' }, queued: false });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is a plain 404 before the session while the switch is off', async () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    expect((await post()).status).toBe(404);
    expect(h.account).not.toHaveBeenCalled();
  });
  it('freezes in the session\'s workspace', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ list: { id: 'l1' }, queued: false });
    expect(h.account).toHaveBeenCalledWith('agent');
    expect(h.freeze).toHaveBeenCalledWith(scope, segment);
    expect(h.limit).toHaveBeenCalledWith(`segmentFreeze:${scope.userId}`, { limit: 10, windowMs: 60_000 });
  });
  it('refuses a viewer, a bad id and too many tries', async () => {
    h.account.mockRejectedValueOnce(new ForbiddenError('Insufficient workspace role'));
    expect((await post()).status).toBe(403);
    expect((await post('nope')).status).toBe(404);
    h.limit.mockResolvedValueOnce({ success: false, limit: 10, remaining: 0, reset: Date.now() + 60_000 });
    expect((await post()).status).toBe(429);
    expect(h.freeze).not.toHaveBeenCalled();
  });
  it('answers 400 for a segment that cannot be used and 404 for one that is not here', async () => {
    h.freeze.mockRejectedValueOnce(new AudienceFilterError('Some tags in this filter are unavailable in this workspace'));
    expect((await post()).status).toBe(400);
    h.freeze.mockRejectedValueOnce(new AudienceNotFoundError('Segment is unavailable in this workspace'));
    expect((await post()).status).toBe(404);
  });
});
