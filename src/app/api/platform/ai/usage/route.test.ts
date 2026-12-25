// /api/platform/ai/usage, /export, /prices and /alert: super_admin and billing read (billing is read-only: price
// and alert changes are super_admin only, 403 platform_forbidden before anything runs); support and anyone who
// is not platform staff get nothing (403 / 404); a verified and recent MFA on every call; the origin/CSRF check
// on every write and export; the CSV carries ids, names and numbers only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

// A row as crm_platform_ai_usage returns it.
const DB_ROW = { group_key: 'workspace', account_id: '11111111-1111-4111-8111-111111111111', workspace_name: 'Acme', plan_id: 'pro', provider: null,
  model: null, day: null, calls: BigInt(2), prompt_tokens: BigInt(10), completion_tokens: BigInt(5), total_tokens: BigInt(15),
  cost_micro_usd: BigInt(42), unpriced_calls: BigInt(0), credit_quarters: BigInt(8) };

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  staffRole: null as string | null,
  assertMutation: vi.fn(async () => {}),
  usage: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => { void strings; void values; return []; }),
  prices: vi.fn(async (): Promise<unknown[]> => []),
  missing: vi.fn(async (): Promise<unknown[]> => []),
  setPrice: vi.fn(async () => ({ changed: true })),
  holds: vi.fn(async (): Promise<unknown[]> => []),
  resolveHold: vi.fn(async () => ({ approved: true })),
  alert: vi.fn(async (): Promise<unknown> => ({ dailyMicroUsd: null, workspaces: [] })),
  setAlert: vi.fn(async () => ({ changed: true })),
  audit: vi.fn(async () => 'audit-id'),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: h.assertMutation,
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => true,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
  getPlatformPrisma: () => ({ $queryRaw: h.usage }),
  getWorkerPrisma: () => ({}),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/platform/db', () => ({ platformStaffRole: async () => h.staffRole, platformDbError: (e: unknown) => { throw e; } }));
vi.mock('@/lib/platform/audit', () => ({ recordPlatformAudit: h.audit, hashRequestIp: () => null }));
vi.mock('@/lib/platform/ai-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/ai-usage')>();
  return { ...actual, listPlatformAiPrices: h.prices, listMissingAiPrices: h.missing, setPlatformAiPrice: h.setPrice,
    listAiPriceHolds: h.holds, resolveAiPriceHold: h.resolveHold,
    getAiCostAlert: h.alert, setAiCostAlert: h.setAlert };
});

import { GET as USAGE } from './route';
import { POST as EXPORT } from './export/route';
import { GET as PRICES, PUT as SET_PRICE } from './prices/route';
import { POST as ANSWER_HOLD } from './prices/holds/route';
import { GET as ALERT, PUT as SET_ALERT } from './alert/route';

const base = 'https://crm.test/api/platform/ai/usage';
const json = (method: string, path: string, body: unknown) => new Request(`${base}${path}`, { method, body: JSON.stringify(body) });
const price = { provider: 'openai', model: 'gpt-4o-mini', kind: 'chat', input: '0.15', output: '0.6', reason: 'New list price from OpenAI' };
const alertBody = { daily: '25', reason: 'Watch for runaway AI spend' };
const holdBody = { id: '11111111-1111-4111-8111-111111111111', action: 'approve', input: 1, output: 1, reason: 'Checked on the OpenRouter site' };
const reachedData = () => h.holds.mock.calls.length + h.usage.mock.calls.length + h.prices.mock.calls.length + h.missing.mock.calls.length + h.alert.mock.calls.length;
const reachedWrites = () => h.resolveHold.mock.calls.length + h.setPrice.mock.calls.length + h.setAlert.mock.calls.length + h.audit.mock.calls.length;

