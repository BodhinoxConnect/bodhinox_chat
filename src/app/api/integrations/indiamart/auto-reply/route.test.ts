import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', requireSession: vi.fn(), assertMutation: vi.fn(), withTenant: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.requireSession, assertMutation: h.assertMutation }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: { adminAction: {} } }));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: h.withTenant }));
import { ForbiddenError } from '@/lib/auth/errors';
import { PUT } from './route';

const rule = { enabled: true, templateName: 'hello', templateLanguage: 'en', whatsappConfigId: null, variableMap: { 1: 'first_name' }, consentConfirmed: true };
const put = (body: unknown) => PUT(new Request('https://app.example.test/api/integrations/indiamart/auto-reply', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'admin';
  h.requireSession.mockImplementation(async () => ({ accountId: 'a', userId: 'u', sessionId: 's', role: h.role }));
  h.assertMutation.mockResolvedValue(undefined);
  vi.stubEnv('INDIAMART_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

it('is off with the switch, for admins only, and needs the CSRF proof', async () => {
  vi.stubEnv('INDIAMART_ENABLED', 'false');
  expect((await put(rule)).status).toBe(404);
  expect(h.requireSession).not.toHaveBeenCalled();
  vi.stubEnv('INDIAMART_ENABLED', 'true');
  h.role = 'agent';
  expect((await put(rule)).status).toBe(403);
  h.role = 'admin';
  h.assertMutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
  expect((await put(rule)).status).toBe(403);
  expect(h.withTenant).not.toHaveBeenCalled();
});

it('refuses a live rule without the confirmation, and anything that is not a rule, before the database', async () => {
  const code = async (body: unknown) => { const r = await put(body); return [r.status, (await r.json()).code]; };
  expect(await code({ ...rule, consentConfirmed: false })).toEqual([400, 'consent_required']);
  expect(await code({ ...rule, variableMap: { 1: 'sender_phone' } })).toEqual([400, 'invalid_request']);
  expect(await code({ ...rule, templateName: 'Not A Name' })).toEqual([400, 'invalid_request']);
  expect(await code({ ...rule, whatsappConfigId: 'x' })).toEqual([400, 'invalid_request']);
  expect(await code(null)).toEqual([400, 'invalid_request']);
  expect(await code({ ...rule, templateName: 'x'.repeat(5000) })).toEqual([400, 'invalid_request']);
  expect(h.withTenant).not.toHaveBeenCalled();
});
