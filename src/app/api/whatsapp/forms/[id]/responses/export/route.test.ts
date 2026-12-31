import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const FORM = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', exportResponses: vi.fn(), restricted: false, masked: false, limited: false, featureOn: true, permissionAsked: [] as string[], featureAsked: [] as string[] }));

vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
      return b;
    },
  }),
}));
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requirePermission: async (_tenant: unknown, permission: string) => {
      h.permissionAsked.push(permission);
      if (h.restricted) throw new ForbiddenError('This feature is turned off for your role');
    },
  };
});
vi.mock('@/lib/inbox/masking-apply', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/masking-apply')>()),
  resolvePhoneMask: async () => h.masked,
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/billing/entitlements', async (original) => {
  const real = await original<typeof import('@/lib/billing/entitlements')>();
  return {
    ...real,
    requireFeature: async (_tx: unknown, _account: string, feature: string) => {
      h.featureAsked.push(feature);
      if (!h.featureOn) throw new real.PlanLimitError('Contact export are not included in the Free plan. Upgrade to use them.');
    },
  };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock('@/lib/whatsapp/forms/service', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/forms/service')>()),
  exportResponses: h.exportResponses,
}));

import { GET } from './route';

const get = (query = '') => GET(new Request(`http://localhost/e${query}`), { params: Promise.resolve({ id: FORM }) });

afterEach(() => { vi.unstubAllEnvs(); });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('REPORT_XLSX_ENABLED', 'true');
  h.role = 'admin';
  h.restricted = false;
  h.masked = false;
  h.limited = false;
  h.featureOn = true;
  h.permissionAsked = [];
  h.featureAsked = [];
  h.exportResponses.mockResolvedValue({ file: '"a"\r\n', rows: 0 });
});

it('downloads CSV for admins without putting the form name in the filename', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/csv');
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="form-responses-\d{4}-\d{2}-\d{2}\.csv"$/);
  expect(await res.text()).toBe('"a"\r\n');
  expect(h.exportResponses).toHaveBeenCalledWith(expect.anything(), FORM, { format: 'csv' });
});

it('downloads an Excel file of the chosen days', async () => {
  h.exportResponses.mockResolvedValue({ file: new Uint8Array([80, 75, 3, 4]), rows: 0 });
  const res = await get('?format=xlsx&from=2026-11-01&to=2026-11-30');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="form-responses-\d{4}-\d{2}-\d{2}\.xlsx"$/);
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([80, 75, 3, 4]);
  expect(h.exportResponses).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, FORM, { format: 'xlsx', from: '2026-11-01', to: '2026-11-30' });
});

it('refuses Excel like an unknown format while its switch is off, and still gives CSV', async () => {
  vi.stubEnv('REPORT_XLSX_ENABLED', '');
  expect((await get('?format=xlsx')).status).toBe(400);
  expect(h.exportResponses).not.toHaveBeenCalled();
  expect((await get('?format=csv')).status).toBe(200);
});

it('refuses other formats and bad days with 400', async () => {
  for (const [query, error] of [
    ['?format=pdf', 'Choose CSV or Excel.'], ['?format=', 'Choose CSV or Excel.'], ['?format=XLSX', 'Choose CSV or Excel.'],
    ['?format=xlsx&from=2026-02-31', 'Choose valid dates. The start date cannot be after the end date.'],
    ['?from=2026-11-02&to=2026-11-01', 'Choose valid dates. The start date cannot be after the end date.'],
    ['?to=9999-12-31', 'Choose valid dates. The start date cannot be after the end date.'],
  ]) {
    const res = await get(query);
    expect(res.status, query).toBe(400);
    expect(await res.json()).toEqual({ error });
  }
  expect(h.exportResponses).not.toHaveBeenCalled();
});

it.each(['', '?format=xlsx'])('keeps every guard before the file is made (%s)', async (query) => {
  const refused = async (status: number) => {
    expect((await get(query)).status).toBe(status);
    h.role = 'admin';
    h.restricted = h.masked = h.limited = false;
    h.featureOn = true;
  };
  h.role = 'agent';
  await refused(403);
  h.restricted = true;
  await refused(403);
  h.masked = true;
  await refused(403);
  h.featureOn = false;
  await refused(402);
  h.limited = true;
  await refused(429);
  expect(h.exportResponses).not.toHaveBeenCalled();
});

it('refuses agents and viewers', async () => {
  for (const role of ['agent', 'viewer']) {
    h.role = role;
    expect((await get()).status).toBe(403);
  }
  expect(h.exportResponses).not.toHaveBeenCalled();
});

it('checks the contacts.export permission and the contact_export plan feature', async () => {
  expect((await get()).status).toBe(200);
  expect(h.permissionAsked).toEqual(['contacts.export']);
  expect(h.featureAsked).toEqual(['contact_export']);
});

it('refuses an admin whose role has contacts.export turned off', async () => {
  h.restricted = true;
  expect((await get()).status).toBe(403);
  expect(h.exportResponses).not.toHaveBeenCalled();
});

it('refuses a workspace whose plan lacks contact export', async () => {
  h.featureOn = false;
  const res = await get();
  expect(res.status).toBe(402);
  expect(h.exportResponses).not.toHaveBeenCalled();
});
