import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(), requirePermission: vi.fn(), checkRateLimit: vi.fn(), withTenant: vi.fn(), available: vi.fn(),
  readLatestRun: vi.fn(), request: vi.fn(), explain: vi.fn(), cookie: undefined as string | undefined,
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (h.cookie ? { value: h.cookie } : undefined) }) }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole, toErrorResponse: (e: Error & { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.requirePermission }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit, rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { aiAssistUser: { u: 1 }, aiAssistAccount: { a: 1 }, adminAction: { adm: 1 } },
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/ai/settings', () => ({ isAiFeatureAvailable: h.available }));
vi.mock('@/lib/automations/doctor/scan', () => ({ requestHealthScan: h.request }));
vi.mock('@/lib/automations/doctor/store', async (original) => ({ ...(await original<typeof import('@/lib/automations/doctor/store')>()), readLatestRun: h.readLatestRun }));
vi.mock('@/lib/automations/doctor/explain', () => ({ explainFindings: h.explain }));

import { GET, POST } from './route';
import { POST as EXPLAIN } from './explain/route';

const ID = '11111111-1111-4111-8111-111111111111';
const ctx = { accountId: ID, userId: '22222222-2222-4222-8222-222222222222', role: 'agent' };
const body = (value: unknown) => new Request('https://crm.test/api/automations/health/explain', { method: 'POST', body: JSON.stringify(value) });
const forbidden = () => Object.assign(new Error('no'), { status: 403 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AI_AUTOMATION_DOCTOR_ENABLED', 'true');
  h.cookie = undefined;
  h.requireRole.mockResolvedValue(ctx);
  h.requirePermission.mockResolvedValue(undefined);
  h.checkRateLimit.mockResolvedValue({ success: true });
  h.withTenant.mockImplementation(async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}));
  h.available.mockResolvedValue({ ok: true });
  h.readLatestRun.mockResolvedValue(null);
  h.request.mockResolvedValue(undefined);
  h.explain.mockResolvedValue({ ok: true, explanations: {} });
});
afterEach(() => vi.unstubAllEnvs());

it('answers 404 before the session is read while the switch is off', async () => {
  vi.stubEnv('AI_AUTOMATION_DOCTOR_ENABLED', '1');
  for (const response of [await GET(), await POST(), await EXPLAIN(body({ run_id: ID }))]) expect(response.status).toBe(404);
  expect(h.requireRole).not.toHaveBeenCalled();
});

it('shows any member the latest run in their language', async () => {
  h.cookie = 'ko';
  h.requireRole.mockResolvedValue({ ...ctx, role: 'viewer' });
  h.available.mockResolvedValue({ ok: false, reason: 'no_permission' });
  const response = await GET();
  expect(await response.json()).toEqual({ run: null, can_scan: false, ai: { ok: false, reason: 'no_permission' } });
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(h.requireRole).toHaveBeenCalledWith('viewer');
  expect(h.withTenant.mock.calls[0][0]).toMatchObject({ accountId: ID, userId: ctx.userId, role: 'viewer' });
  expect(h.readLatestRun).toHaveBeenCalledWith({}, ID, 'ko');
  h.cookie = '../x';
  await GET();
  expect(h.readLatestRun).toHaveBeenLastCalledWith({}, ID, 'en');
});

it('answers 202 only once the scan job is queued', async () => {
  const response = await POST();
  expect(response.status).toBe(202);
  expect(h.requireRole).toHaveBeenCalledWith('agent');
  expect(h.request).toHaveBeenCalledWith(ID);
  h.request.mockRejectedValueOnce(new Error('queue down'));
  expect((await POST()).status).toBe(500);
  h.checkRateLimit.mockResolvedValueOnce({ success: false });
  expect((await POST()).status).toBe(429);
  h.requireRole.mockRejectedValueOnce(forbidden());
  expect((await POST()).status).toBe(403);
  expect(h.request).toHaveBeenCalledTimes(2);
});

it('guards Explain: role, permission, both limits and the body', async () => {
  h.requireRole.mockRejectedValueOnce(forbidden());
  expect((await EXPLAIN(body({ run_id: ID }))).status).toBe(403);
  h.requirePermission.mockRejectedValueOnce(forbidden());
  expect((await EXPLAIN(body({ run_id: ID }))).status).toBe(403);
  expect(h.requirePermission).toHaveBeenCalledWith(expect.objectContaining({ accountId: ID }), 'ai.insights');
  h.checkRateLimit.mockResolvedValueOnce({ success: false });
  expect((await EXPLAIN(body({ run_id: ID }))).status).toBe(429);
  h.checkRateLimit.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
  expect((await EXPLAIN(body({ run_id: ID }))).status).toBe(429);
  for (const bad of [null, {}, { run_id: ID, x: 1 }]) expect((await EXPLAIN(body(bad))).status).toBe(400);
  expect(h.explain).not.toHaveBeenCalled();
});

it('answers Explain as the caller', async () => {
  expect(await (await EXPLAIN(body({ run_id: ID, item: { kind: 'flow', id: ID } }))).json()).toEqual({ ok: true, explanations: {} });
  expect(h.explain).toHaveBeenCalledWith({ ...ctx, runId: ID, item: { kind: 'flow', id: ID }, locale: 'en' });
  for (const [reason, status] of [['quota', 200], ['not_found', 404], ['in_progress', 409], ['changed', 409]] as const) {
    h.explain.mockResolvedValueOnce({ ok: false, reason });
    const response = await EXPLAIN(body({ run_id: ID }));
    expect([response.status, await response.json()]).toEqual([status, { ok: false, reason }]);
  }
});
