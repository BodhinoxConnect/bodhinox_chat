import { NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ session: vi.fn(), mutation: vi.fn(), limitOk: true, preview: vi.fn(), start: vi.fn(), stop: vi.fn() }));
vi.mock('@/lib/auth/session', async (original) => ({ ...(await original<typeof import('@/lib/auth/session')>()), requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: h.limitOk }), rateLimitResponse: () => NextResponse.json({}, { status: 429 }),
}));
vi.mock('@/lib/integrations/crm/backfill', () => ({ previewCrmBackfill: h.preview, startCrmBackfill: h.start, stopCrmBackfill: h.stop }));

import { CrmRequestError } from '@/lib/integrations/crm/connection';
import { DELETE, GET, POST } from './route';

const ALL = { GET, POST, DELETE };
const call = (method: keyof typeof ALL, provider = 'hubspot') =>
  ALL[method](new Request(`http://localhost/api/integrations/crm/${provider}/backfill`, { method }), { params: Promise.resolve({ provider }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CRM_BACKFILL_ENABLED', 'true');
  h.limitOk = true;
  h.session.mockResolvedValue({ accountId: 'a', userId: 'u', sessionId: 's', role: 'admin' });
  h.mutation.mockResolvedValue(undefined);
  h.preview.mockResolvedValue({ eligible: 2 });
  h.start.mockResolvedValue({ id: 'r', status: 'running' });
  h.stop.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/integrations/crm/<provider>/backfill (left-b)', () => {
  it.each(['GET', 'POST', 'DELETE'] as const)('%s is 404 with the switch off and for an unknown CRM, before anything else', async (method) => {
    expect((await call(method, 'other')).status).toBe(404);
    vi.stubEnv('CRM_BACKFILL_ENABLED', '1');
    expect((await call(method)).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });
  it.each(['GET', 'POST', 'DELETE'] as const)('%s is for admins', async (method) => {
    h.session.mockResolvedValue({ accountId: 'a', userId: 'u', sessionId: 's', role: 'agent' });
    expect((await call(method)).status).toBe(403);
    for (const work of [h.preview, h.start, h.stop]) expect(work).not.toHaveBeenCalled();
  });
  it('previews, starts with 202 and stops, never cached', async () => {
    const read = await call('GET'), started = await call('POST'), stopped = await call('DELETE');
    expect([read.status, started.status, stopped.status]).toEqual([200, 202, 200]);
    expect(await started.json()).toEqual({ run: { id: 'r', status: 'running' } });
    for (const response of [read, started, stopped]) expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(h.start).toHaveBeenCalledWith({ accountId: 'a', userId: 'u', sessionId: 's', role: 'admin' }, 'hubspot');
    h.stop.mockResolvedValue(false);
    expect((await call('DELETE')).status).toBe(404);
  });
  it('a change needs the origin and CSRF proof and is rate limited; a refusal keeps its code', async () => {
    h.mutation.mockRejectedValue(new ForbiddenError('no proof'));
    expect((await call('POST')).status).toBe(403);
    expect((await call('DELETE')).status).toBe(403);
    h.mutation.mockResolvedValue(undefined);
    h.limitOk = false;
    expect((await call('POST')).status).toBe(429);
    expect(h.start).not.toHaveBeenCalled();
    h.limitOk = true;
    h.start.mockRejectedValue(new CrmRequestError('backfill_running'));
    const busy = await call('POST');
    expect([busy.status, (await busy.json()).code, busy.headers.get('cache-control')]).toEqual([409, 'backfill_running', 'private, no-store']);
  });
});
