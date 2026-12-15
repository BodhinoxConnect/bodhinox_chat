import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';

// v2.0-a calling route, with the real settings service over an in-memory row. The claim-before-Meta ordering and RLS
// are covered on PostgreSQL in src/lib/whatsapp/calling/settings.integration.test.ts.

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ID = '33333333-3333-4333-8333-333333333333';
const USER = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({
  role: 'admin',
  csrfOk: true,
  rateOk: true,
  restricted: false,
  claimOk: true,
  number: {} as Record<string, unknown>,
  row: null as Record<string, unknown> | null,
  audits: [] as string[],
  updateCallSettings: vi.fn(),
  getCallSettings: vi.fn(),
  getPhoneNumberCoexistence: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account');
  const { ForbiddenError: Forbidden } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  const ctx = () => ({ accountId: ACCOUNT, userId: USER, role: h.role, db: {}, account: { id: ACCOUNT, name: 'A' } });
  return {
    toErrorResponse: actual.toErrorResponse,
    getCurrentAccount: async () => ctx(),
    requireRole: async (min: string) => {
      const rank: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 };
      if (rank[h.role] < rank[min]) throw new Forbidden('Insufficient workspace role');
      return ctx();
    },
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { AuthError: Auth } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: USER, accountId: ACCOUNT }),
    assertMutation: async () => { if (!h.csrfOk) throw new Auth('Invalid request origin', 403); },
  };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError: Forbidden } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  return { requirePermission: async () => { if (h.restricted) throw new Forbidden('This feature is turned off for your role'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: async () => ({ success: h.rateOk }),
  rateLimitResponse: () => Response.json({ error: 'Too many requests' }, { status: 429 }),
}));
vi.mock('@/lib/db/tenant', () => {
  const defaults = { calling_enabled: false, sync_state: 'idle', sync_started_at: null, meta_status: null, last_error_code: null, last_synced_at: null };
  const tx = {
    $queryRaw: async () => {
      if (!h.claimOk) return [];
      h.row = { ...defaults, ...h.row, sync_state: 'dispatching', sync_started_at: new Date() };
      return [{ ok: 1 }];
    },
    $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => { h.audits.push(String(values[2])); return 1; },
    whatsapp_call_settings: {
      findUnique: async () => h.row,
      update: async ({ data }: { data: Record<string, unknown> }) => { h.row = { ...defaults, ...h.row, ...data }; return {}; },
    },
  };
  return { withTenant: async (_t: unknown, op: (tx: unknown) => unknown) => op(tx) };
});
vi.mock('@/lib/whatsapp/numbers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/numbers')>('@/lib/whatsapp/numbers');
  return { ...actual, getNumberConfig: async () => h.number };
});
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'PLAIN-TOKEN' }));
vi.mock('@/lib/whatsapp/calling/meta-calls', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/calling/meta-calls')>('@/lib/whatsapp/calling/meta-calls');
  return { ...actual, updateCallSettings: h.updateCallSettings, getCallSettings: h.getCallSettings };
});
vi.mock('@/lib/whatsapp/meta-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/meta-api')>('@/lib/whatsapp/meta-api');
  return { ...actual, getPhoneNumberCoexistence: h.getPhoneNumberCoexistence };
});

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { GET, POST, PUT } from './route';

const params = { params: Promise.resolve({ id: ID }) };
const get = () => GET(new Request(`http://localhost/api/whatsapp/numbers/${ID}/calling`), params);
const put = (body: unknown) => PUT(new Request(`http://localhost/api/whatsapp/numbers/${ID}/calling`, { method: 'PUT', body: JSON.stringify(body) }), params);
const post = () => POST(new Request(`http://localhost/api/whatsapp/numbers/${ID}/calling`, { method: 'POST' }), params);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
  Object.assign(h, { role: 'admin', csrfOk: true, rateOk: true, restricted: false, claimOk: true, row: null, audits: [] });
  h.number = { id: ID, phone_number_id: '1000000001', status: 'connected', access_token: 'enc-secret', coexistence_onboarded_at: null };
  h.updateCallSettings.mockResolvedValue(undefined);
  h.getPhoneNumberCoexistence.mockResolvedValue({ isOnBizApp: false, platformType: 'CLOUD_API' });
  h.getCallSettings.mockResolvedValue({ status: 'ENABLED', sipEnabled: false, restrictions: [] });
});
afterEach(() => vi.unstubAllEnvs());

