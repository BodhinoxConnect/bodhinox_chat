// v1.2-c: the CRM webhook events are refused and not offered while WEBHOOK_CRM_EVENTS_ENABLED is off.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', inserted: [] as Record<string, unknown>[] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({
    userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's',
  }),
}));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      const row = () => (table === 'webhook_endpoints' ? { id: 'w1', created_at: 'now', ...h.inserted.at(-1) } : { id: 'acct', name: 'Acme' });
      Object.assign(b, {
        select: () => b,
        eq: () => b,
        insert: (values: Record<string, unknown>) => { h.inserted.push(values); return b; },
        order: async () => ({ data: [], error: null }),
        single: async () => ({ data: row(), error: null }),
        maybeSingle: async () => ({ data: row(), error: null }),
      });
      return b;
    },
  }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/billing/feature-gate', async (original) => ({ ...(await original<object>()), requirePlanFeature: async () => undefined }));
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (value: string) => `enc:${value}` }));

vi.mock('@/lib/webhooks/manage', async (original) => ({ ...(await original<object>()),
  webhookDeliveryStats: async () => ({ w1: { delivered: 3, total: 4 } }) }));

import { GET, POST } from './route';

const post = () => POST(new Request('http://x/api/account/webhooks', {
  method: 'POST', body: JSON.stringify({ url: 'https://hooks.example.com/x', events: ['contact.created'] }),
}));

beforeEach(() => { h.role = 'admin'; h.inserted.length = 0; });
afterEach(() => vi.unstubAllEnvs());

describe('/api/account/webhooks and the CRM events', () => {
  it.each([['', false], ['true', true]])('GET says whether they are on (%j)', async (value, on) => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', value);
    expect(await (await GET()).json()).toEqual({ webhooks: [], crm_events_enabled: on, source_events_enabled: false, api_logs_enabled: false });
  });

  it('GET says whether the Instagram comment event can be chosen (v3.2-d)', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ crm_events_enabled: false, source_events_enabled: true });
  });

  it('GET says whether the captured field event can be chosen only while it can (ca2-e)', async () => {
    vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true');
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    expect(await (await GET()).json()).not.toHaveProperty('voice_field_events_enabled');
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ voice_field_events_enabled: true });
  });

  it('GET carries the success rate for admins, only while API_LOGS_ENABLED is on (v1.3-o)', async () => {
    vi.stubEnv('API_LOGS_ENABLED', 'true');
    expect(await (await GET()).json()).toMatchObject({ api_logs_enabled: true, delivery_stats: { w1: { delivered: 3, total: 4 } } });
    h.role = 'agent';
    expect(await (await GET()).json()).not.toHaveProperty('delivery_stats');
  });

  it('POST answers 400 while off and 201 while on', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    expect((await post()).status).toBe(400);
    expect(h.inserted).toEqual([]);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    expect((await post()).status).toBe(201);
    expect(h.inserted[0].events).toEqual(['contact.created']);
  });

  it('POST still needs an admin', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    h.role = 'agent';
    expect((await post()).status).toBe(403);
    expect(h.inserted).toEqual([]);
  });
});
