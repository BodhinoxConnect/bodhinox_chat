import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), getCurrentAccount: vi.fn(), query: vi.fn(), execute: vi.fn(), limitOk: true, keys: [] as string[] }));
vi.mock('@/lib/auth/account', async () => {
  const { toErrorResponse } = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account');
  return { requireRole: h.requireRole, getCurrentAccount: h.getCurrentAccount, toErrorResponse };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_t: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: h.query, $executeRaw: h.execute }) }));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: {} },
  checkRateLimit: async (key: string) => { h.keys.push(key); return { success: h.limitOk }; },
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));

import { GET, PUT } from './route';

const URL = 'http://localhost/api/integrations/commerce-rules/followups';
const admin = { accountId: 'a', userId: 'u', role: 'admin' };
const step = { templateName: 'cart_2', templateLanguage: 'en', delayMinutes: 1440, variableMap: {} };
const put = async (body: unknown) => {
  const res = await PUT(new Request(URL, { method: 'PUT', body: JSON.stringify(body) }));
  return [res.status, (await res.json()).code];
};
const get = async (source: string) => (await GET(new Request(`${URL}?source=${source}`))).json();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', 'true');
  vi.stubEnv('WOOCOMMERCE_CART_ENABLED', '');
  h.limitOk = true;
  h.keys = [];
  h.requireRole.mockResolvedValue(admin);
  h.getCurrentAccount.mockResolvedValue({ ...admin, role: 'viewer' });
  h.query.mockResolvedValue([{ found: 1 }]);
  h.execute.mockResolvedValue(1);
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/integrations/commerce-rules/followups', () => {
  it('is off without its switch, and for WooCommerce without the cart switch', async () => {
    expect(await get('woocommerce')).toEqual({ enabled: false, rule_exists: false, steps: [] });
    expect((await put({ source: 'woocommerce', steps: [step] }))[0]).toBe(404);
    vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', '');
    expect(await get('shopify')).toEqual({ enabled: false, rule_exists: false, steps: [] });
    expect((await put({ source: 'shopify', steps: [step] }))[0]).toBe(404);
    expect(h.query).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('shows a member the saved steps', async () => {
    const saved = { template_name: 'cart_2', template_language: 'en', delay_minutes: 60, variable_map: {} };
    h.query.mockResolvedValue([{ followups: [saved] }]);
    expect(await get('shopify')).toEqual({ enabled: true, rule_exists: true, steps: [saved] });
    h.query.mockResolvedValue([]);
    expect(await get('shopify')).toEqual({ enabled: true, rule_exists: false, steps: [] });
    expect((await GET(new Request(`${URL}?source=magento`))).status).toBe(400);
  });

  it('lets only admins save, within the rate limit', async () => {
    h.requireRole.mockRejectedValueOnce(new ForbiddenError('Insufficient workspace role'));
    expect((await put({ source: 'shopify', steps: [step] }))[0]).toBe(403);
    expect(h.requireRole).toHaveBeenCalledWith('admin');
    h.limitOk = false;
    expect((await put({ source: 'shopify', steps: [step] }))[0]).toBe(429);
    expect(h.keys).toEqual(['admin:commerceRule:u']);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('answers with a code for anything it will not save', async () => {
    expect(await put({ source: 'shopify', steps: [{ ...step, delayMinutes: 5 }] })).toEqual([400, 'delay_invalid']);
    h.query.mockResolvedValueOnce([]);
    expect(await put({ source: 'shopify', steps: [step] })).toEqual([400, 'template_invalid']);
    h.execute.mockResolvedValueOnce(0);
    expect(await put({ source: 'shopify', steps: [step] })).toEqual([404, 'rule_missing']);
    expect((await put({ source: 'shopify', steps: [step] }))[0]).toBe(200);
  });
});