const reads = () => [
  USAGE(new Request(`${base}?from=2026-12-01&to=2026-12-02`)),
  PRICES(new Request(`${base}/prices`)),
  ALERT(new Request(`${base}/alert`)),
];
const writes = () => [
  SET_PRICE(json('PUT', '/prices', price)),
  ANSWER_HOLD(json('POST', '/prices/holds', holdBody)),
  SET_ALERT(json('PUT', '/alert', alertBody)),
];

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@bodhinox.test');
  h.session = { userId: 'u1', sessionId: 's1', accountId: 'acc', user: { email: 'staff@bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = 'super_admin';
  h.usage.mockImplementation(async () => [DB_ROW]);
  h.assertMutation.mockImplementation(async () => {});
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('platform AI usage routes', () => {
  it('lets super_admin read the report, prices and alert, and change prices and the alert', async () => {
    const usage = await USAGE(new Request(`${base}?from=2026-12-01&to=2026-12-02`));
    expect(usage.status).toBe(200);
    expect(usage.headers.get('cache-control')).toBe('no-store');
    expect((await usage.json()).range).toEqual({ from: '2026-12-01', to: '2026-12-02' });
    expect(h.usage.mock.calls.map((c) => c[3])).toEqual(['total', 'kind', 'key_source', 'workspace', 'model', 'day']);
    for (const res of await Promise.all(writes())) expect(res.status).toBe(200);
    expect(h.setPrice).toHaveBeenCalledWith(expect.objectContaining({ email: 'staff@bodhinox.test', role: 'super_admin' }),
      expect.objectContaining({ inputMicroUsdPerMtok: 150_000, outputMicroUsdPerMtok: 600_000 }));
    expect(h.setAlert).toHaveBeenCalledWith(expect.anything(), { dailyMicroUsd: 25_000_000, reason: 'Watch for runaway AI spend' });
    // Every write passed the origin/CSRF check.
    expect(h.assertMutation).toHaveBeenCalledTimes(3);
  });

  it('gives billing read-only access: reads and exports work, price and alert changes are refused before anything runs', async () => {
    h.staffRole = 'billing';
    for (const res of await Promise.all(reads())) expect(res.status).toBe(200);
    const csv = await EXPORT(json('POST', '/export', { from: '2026-12-01', to: '2026-12-02', group: 'workspace' }));
    expect(csv.status).toBe(200);
    const before = h.audit.mock.calls.length;
    for (const res of await Promise.all(writes())) {
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('platform_forbidden');
    }
    expect(h.setPrice).not.toHaveBeenCalled();
    expect(h.setAlert).not.toHaveBeenCalled();
    expect(h.resolveHold).not.toHaveBeenCalled();
    expect(h.audit.mock.calls.length).toBe(before);
  });

  it('refuses support (403) and hides the console from everyone who is not staff (404)', async () => {
    h.staffRole = 'support';
    for (const res of await Promise.all([...reads(), ...writes(), EXPORT(json('POST', '/export', { from: '2026-12-01', to: '2026-12-02', group: 'day' }))])) {
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('platform_forbidden');
    }
    h.staffRole = null;
    for (const res of await Promise.all([...reads(), ...writes()])) expect(res.status).toBe(404);
    h.session = null;
    for (const res of await Promise.all(reads())) expect(res.status).toBe(401);
    expect(reachedData() + reachedWrites()).toBe(0);
  });

  it('asks for a fresh two-step verification before money screens or changes', async () => {
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    for (const res of await Promise.all([...reads(), ...writes()])) {
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('mfa_step_up_required');
    }
    expect(reachedData() + reachedWrites()).toBe(0);
  });

  it('runs the CSRF check on writes and exports and stops when it fails', async () => {
    h.assertMutation.mockImplementation(async () => { throw new UnauthorizedError(); });
    for (const res of await Promise.all([...writes(), EXPORT(json('POST', '/export', { from: '2026-12-01', to: '2026-12-02', group: 'day' }))])) {
      expect(res.status).toBe(401);
    }
    expect(reachedData() + reachedWrites()).toBe(0);
  });

  it('refuses bad ranges and bodies with 400', async () => {
    expect((await USAGE(new Request(`${base}?from=2026-12-05&to=2026-12-01`))).status).toBe(400);
    expect((await ALERT(new Request(`${base}/alert?days=3`))).status).toBe(400);
    expect((await SET_PRICE(json('PUT', '/prices', { ...price, input: '-1' }))).status).toBe(400);
    expect((await SET_ALERT(json('PUT', '/alert', { daily: '0', reason: 'Watch for runaway AI spend' }))).status).toBe(400);
    expect((await EXPORT(json('POST', '/export', { from: '2026-12-01', to: '2026-12-02', group: 'total' }))).status).toBe(400);
    expect(reachedWrites()).toBe(0);
  });

  it('exports one table as CSV with ids, names and numbers only, audited before it is returned', async () => {
    const res = await EXPORT(json('POST', '/export', { from: '2026-12-01', to: '2026-12-02', group: 'workspace' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain('bodhinox-ai-workspace-2026-12-01-2026-12-02.csv');
    const text = await res.text();
    expect(text).toContain('"11111111-1111-4111-8111-111111111111","Acme","pro","2","10","5","15","0.000042","0","2","0.000021"');
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai_usage.exported',
      detail: { group: 'workspace', from: '2026-12-01', to: '2026-12-02', rows: 1 } }));
  });
});
