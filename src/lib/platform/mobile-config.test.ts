// What the phone app may show: every name is always answered, each server switch, the plan, the role
// and a restricted permission each turn a feature off, and the answer holds booleans only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEATURES, type Feature } from '@/lib/billing/entitlements-catalogue';
import type { AccountRole } from '@/lib/auth/roles';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({
  lacking: [] as string[], restrictions: [] as { role: string; permission: string }[],
  demo: false, config: null as Record<string, unknown> | null, settings: {} as Record<string, boolean>,
}));

vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async (query: TemplateStringsArray | { sql: string }) =>
    ('sql' in query ? (h.config ? [h.config] : []) : [{ is_demo: h.demo }]) }),
}));
vi.mock('@/lib/billing/entitlements', () => ({
  getEntitlements: async () => ({ features: Object.fromEntries(FEATURES.map((f) => [f, !h.lacking.includes(f)])) }),
}));
vi.mock('@/lib/auth/permissions', async (original) => ({
  ...(await original<typeof import('@/lib/auth/permissions')>()), listRestrictions: async () => h.restrictions,
}));
vi.mock('@/lib/ai/settings', () => ({ readAiSettings: async () => h.settings }));
// The platform's own AI key exists; keyConfigured itself stays real.
vi.mock('@/lib/platform/ai', () => ({ platformAiRuntime: async () => ({ provider: 'openai', apiKey: 'platform-test-key' }) }));

import { MOBILE_FEATURES, mobileConfig, mobileMinVersion, type MobileFeature } from './mobile-config';

/** Every switch the table reads, with the names each one turns off alone. */
const SWITCHES: [Record<string, string>, MobileFeature[]][] = [
  [{ META_ADS_ENABLED: 'true' }, ['ads', 'ad_leads', 'ad_request_key', 'handoff_meta_ads']],
  [{ META_ADS_LOGIN_CONFIG_ID: 'login-test' }, ['ads', 'ad_leads', 'ad_request_key', 'handoff_meta_ads']],
  [{ META_ADS_MANAGE_ENABLED: 'true' }, ['ad_request_key']],
  [{ MOBILE_HANDOFF_ENABLED: 'true' }, ['handoff_meta_ads', 'handoff_whatsapp_signup', 'handoff_integration']],
  [{ SHOPIFY_API_KEY: 'key' }, ['handoff_integration']],
  [{ SHOPIFY_API_SECRET: 'test-only-secret' }, ['handoff_integration']],
  [{ NEXT_PUBLIC_META_APP_ID: '1234' }, ['handoff_whatsapp_signup']],
  [{ NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID: '5678' }, ['handoff_whatsapp_signup']],
  [{ META_APP_SECRET: 'test-only-secret' }, ['ads', 'ad_leads', 'ad_request_key', 'handoff_meta_ads', 'handoff_whatsapp_signup']],
  [{ KHAGA_SUPPORT_ENABLED: 'true' }, ['assistant', 'support', 'feedback']],
  [{ WHATSAPP_CONSENT_SETTINGS_ENABLED: 'true' }, ['opt_ins']],
  [{ CHAT_SOURCE_TRACKING_ENABLED: 'true' }, ['chat_links']],
  [{ IP_ALLOWLIST_ENABLED: 'true' }, ['allowed_addresses']],
  [{ RATE_LIMIT_REAL_IP_ENABLED: 'true' }, ['allowed_addresses']],
  [{ WHATSAPP_SPAM_PROTECTION_ENABLED: 'true' }, ['spam']],
  [{ WHATSAPP_BLOCK_USERS_ENABLED: 'true' }, ['whatsapp_block']],
  [{ HIDE_MESSAGE_ENABLED: 'true' }, ['hide_message']],
  [{ VOICE_TRANSCRIPTS_ENABLED: 'true' }, ['transcripts']],
  [{ INBOX_COLLISION_ENABLED: 'true' }, ['collision']],
  [{ AI_REWRITE_ENABLED: 'true' }, ['ai_rewrite']],
  [{ AI_MEMBER_IMAGES_ENABLED: 'true' }, ['create_image']],
  [{ TOKEN_SIGNUP_ENABLED: 'true' }, ['sign_up']],
  [{ KEYED_SENDS_ENABLED: 'true' }, ['keyed_schedule', 'keyed_sends']],
  [{ PHONE_PUSH_ENABLED: 'true' }, ['push']],
  // A picture has to be kept somewhere.
  [{ S3_BUCKET: 'bucket-test' }, ['create_image']],
  [{ CONTACT_BULK_CONSENT_ENABLED: 'true' }, ['bulk_consent']],
  [{ QUICK_REPLY_MEDIA_ENABLED: 'true' }, ['quick_reply_media']],
];
/** Names this server cannot do yet: false whatever is set. */
const NOT_YET: MobileFeature[] = [
  'display_name', 'usage_by_day', 'badge_apply',
  'support_actions', 'google_sign_in'];

