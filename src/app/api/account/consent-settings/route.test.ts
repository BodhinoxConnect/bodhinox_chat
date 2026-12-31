// GET/PUT /api/account/consent-settings (v1.1-h): off with the switch before the session is read, every member
// reads as themselves, only admins and owners save, bodies are validated, saving is rate limited. Real RLS and
// sessions: consent-settings.integration.test.ts and stage5-consent-pause-routes.integration.test.ts.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', session: vi.fn(), load: vi.fn(), save: vi.fn(), mutation: vi.fn(), resolve: vi.fn(), limit: vi.fn(), plan: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session, resolveSession: h.resolve, resolveEnrollmentSession: async () => null, assertMutation: h.mutation,
}));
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
vi.mock('@/lib/contacts/consent-settings', async (original) => ({
  ...(await original<typeof import('@/lib/contacts/consent-settings')>()),
  loadWhatsAppConsentSettings: h.load,
  saveWhatsAppConsentSettings: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: (_tenant: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({ ...(await original<typeof import('@/lib/billing/entitlements')>()), getEntitlements: h.plan }));

import { GET, PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';
import { DEFAULT_WHATSAPP_CONSENT_SETTINGS } from '@/lib/contacts/consent-settings';

const put = (body: unknown) => PUT(new Request('http://x/api/account/consent-settings', { method: 'PUT', body: JSON.stringify(body) }));
const tenant = (role: string) => ({ accountId: ACCOUNT, userId: USER, role });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.load.mockResolvedValue({ ...DEFAULT_WHATSAPP_CONSENT_SETTINGS });
  h.save.mockImplementation(async (_tenant: unknown, value: unknown) => value);
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.limit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/account/consent-settings', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', value);
    expect((await GET()).status).toBe(404);
    expect((await put({})).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'agent', 'admin'])('lets a %s read the defaults as themselves', async (role) => {
    h.role = role;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toMatchObject({
      settings: DEFAULT_WHATSAPP_CONSENT_SETTINGS, built_in: { opt_out: expect.arrayContaining(['STOP']), opt_in: expect.arrayContaining(['START']) },
      limits: { keywords: 20, keyword_chars: 50, reply_chars: 1000, label_chars: 20 }, default_label: 'Resubscribe', channels: { instagram: true, messenger: false },
    });
    expect(h.load).toHaveBeenCalledWith(tenant(role));
  });

  it('offers Messenger only when it is set up on the server and in the plan of the workspace', async () => {
    const messenger = async () => (await (await GET()).json()).channels.messenger;
    h.plan.mockResolvedValue({ features: { messenger: true } });
    expect(await messenger()).toBe(false);
    expect(h.plan).not.toHaveBeenCalled();
    for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only', META_APP_ID: '123', META_APP_SECRET: 'test-only',
      MESSENGER_LOGIN_CONFIG_ID: '456', APP_URL: 'https://app.example.test' })) vi.stubEnv(key, value);
    expect(await messenger()).toBe(true);
    expect(h.plan).toHaveBeenCalledWith({}, ACCOUNT);
    h.plan.mockResolvedValue({ features: {} });
    expect(await messenger()).toBe(false);
  });

  it.each(['agent', 'viewer'])('refuses a save by a %s', async (role) => {
    h.role = role;
    expect((await put({ opt_out_keywords: ['basta'] })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves the parsed settings as the admin', async () => {
    const res = await put({ opt_out_keywords: [' Basta '], opt_out_reply: 'Done.', resubscribe_button: true, all_channels: true });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    // The choices this body does not name (S10b) reach the save as undefined: it keeps the stored ones.
    const saved = { ...DEFAULT_WHATSAPP_CONSENT_SETTINGS, marketing_enabled: undefined, api_opt_out_enabled: undefined, opt_out_keywords: ['basta'], opt_out_reply: 'Done.', resubscribe_button: true, all_channels: true };
    expect((await res.json()).settings).toEqual(saved);
    expect(h.save).toHaveBeenCalledWith(tenant('admin'), saved);
  });

  it.each([
    [{ opt_in_keywords: ['stop'] }, 'invalid_keywords'],
    [{ opt_in_reply: 'x'.repeat(1001) }, 'invalid_reply'],
    [{ resubscribe_button: true }, 'invalid_button'],
  ])('refuses %j with %s and saves nothing', async (body, code) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('limits how often a member can save', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 10, remaining: 0, reset: Date.now() + 1000 });
    expect((await put({})).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('sits behind the proxy’s CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/account/consent-settings', {
      method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}',
    }));
    expect(response.status).toBe(403);
  });
});
