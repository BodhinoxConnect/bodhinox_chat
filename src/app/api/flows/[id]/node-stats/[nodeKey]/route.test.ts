// GET /api/flows/[id]/node-stats/[nodeKey] (V1 P3 row 9): live session, any
// member, this workspace's flow only, counts and run ids only. The SQL, RLS
// and the cross-workspace refusal are proven in
// src/lib/flows/node-metrics.integration.test.ts and the cross-tenant route sweep.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  account: 'account-a',
  sessionError: null as Error | null,
  roleError: null as Error | null,
  roles: [] as string[],
  calls: [] as Array<{ accountId: string; flowId: string; nodeKey: string; from: string; to: string }>,
}));

class Unauthorized extends Error {
  status = 401;
}
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (h.sessionError) throw h.sessionError;
    return { accountId: h.account, userId: 'viewer-1', role: 'viewer', sessionId: 's' };
  },
}));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: async (role: string) => {
    h.roles.push(role);
    if (h.roleError) throw h.roleError;
    return { accountId: h.account, userId: 'viewer-1', role: 'viewer' };
  },
  toErrorResponse: (err: unknown) => Response.json({ error: 'x' }, { status: err instanceof Unauthorized ? 401 : 500 }),
}));
vi.mock('@/lib/audience/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audience/http')>()),
  tenantOf: (c: unknown) => c,
}));
vi.mock('@/lib/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/tenant')>()),
  withTenant: async (_t: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock('@/lib/flows/node-metrics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flows/node-metrics')>()),
  // RLS and the account filter: another workspace's flow reads as missing.
  readNodeStops: async (_tx: unknown, accountId: string, flowId: string, nodeKey: string, range: { from: Date; to: Date }) => {
    h.calls.push({ accountId, flowId, nodeKey, from: range.from.toISOString(), to: range.to.toISOString() });
    if (accountId !== 'account-a' || flowId !== FLOW) return null;
    return { node_key: nodeKey, from: range.from.toISOString(), to: range.to.toISOString(), stopped: 2,
      reasons: [{ status: 'failed', reason: 'send_text_failed', count: 2 }],
      runs: [{ id: RUN, status: 'failed', reason: 'send_text_failed', ended_at: '2026-12-01T10:00:00.000Z' }] };
  },
}));

import { GET } from './route';

const FLOW = '11111111-1111-4111-8111-111111111111';
const RUN = '44444444-4444-4444-8444-444444444444';
const get = (id: string, nodeKey: string, query = '') =>
  GET(new Request(`http://localhost/api/flows/${id}/node-stats/${nodeKey}${query}`), { params: Promise.resolve({ id, nodeKey }) });

beforeEach(() => {
  h.account = 'account-a';
  h.sessionError = null;
  h.roleError = null;
  h.roles = [];
  h.calls = [];
});

it('returns stopped counts by reason and run ids to any member, uncached, with no contact fields', async () => {
  const res = await get(FLOW, 'msg_1', '?from=2026-11-01&to=2026-12-01');
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  const body = await res.json();
  expect(body.stopped).toBe(2);
  expect(body.reasons).toEqual([{ status: 'failed', reason: 'send_text_failed', count: 2 }]);
  expect(Object.keys(body.runs[0]).sort()).toEqual(['ended_at', 'id', 'reason', 'status']);
  expect(JSON.stringify(body)).not.toMatch(/contact|phone|name|vars|conversation/);
  expect(h.roles).toEqual(['viewer']);
  expect(h.calls[0]).toMatchObject({ accountId: 'account-a', flowId: FLOW, nodeKey: 'msg_1',
    from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' });
});

it('answers 404 for another workspace, a malformed flow id or step key, and never queries for a malformed one', async () => {
  expect((await get('nope', 'msg_1')).status).toBe(404);
  expect((await get(FLOW, "msg'; DROP TABLE flow_runs;--")).status).toBe(404);
  expect((await get(FLOW, 'x'.repeat(101))).status).toBe(404);
  expect(h.calls).toHaveLength(0);
  h.account = 'account-b';
  expect((await get(FLOW, 'msg_1')).status).toBe(404);
});

it('refuses an invalid or too-long range with 400 before reading', async () => {
  expect((await get(FLOW, 'msg_1', '?from=yesterday')).status).toBe(400);
  expect((await get(FLOW, 'msg_1', '?from=2026-12-01&to=2026-11-01')).status).toBe(400);
  expect((await get(FLOW, 'msg_1', '?from=2026-01-01&to=2026-12-01')).status).toBe(400);
  expect(h.calls).toHaveLength(0);
});

it('answers 401 without a live session or a membership', async () => {
  h.sessionError = new Unauthorized();
  expect((await get(FLOW, 'msg_1')).status).toBe(401);
  h.sessionError = null;
  h.roleError = new Unauthorized();
  expect((await get(FLOW, 'msg_1')).status).toBe(401);
  expect(h.calls).toHaveLength(0);
});
