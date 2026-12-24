import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'agent', csrf: true, sessions: 0, list: vi.fn(), create: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => { h.sessions++; return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }; },
    assertMutation: async () => { if (!h.csrf) throw new ForbiddenError('CSRF'); },
  };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));
vi.mock('@/lib/tasks/core', () => ({ listLeadTasks: h.list, createLeadTask: h.create, updateLeadTask: h.update }));

import { GET, POST } from './route';
import { PATCH } from './[id]/route';

const get = (query = '') => GET(new Request(`http://localhost/api/tasks${query}`));
const post = (body: unknown) => POST(new Request('http://localhost/api/tasks', { method: 'POST', body: JSON.stringify(body) }));
const patch = (body: unknown, id = TASK) => PATCH(new Request('http://localhost/api/tasks/x', { method: 'PATCH', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { role: 'agent', csrf: true, sessions: 0 });
  vi.stubEnv('TASKS_ON_LEADS_ENABLED', 'true');
  h.list.mockResolvedValue([]);
  h.create.mockResolvedValue({ id: TASK });
  h.update.mockResolvedValue({ id: TASK });
});

describe('/api/tasks (v1.3-h)', () => {
  it('is 404 without reading the session while the switch is off', async () => {
    vi.stubEnv('TASKS_ON_LEADS_ENABLED', '1');
    for (const res of [await get(), await post({ title: 'x' }), await patch({ status: 'done' })]) {
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe('not_found');
    }
    expect(h.sessions).toBe(0);
  });

  it('lists the caller\'s own tasks unless scope=all, for viewers too', async () => {
    h.role = 'viewer';
    expect((await get()).headers.get('Cache-Control')).toBe('private, no-store');
    expect(h.list.mock.calls[0].slice(1)).toEqual([ACCOUNT, expect.objectContaining({ mine: USER, status: undefined })]);
    await get(`?scope=all&status=done&deal_id=${TASK}&limit=20`);
    expect(h.list.mock.calls[1][2]).toMatchObject({ mine: undefined, status: 'done', dealId: TASK, limit: 20 });
  });

  it('writes need role agent and the CSRF proof, and use the session identity', async () => {
    h.role = 'viewer';
    expect((await post({ title: 'x' })).status).toBe(403);
    expect((await patch({ status: 'done' })).status).toBe(403);
    h.role = 'agent';
    h.csrf = false;
    expect((await post({ title: 'x' })).status).toBe(403);
    expect((await patch({ status: 'done' })).status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    h.csrf = true;
    expect((await post({ title: 'x' })).status).toBe(201);
    expect(h.create.mock.calls[0].slice(1)).toEqual([ACCOUNT, USER, { title: 'x' }]);
    expect((await patch({ status: 'done' })).status).toBe(200);
    expect((await patch({ status: 'done' }, 'nope')).status).toBe(404);
  });
});
