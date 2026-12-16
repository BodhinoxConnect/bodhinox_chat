import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveCalls: 0, hit: true, feature: true, uploads: false as boolean | null, prechat: {} as unknown, hours: null as unknown }));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: async () => {
      h.resolveCalls += 1;
      return h.hit ? [{ account_id: '11111111-1111-4111-8111-111111111111', widget_id: '22222222-2222-4222-8222-222222222222' }] : [];
    },
  }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [{ allowed_domains: ['shop.example.com'], visitor_uploads: h.uploads, prechat_form: h.prechat }] }),
}));
vi.mock('@/lib/billing/entitlements', async () => {
  class PlanLimitError extends Error {}
  return { PlanLimitError, requireFeature: async () => { if (!h.feature) throw new PlanLimitError('plan'); } };
});
vi.mock('@/lib/billing/suspension', () => ({ requireSendingAllowed: async () => undefined }));
vi.mock('@/lib/inbox/inbox-settings', () => ({
  readInboxSettings: async () => ({ timezone: 'UTC', working_hours: h.hours ?? {} }),
}));

import { offForm, publicPrechat } from './prechat';
import { clearWidgetGateCache, corsOrigin, forgetWidgetGate, publicConfig, widgetGate } from './public-config';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';

beforeEach(() => {
  clearWidgetGateCache();
  h.resolveCalls = 0;
  h.hit = true;
  h.feature = true;
  h.hours = null;
});

describe('website chat public config', () => {
  it('returns the fixed fields plus uploads (v1.2-w3), away and the launcher labels (v1.2-w4)', () => {
    expect(publicConfig(KEY, { away: false, visitorUploads: false })).toEqual({ key: KEY, max_message_length: 4000, poll: { open_ms: 3000, closed_ms: 20000 },
      uploads: { enabled: false, max_bytes: 5242880, types: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'] },
      away: false, labels: { open: 'Open chat', close: 'Close chat', unread: 'Open chat, {count} unread', title: 'Chat with us' } });
    expect(publicConfig(KEY, { away: true, visitorUploads: false }).away).toBe(true);
  });

  it('[v1.2-w4] gate.away is false without working hours and true outside configured hours', async () => {
    expect((await widgetGate(KEY, 1))?.away).toBe(false);
    clearWidgetGateCache();
    // Open only one minute a week, on Sunday 00:00-00:01 UTC: practically always away.
    h.hours = { sun: [{ start: '00:00', end: '00:01' }] };
    const now = new Date();
    const away = await widgetGate(KEY, now.getTime());
    const openNow = now.getUTCDay() === 0 && now.getUTCHours() === 0 && now.getUTCMinutes() === 0;
    expect(away?.away).toBe(!openNow);
  });

  it('v1.2-w3: carries uploads only from the gate (enabled only when the widget allows them)', async () => {
    const types = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'];
    expect(publicConfig(KEY, { away: false, visitorUploads: false })).toHaveProperty('uploads', { enabled: false, max_bytes: 5242880, types });
    expect(publicConfig(KEY, { away: false, visitorUploads: true }).uploads).toEqual({ enabled: true, max_bytes: 5242880, types });
    h.uploads = true;
    expect((await widgetGate(KEY))?.visitorUploads).toBe(true);
    clearWidgetGateCache();
    h.uploads = null;
    expect((await widgetGate(KEY))?.visitorUploads).toBe(false);
    h.uploads = false;
  });

  it('caches the gate for 15 s per key, misses too, and clearWidgetGateCache resets it', async () => {
    const now = 1_000_000;
    const gate = await widgetGate(KEY, now);
    expect(gate).toEqual({ accountId: '11111111-1111-4111-8111-111111111111', widgetId: '22222222-2222-4222-8222-222222222222',
      allowedDomains: ['shop.example.com'], visitorUploads: false, away: false, prechat: publicPrechat(offForm()) });
    await widgetGate(KEY, now + 14_999);
    expect(h.resolveCalls).toBe(1);
    await widgetGate(KEY, now + 15_000);
    expect(h.resolveCalls).toBe(2);
    clearWidgetGateCache();
    h.hit = false;
    expect(await widgetGate(KEY, now)).toBeNull();
    expect(await widgetGate(KEY, now + 1)).toBeNull();
    expect(h.resolveCalls).toBe(3);
  });

  it('refuses a malformed key without a lookup, and a workspace without the feature', async () => {
    expect(await widgetGate('wk_short')).toBeNull();
    expect(h.resolveCalls).toBe(0);
    h.feature = false;
    expect(await widgetGate(KEY)).toBeNull();
  });

  it('answers CORS only for an Origin on the allowed domains', () => {
    const req = (origin?: string) => new Request('https://app.test/x', { headers: origin ? { origin } : {} });
    expect(corsOrigin(req('https://shop.example.com'), ['shop.example.com'])).toBe('https://shop.example.com');
    expect(corsOrigin(req('https://evil.test'), ['shop.example.com'])).toBeNull();
    // frame-ancestors covers default ports only, so another port gets no launcher either.
    expect(corsOrigin(req('https://shop.example.com:8443'), ['shop.example.com'])).toBeNull();
    expect(corsOrigin(req('https://shop.example.com'), [])).toBeNull();
    expect(corsOrigin(req('null'), ['shop.example.com'])).toBeNull();
    expect(corsOrigin(req(), ['shop.example.com'])).toBeNull();
  });
});

it('[v1.2-w5] the gate carries the public form only, GET config does not, and forgetWidgetGate drops one key', async () => {
  const field_id = '77777777-7777-4777-8777-777777777777';
  h.prechat = { mode: 'before', questions: [{ id: 'q1', label: 'Which?', field_id, required: true }] };
  const gate = await widgetGate(KEY, 1);
  expect(gate?.prechat).toMatchObject({ mode: 'before', questions: [{ id: 'q1', label: 'Which?', required: true }] });
  expect(JSON.stringify(gate)).not.toContain(field_id);
  expect(JSON.stringify(publicConfig(KEY, gate!))).not.toContain('prechat');
  h.prechat = { mode: 'nonsense' };
  expect((await widgetGate(KEY, 2))?.prechat.mode).toBe('before');
  forgetWidgetGate(KEY);
  expect((await widgetGate(KEY, 3))?.prechat.mode).toBe('off');
  h.prechat = {};
});