describe('calling route', () => {
  it('answers 404 to every method while the switch is off', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect((await put({ enabled: true })).status).toBe(404);
    expect((await post()).status).toBe(404);
    expect(h.updateCallSettings).not.toHaveBeenCalled();
  });

  it('GET shows the state to any member, without a token', async () => {
    h.role = 'viewer';
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ calling: { enabled: false, state: 'idle', meta_status: null, eligible: true, reason: null, last_error_code: null, last_synced_at: null } });
    expect(text).not.toMatch(/enc-secret|PLAIN-TOKEN/);
  });

  it('turns calling on: claim and audit, Meta once, then applied', async () => {
    const res = await put({ enabled: true });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text).calling).toMatchObject({ enabled: true, state: 'applied', meta_status: 'ENABLED' });
    expect(text).not.toMatch(/enc-secret|PLAIN-TOKEN/);
    expect(h.updateCallSettings).toHaveBeenCalledExactlyOnceWith({ phoneNumberId: '1000000001', accessToken: 'PLAIN-TOKEN', status: 'ENABLED' });
    expect(h.audits).toEqual(['whatsapp.calling.requested', 'whatsapp.calling.updated']);
  });

  it('refuses an agent, a restricted admin, a bad origin, and a rate-limited admin', async () => {
    h.role = 'agent';
    expect((await put({ enabled: true })).status).toBe(403);
    expect((await post()).status).toBe(403);
    h.role = 'admin';
    h.restricted = true;
    expect((await put({ enabled: true })).status).toBe(403);
    h.restricted = false;
    h.csrfOk = false;
    expect((await put({ enabled: true })).status).toBe(403);
    h.csrfOk = true;
    h.rateOk = false;
    expect((await put({ enabled: true })).status).toBe(429);
    expect(h.updateCallSettings).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
  });

  it('validates the body strictly', async () => {
    for (const body of [{}, { enabled: 'yes' }, { enabled: true, extra: 1 }, null]) expect((await put(body)).status).toBe(400);
    expect(h.updateCallSettings).not.toHaveBeenCalled();
  });

  it('refuses a coexistence number (stored or found live) with 409', async () => {
    h.number.coexistence_onboarded_at = new Date();
    const stored = await put({ enabled: true });
    expect(stored.status).toBe(409);
    expect((await stored.json()).code).toBe('calling_coexistence_unsupported');
    h.number.coexistence_onboarded_at = null;
    h.getPhoneNumberCoexistence.mockResolvedValueOnce({ isOnBizApp: true, platformType: null });
    expect((await put({ enabled: true })).status).toBe(409);
    expect(h.row?.sync_state).toBe('failed');
    expect(h.updateCallSettings).not.toHaveBeenCalled();
  });

  it('refuses a disconnected number with 409', async () => {
    h.number = { ...h.number, status: 'disconnected', access_token: '' };
    expect((await put({ enabled: true })).status).toBe(409);
  });

  it('refuses a change while another is in flight', async () => {
    h.claimOk = false;
    const res = await put({ enabled: true });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('calling_change_in_progress');
  });

  it('a Meta refusal answers 400 with the explanation and records failed', async () => {
    h.updateCallSettings.mockRejectedValueOnce(new MetaApiError('limit', { code: 138015, httpStatus: 400 }));
    const res = await put({ enabled: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/2,000/);
    expect(h.row).toMatchObject({ sync_state: 'failed', last_error_code: 138015, calling_enabled: false });
  });

  it('an unclear result answers 502, records uncertain and is never retried', async () => {
    h.updateCallSettings.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    const res = await put({ enabled: true });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('calling_uncertain');
    expect(h.row).toMatchObject({ sync_state: 'uncertain', calling_enabled: false });
    expect(h.updateCallSettings).toHaveBeenCalledTimes(1);
  });

  it('POST checks Meta and records what it says', async () => {
    h.row = { calling_enabled: false, sync_state: 'uncertain', sync_started_at: null, meta_status: null, last_error_code: null, last_synced_at: null };
    const res = await post();
    expect(res.status).toBe(200);
    expect((await res.json()).calling).toMatchObject({ enabled: true, state: 'applied', meta_status: 'ENABLED' });
    expect(h.audits).toEqual(['whatsapp.calling.rechecked']);
    expect(h.updateCallSettings).not.toHaveBeenCalled();
  });

  it('shows an old dispatching claim as uncertain', async () => {
    h.row = { calling_enabled: false, sync_state: 'dispatching', sync_started_at: new Date(Date.now() - 120_000), meta_status: null, last_error_code: null, last_synced_at: null };
    expect((await (await get()).json()).calling.state).toBe('uncertain');
  });
});

void AuthError;
void ForbiddenError;
