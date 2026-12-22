import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'agent', session: vi.fn(), limit: vi.fn(), settings: vi.fn(), save: vi.fn(), remove: vi.fn(), limitOf: vi.fn(), tenant: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireSession: h.session }));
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
vi.mock('@/lib/db/tenant', async (orig) => ({
  ...(await orig<typeof import('@/lib/db/tenant')>()),
  withTenant: h.tenant,
}));
vi.mock('@/lib/rate-limit', async (orig) => ({ ...(await orig<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/meta-ads/lead-followup', async (orig) => ({
  ...(await orig<typeof import('@/lib/meta-ads/lead-followup')>()),
  leadFollowupSettings: h.settings, saveLeadFollowupRule: h.save, deleteLeadFollowupRule: h.remove, leadFollowupDailyLimitTx: h.limitOf,
}));

import { LeadFollowupRuleError } from '@/lib/meta-ads/lead-followup';
import { DELETE, GET, PUT } from './route';

const META = { META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 's', META_ADS_LOGIN_CONFIG_ID: '2' };
const stub = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); };
const body = { formId: '555', enabled: true, templateName: 'lead_hello', variableMap: {}, consentConfirmed: true };
const url = 'http://localhost/api/meta-ads/leads/followup';
const put = (patch: object = {}) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify({ ...body, ...patch }) }));
const del = (formId = '555') => DELETE(new Request(`${url}?formId=${formId}`, { method: 'DELETE' }));

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'agent';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.tenant.mockImplementation(async (_ctx: unknown, work: (tx: unknown) => unknown) => work({}));
  h.limit.mockResolvedValue({ success: true, remaining: 1, reset: 0 });
  h.settings.mockResolvedValue({ rules: [], templates: [], fields: [], dailyLimit: 200 });
  h.limitOf.mockResolvedValue(50);
  h.save.mockResolvedValue({ formId: '555' });
  h.remove.mockResolvedValue(true);
  vi.stubEnv('AD_LEAD_FOLLOWUP_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/meta-ads/leads/followup', () => {
  it('answers 404 while the switch is off, before any session or database call', async () => {
    stub({ ...META, AD_LEAD_FOLLOWUP_ENABLED: 'TRUE' });
    for (const res of [await GET(), await put(), await del()]) expect(res.status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it('answers 503 while Meta ads are not configured', async () => {
    for (const res of [await GET(), await put(), await del()]) expect(res.status).toBe(503);
    expect(h.session).not.toHaveBeenCalled();
  });

  it('lets any member read, and only admins write', async () => {
    stub(META);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await res.json()).dailyLimit).toBe(200);
    expect((await put()).status).toBe(403);
    expect((await del()).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('saves and deletes for an admin, as that admin', async () => {
    stub(META);
    h.role = 'admin';
    expect((await put()).status).toBe(200);
    expect(h.save.mock.calls[0][1]).toMatchObject({ accountId: ACCOUNT, userId: USER });
    expect((await del()).status).toBe(200);
    expect((await del('abc')).status).toBe(400);
    h.remove.mockResolvedValueOnce(false);
    expect((await del()).status).toBe(404);
  });

  it('passes the daily limit on and answers the one in force', async () => {
    stub(META);
    h.role = 'admin';
    const res = await put({ dailyLimit: 50 });
    expect(await res.json()).toEqual({ rule: { formId: '555' }, dailyLimit: 50 });
    expect(h.save.mock.calls[0][2]).toMatchObject({ dailyLimit: 50 });
    expect((await put({ dailyLimit: 0 })).status).toBe(400);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('refuses a live rule without the consent confirmation, and too many requests', async () => {
    stub(META);
    h.role = 'admin';
    const refused = await put({ consentConfirmed: false });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('consent_required');
    expect((await put({ formId: 'x' })).status).toBe(400);
    h.limit.mockResolvedValue({ success: false, remaining: 0, reset: Date.now() + 1000 });
    expect((await put()).status).toBe(429);
    expect((await del()).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('maps a refused rule to its code', async () => {
    stub(META);
    h.role = 'admin';
    for (const [code, status] of [['form_not_found', 404], ['template_refused', 400], ['variables_invalid', 400]] as const) {
      h.save.mockRejectedValueOnce(new LeadFollowupRuleError(code));
      const res = await put();
      expect(res.status).toBe(status);
      const answer = await res.json();
      expect(answer.error).toBe(code);
      expect(answer.message).toBeTruthy();
    }
  });
});
