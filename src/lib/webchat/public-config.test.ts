import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveCalls: 0, hit: true, feature: true, uploads: false as boolean | null }));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: async () => {
      h.resolveCalls += 1;
      return h.hit ? [{ account_id: '11111111-1111-4111-8111-111111111111', widget_id: '22222222-2222-4222-8222-222222222222' }] : [];
    },
  }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [{ allowed_domains: ['shop.example.com'], visitor_uploads: h.uploads }] }),
}));
vi.mock('@/lib/billing/entitlements', async () => {
  class PlanLimitError extends Error {}
  return { PlanLimitError, requireFeature: async () => { if (!h.feature) throw new PlanLimitError('plan'); } };
});
vi.mock('@/lib/billing/suspension', () => ({ requireSendingAllowed: async () => undefined }));

import { clearWidgetGateCache, corsOrigin, publicConfig, widgetGate } from './public-config';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';

beforeEach(() => {
  clearWidgetGateCache();
  h.resolveCalls = 0;
  h.hit = true;
  h.feature = true;
});

describe('website chat public config', () => {
  it('returns exactly the three fixed fields', () => {
    expect(publicConfig(KEY)).toEqual({ key: KEY, max_message_length: 4000, poll: { open_ms: 3000, closed_ms: 20000 } });
  });

  it('v1.2-w3: carries uploads only from the gate (enabled only when the widget allows them)', async () => {
    const types = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'];
    expect(publicConfig(KEY, { visitorUploads: false })).toHaveProperty('uploads', { enabled: false, max_bytes: 5242880, types });
    expect(publicConfig(KEY)).not.toHaveProperty('uploads');
    expect((publicConfig(KEY, { visitorUploads: true }) as { uploads?: unknown }).uploads).toEqual({ enabled: true, max_bytes: 5242880, types });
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
      allowedDomains: ['shop.example.com'], visitorUploads: false });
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
    expect(corsOrigin(req('https://shop.example.com'), [])).toBeNull();
    expect(corsOrigin(req('null'), ['shop.example.com'])).toBeNull();
    expect(corsOrigin(req(), ['shop.example.com'])).toBeNull();
  });
});