async function off(role: AccountRole = 'owner'): Promise<string[]> {
  const { features } = await mobileConfig({ accountId: ACCOUNT, userId: USER, role });
  return MOBILE_FEATURES.filter((name) => !features[name] && !NOT_YET.includes(name)).sort();
}

beforeEach(() => {
  h.lacking = [];
  h.demo = false;
  h.restrictions = [];
  h.config = { provider: 'openai', key_mode: 'own', is_active: true, has_key: true };
  h.settings = { summaries_enabled: true, suggestions_enabled: true, translation_enabled: true, rewrite_enabled: true };
  for (const [env] of SWITCHES) for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubEnv('META_APP_ID', 'app-test');
  vi.stubEnv('META_APP_SECRET_PRIMARY', '');
  for (const name of ['S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'storage-test');
  vi.stubEnv('AI_ENABLED', '');
  vi.stubEnv('KHAGA_SUPPORT_ACCOUNTS', '');
  vi.stubEnv('MOBILE_MIN_VERSION', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('mobileConfig', () => {
  it('answers every name the app reads, as plain booleans', async () => {
    const body = await mobileConfig({ accountId: ACCOUNT, userId: USER, role: 'owner' });
    expect(Object.keys(body)).toEqual(['min_version', 'features']);
    expect(Object.keys(body.features).sort()).toEqual([
      'whatsapp_number', 'notifications', 'saved_replies', 'labels', 'segments', 'lists', 'import_contacts', 'profile', 'devices', 'two_step', 'needs_review',
      'campaigns', 'templates', 'analytics', 'team', 'tags', 'attributes', 'chat_settings', 'campaign_settings', 'opt_ins', 'chat_links', 'plan_usage',
      'billing_details', 'allowed_addresses', 'sign_up',
      'automations', 'ai_agent', 'assistant', 'create_image', 'payments', 'ads', 'ad_leads', 'integrations', 'connect_number', 'support', 'feedback', 'language',
      'spam', 'whatsapp_block', 'hide_message', 'transcripts', 'collision', 'ai_rewrite', 'ai_assist', 'keyed_sends', 'keyed_schedule', 'ad_request_key', 'push', 'handoff_meta_ads', 'handoff_whatsapp_signup', 'handoff_integration', 'contact_source', 'bulk_consent', 'import_history', 'quick_reply_media', ...NOT_YET,
    ].sort());
    expect(Object.values(body.features).every((v) => typeof v === 'boolean')).toBe(true);
    expect(NOT_YET.filter((name) => body.features[name])).toEqual([]);
    expect(await off()).toEqual([]);
  });

  it.each(SWITCHES)('%j switched off turns off only its own names', async (env, names) => {
    for (const key of Object.keys(env)) vi.stubEnv(key, '');
    expect(await off()).toEqual([...names].sort());
  });

  it('hides all AI while AI is off on the server, and help chat for a workspace not on its list', async () => {
    vi.stubEnv('AI_ENABLED', 'false');
    vi.stubEnv('KHAGA_SUPPORT_ACCOUNTS', USER);
    expect(await off()).toEqual(['ai_agent', 'ai_assist', 'ai_rewrite', 'assistant', 'create_image', 'feedback', 'support']);
  });

  it.each<[Feature, MobileFeature[]]>([
    // Campaigns, ads and the AI agent can still be read (and a campaign cancelled) without the feature; new ads need it.
    ['broadcasts', []], ['meta_ads', ['ad_request_key', 'handoff_meta_ads']], ['ai_assistant', ['ai_assist', 'ai_rewrite', 'create_image']],
  ])('a plan without %s turns off only what does nothing without it', async (feature, names) => {
    h.lacking = [feature];
    expect(await off()).toEqual(names);
  });

  it('follows the member\'s role', async () => {
    const adminOnly = ['ad_request_key', 'billing_details', 'campaign_settings', 'connect_number', 'handoff_integration', 'handoff_meta_ads', 'handoff_whatsapp_signup', 'needs_review'];
    const agentOnly = ['ai_assist', 'ai_rewrite', 'bulk_consent', 'chat_links', 'create_image', 'hide_message', 'import_contacts', 'keyed_schedule', 'keyed_sends', 'payments', 'whatsapp_block'];
    expect(await off('admin')).toEqual(['allowed_addresses']);
    expect(await off('agent')).toEqual([...adminOnly, 'allowed_addresses'].sort());
    expect(await off('viewer')).toEqual([...adminOnly, ...agentOnly, 'allowed_addresses'].sort());
  });

  it('judges sending with a request id by the custom role\'s level in chats', async () => {
    const keyed = async (access: Record<string, 'viewer' | 'agent' | 'admin' | 'none'>) => {
      const { features } = await mobileConfig({ accountId: ACCOUNT, userId: USER, role: 'viewer',
        customRole: { id: 'r', name: 'R', baseRole: 'admin', access, restricted: [] } });
      return [features.keyed_sends, features.keyed_schedule];
    };
    expect(await keyed({ chats: 'agent' })).toEqual([true, true]);
    for (const level of ['viewer', 'none'] as const) expect(await keyed({ chats: level, channels: 'admin' })).toEqual([false, false]);
  });

  it('judges making an ad by the custom role\'s level in ads', async () => {
    const adKey = async (access: Record<string, 'none' | 'agent' | 'admin'>) => (await mobileConfig({ accountId: ACCOUNT, userId: USER, role: 'viewer',
      customRole: { id: 'r', name: 'R', baseRole: 'admin', access, restricted: [] } })).features.ad_request_key;
    expect(await adKey({ ads: 'admin', chats: 'none' })).toBe(true);
    for (const access of [{}, { ads: 'none' }, { ads: 'agent', chats: 'admin' }] as Parameters<typeof adKey>[0][]) expect(await adKey(access)).toBe(false);
  });

  it('the practice workspace never connects anything', async () => {
    h.demo = true;
    expect((await off()).sort()).toEqual(['handoff_integration', 'handoff_meta_ads', 'handoff_whatsapp_signup']);
  });

  it('judges a hand-off by the custom role\'s level for what is connected', async () => {
    const handoffs = async (access: Record<string, 'none' | 'agent' | 'admin'>) => {
      const { features } = await mobileConfig({ accountId: ACCOUNT, userId: USER, role: 'viewer',
        customRole: { id: 'r', name: 'R', baseRole: 'admin', access, restricted: [] } });
      return MOBILE_FEATURES.filter((name) => name.startsWith('handoff_') && features[name]);
    };
    expect(await handoffs({})).toEqual([]);
    expect(await handoffs({ ads: 'admin', channels: 'none' })).toEqual(['handoff_meta_ads']);
    expect(await handoffs({ ads: 'agent', channels: 'admin' })).toEqual(['handoff_whatsapp_signup']);
    // Any one integration is enough, each by what its own route needs.
    const integration = ['handoff_integration'];
    expect(await handoffs({ shop: 'admin' })).toEqual(integration);
    expect(await handoffs({ settings: 'admin', contacts: 'admin', appointments: 'admin' })).toEqual([]);
    vi.stubEnv('SHOPIFY_API_KEY', '');
    for (const [key, value] of Object.entries({ ZOOM_ENABLED: 'true', ZOOM_CLIENT_ID: 'id', ZOOM_CLIENT_SECRET: 's', ZOOM_WEBHOOK_SECRET_TOKEN: 't' })) vi.stubEnv(key, value);
    expect(await handoffs({ appointments: 'admin' })).toEqual(integration);
    h.restrictions = [{ role: 'admin', permission: 'integrations.meetings' }];
    expect(await handoffs({ appointments: 'admin' })).toEqual([]);
    h.restrictions = [];
    h.lacking = ['online_meetings'];
    expect(await handoffs({ appointments: 'admin' })).toEqual([]);
    for (const [key, value] of Object.entries({ APP_URL: 'https://app.example.test', GOOGLE_SHEETS_ENABLED: 'true', GOOGLE_SHEETS_CLIENT_ID: 'id', GOOGLE_SHEETS_CLIENT_SECRET: 's' })) vi.stubEnv(key, value);
    expect(await handoffs({ settings: 'admin', contacts: 'admin' })).toEqual(integration);
    expect(await handoffs({ settings: 'admin', contacts: 'agent' })).toEqual([]);
    expect(await handoffs({ settings: 'agent', contacts: 'admin' })).toEqual([]);
  });

  it('follows a permission taken away from the role, and only that role', async () => {
    h.restrictions = [{ role: 'agent', permission: 'ai.assist' }];
    expect(await off('agent')).toEqual(expect.arrayContaining(['ai_assist', 'ai_rewrite', 'create_image']));
    expect(await off('admin')).toEqual(['allowed_addresses']);
  });

  it('hides billing details from an admin without the billing permission, never from the owner', async () => {
    h.restrictions = [{ role: 'admin', permission: 'settings.billing' }];
    expect(await off('admin')).toEqual(['allowed_addresses', 'billing_details']);
    expect(await off('owner')).toEqual([]);
  });

  it('create_image needs the workspace\'s own key at a provider that makes pictures', async () => {
    h.config = { provider: 'openai', key_mode: 'managed', is_active: true, has_key: false };
    // The platform's own key runs the text helpers, never pictures.
    expect(await off()).toEqual(['create_image']);
    h.config = { provider: 'anthropic', key_mode: 'own', is_active: true, has_key: true };
    expect(await off()).toEqual(['create_image']);
  });

  it('hides the AI helpers without an active setup, a key or the workspace switches', async () => {
    const helpers = ['ai_assist', 'ai_rewrite', 'create_image'];
    for (const config of [null, { ...h.config, is_active: false }, { ...h.config, has_key: false }]) {
      h.config = config;
      expect(await off()).toEqual(helpers);
    }
    h.config = { provider: 'openai', key_mode: 'own', is_active: true, has_key: true };
    h.settings = {};
    expect(await off()).toEqual(['ai_assist', 'ai_rewrite']);
    h.settings = { translation_enabled: true };
    expect(await off()).toEqual(['ai_rewrite']);
  });
});

it('mobileMinVersion takes x.y.z only; anything else is no minimum', () => {
  expect(mobileMinVersion({ MOBILE_MIN_VERSION: ' 1.12.0 ' })).toBe('1.12.0');
  for (const value of [undefined, '', '1.2', 'v1.2.3', '1.2.3-beta', 'latest']) expect(mobileMinVersion({ MOBILE_MIN_VERSION: value })).toBe('');
});
