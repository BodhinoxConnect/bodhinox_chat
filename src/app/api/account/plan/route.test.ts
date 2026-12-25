// GET /api/account/plan with the V1.2 website chat switch: while WEBCHAT_ENABLED is off the body has
// exactly the keys it had before V1.2 (no web_chat, no web_widgets anywhere); on, they are included.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEATURES, LIMITS } from '@/lib/billing/entitlements-catalogue';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ voice: true }));

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: async () => ({ db: {}, userId: USER, accountId: ACCOUNT, role: 'viewer', account: { id: ACCOUNT, name: 'Acme' } }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ tx: true }) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()),
  getEntitlements: async () => ({
    planId: 'pro', planName: 'Growth', versionId: null, version: null,
    features: Object.fromEntries(FEATURES.map((f) => [f, f !== 'voice_agent' || h.voice])),
    limits: Object.fromEntries(LIMITS.map((k) => [k, k === 'voice_minutes_included' ? 0 : null])),
    overridden: { features: ['web_chat', 'web_chat_unbranded', 'voice_agent'], limits: ['web_widgets', 'seats', 'voice_lines', 'voice_minutes_included'] },
  }),
}));
vi.mock('@/lib/billing/usage', async (original) => ({
  ...(await original<typeof import('@/lib/billing/usage')>()),
  currentUsage: async () => Object.fromEntries(LIMITS.map((k) => [k, 1])),
  aiCreditState: async () => ({ usedQuarters: 0, packQuarters: 0 }),
}));

import { GET } from './route';

beforeEach(() => { vi.stubEnv('WEBCHAT_ENABLED', ''); vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', ''); vi.stubEnv('LINK_PAGE_V2_ENABLED', '');
  vi.stubEnv('VOICE_AGENT_ENABLED', ''); h.voice = true; });
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/account/plan', () => {
  it('leaves every switched key out while every switch is off', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.json();
    expect(Object.keys(body.features)).toEqual(FEATURES.filter((f) => !f.startsWith('web_chat') && f !== 'shop_unbranded' && !f.startsWith('link_page') && f !== 'voice_agent'));
    expect(Object.keys(body.limits)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && !k.startsWith('voice_')));
    expect(Object.keys(body.usage)).toEqual(LIMITS.filter((k) => k !== 'web_widgets' && !k.startsWith('voice_')));
    expect(body.overridden).toEqual({ features: [], limits: ['seats'] });
    expect(JSON.stringify(body)).not.toMatch(/web_chat|web_widgets|shop_unbranded|link_page|voice_/);
  });

  it('includes them while WEBCHAT_ENABLED is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    const body = await (await GET()).json();
    expect(body.features.web_chat).toBe(true);
    expect(body.features.web_chat_unbranded).toBe(true);
    expect(body.limits).toHaveProperty('web_widgets', null);
    expect(body.usage.web_widgets).toBe(1);
    expect(body.features).not.toHaveProperty('link_page_plus');
    expect(body.features).not.toHaveProperty('link_page');
  });

  it('includes link_page_plus and link_page only while LINK_PAGE_V2_ENABLED is on', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    const body = await (await GET()).json();
    expect(body.features).toHaveProperty('link_page_plus');
    expect(body.features).toHaveProperty('link_page');
  });

  it('includes the AI calling keys only while VOICE_AGENT_ENABLED is on, and its limits only with the feature', async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    const on = await (await GET()).json();
    expect(on.features.voice_agent).toBe(true);
    expect(on.usage).toMatchObject({ voice_lines: 1, voice_minutes_included: 1 });
    expect(on.overridden.limits).toEqual(['seats', 'voice_lines', 'voice_minutes_included']);
    h.voice = false;
    const without = await (await GET()).json();
    expect(without.features.voice_agent).toBe(false);
    // No "Unlimited" lines or minutes for a workspace that cannot use AI calling.
    expect(JSON.stringify([without.limits, without.usage, without.overridden.limits])).not.toContain('voice_');
  });
});
