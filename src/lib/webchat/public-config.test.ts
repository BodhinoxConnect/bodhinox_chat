import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveCalls: 0, hit: true, feature: true, unbranded: false, entitlementReads: 0, appearance: {} as unknown, display: {} as unknown, uploads: false as boolean | null, prechat: {} as unknown, hours: null as unknown,
  ai: { ai_replies: null, ai_display_name: null, ai_avatar: null } as Record<string, unknown>, ruleLoads: 0 }));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: async () => {
      h.resolveCalls += 1;
      return h.hit ? [{ account_id: '11111111-1111-4111-8111-111111111111', widget_id: '22222222-2222-4222-8222-222222222222' }] : [];
    },
  }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [{ allowed_domains: ['shop.example.com'], visitor_uploads: h.uploads, prechat_form: h.prechat, appearance: h.appearance, display_rules: h.display, ...h.ai }] }),
}));
vi.mock('@/lib/billing/entitlements', async () => {
  class PlanLimitError extends Error {}
  return {
    PlanLimitError,
    getEntitlements: async () => { h.entitlementReads += 1; return { features: { web_chat: h.feature, web_chat_unbranded: h.unbranded } }; },
    assertFeature: (e: { features: Record<string, boolean> }, name: string) => { if (!e.features[name]) throw new PlanLimitError('plan'); },
  };
});
vi.mock('./agent-rules-store', () => ({
  loadAgentRulesTx: async () => { h.ruleLoads += 1; return [{ pattern: '/pricing*', agent_id: null, greeting: 'Hi', starters: [] }]; },
}));
const popups = vi.hoisted(() => ({ has: vi.fn(async () => true) }));
vi.mock('./popup-codes', () => ({ widgetHasPopups: popups.has }));
vi.mock('@/lib/billing/suspension', () => ({ requireSendingAllowed: async () => undefined }));
vi.mock('@/lib/inbox/inbox-settings', () => ({
  readInboxSettings: async () => ({ timezone: 'UTC', working_hours: h.hours ?? {} }),
}));

import { offForm, publicPrechat } from './prechat';
import { DEFAULT_APPEARANCE } from './appearance';
import { DEFAULT_DISPLAY_RULES } from './display-rules';
import { clearWidgetGateCache, corsOrigin, forgetWidgetGate, publicConfig, widgetGate } from './public-config';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const plain = { away: false, visitorUploads: false, appearance: DEFAULT_APPEARANCE, unbranded: false, displayRules: DEFAULT_DISPLAY_RULES };
const display = { pages: { mode: 'all', patterns: [] }, devices: 'all', side: 'right', x: 20, y: 20, launcher: 'show',
  auto: { seconds: null, scroll: null }, teaser: null, off_hours: false };

beforeEach(() => {
  clearWidgetGateCache();
  h.resolveCalls = 0;
  h.hit = true;
  h.feature = true;
  h.hours = null;
  h.unbranded = false;
  h.entitlementReads = 0;
  h.appearance = {};
});

describe('website chat public config', () => {
  it('[v2.2-f] says popups only with the switch on and a pop-up to show; else the body has no such key', async () => {
    const before = await publicConfig(KEY, plain, null);
    expect(before).not.toHaveProperty('popups');
    expect(await publicConfig(KEY, { ...plain, hasPopups: false }, null)).toEqual(before);
    expect(await publicConfig(KEY, { ...plain, hasPopups: true }, null)).toEqual({ ...before, popups: true });
  });

  it('[v2.2-f] the gate reads the pop-ups only while the switch is on', async () => {
    popups.has.mockClear();
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect((await widgetGate(KEY))?.hasPopups ?? false).toBe(false);
    expect(popups.has).not.toHaveBeenCalled();
    clearWidgetGateCache();
    vi.stubEnv('WEBCHAT_POPUPS_ENABLED', 'true');
    expect((await widgetGate(KEY))?.hasPopups).toBe(true);
    vi.unstubAllEnvs();
  });

  it('returns the fixed fields plus uploads (v1.2-w3), away, the launcher labels (v1.2-w4) and its look (v1.2-w6)', async () => {
    expect(await publicConfig(KEY, plain, null)).toEqual({ key: KEY, max_message_length: 4000, poll: { open_ms: 3000, closed_ms: 20000 },
      uploads: { enabled: false, max_bytes: 5242880, types: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'] },
      away: false, labels: { open: 'Open chat', close: 'Close chat', unread: 'Open chat, {count} unread', title: 'Chat with us', dismiss: 'Dismiss message' },
      launcher: { color: null, on_color: null, icon: 'chat', image: null }, display });
    expect((await publicConfig(KEY, { ...plain, away: true }, null)).away).toBe(true);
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
    expect(await publicConfig(KEY, plain, null)).toHaveProperty('uploads', { enabled: false, max_bytes: 5242880, types });
    expect((await publicConfig(KEY, { ...plain, visitorUploads: true }, null)).uploads).toEqual({ enabled: true, max_bytes: 5242880, types });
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
      allowedDomains: ['shop.example.com'], visitorUploads: false, away: false, prechat: publicPrechat(offForm()),
      appearance: DEFAULT_APPEARANCE, unbranded: false, displayRules: DEFAULT_DISPLAY_RULES,
      aiReplies: false, aiName: null, aiAvatar: null, agentRules: [], hasPopups: false });
    expect(h.entitlementReads).toBe(1);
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
  expect(JSON.stringify(await publicConfig(KEY, gate!, null))).not.toContain('prechat');
  h.prechat = { mode: 'nonsense' };
  expect((await widgetGate(KEY, 2))?.prechat.mode).toBe('before');
  forgetWidgetGate(KEY);
  expect((await widgetGate(KEY, 3))?.prechat.mode).toBe('off');
  h.prechat = {};
});

it('[v1.2-w6] answers labels in the widget language, the owner header text and the launcher look, and nothing else of the appearance', async () => {
  const image = '99999999-9999-4999-8999-999999999999', avatar = '88888888-8888-4888-8888-888888888888';
  h.appearance = { color: '#FF0000', launcher_icon: 'help', launcher_image: image, avatar, texts: { es: { title: 'Hola {x}', away: 'Cerrado' } } };
  h.unbranded = true;
  const gate = (await widgetGate(KEY, 1))!;
  expect(gate).toMatchObject({ unbranded: true, appearance: { color: '#ff0000', launcher_icon: 'help' } });
  const es = await publicConfig(KEY, gate, 'es-MX,es;q=0.9,en;q=0.8');
  expect(es.labels).toEqual({ open: 'Abrir chat', close: 'Cerrar chat', unread: 'Abrir chat, {count} sin leer', title: 'Hola {x}', dismiss: 'Cerrar mensaje' });
  expect(es.launcher).toEqual({ color: '#ff0000', on_color: '#000000', icon: 'help', image: `/api/public/webchat/${KEY}/asset/${image}` });
  expect(JSON.stringify(es)).not.toMatch(/Cerrado|88888888/);
  expect((await publicConfig(KEY, gate, 'ko')).labels.open).toBe('채팅 열기');
  // A fixed language wins over the browser's.
  expect((await publicConfig(KEY, { ...gate, appearance: { ...gate.appearance, language: 'pt' } }, 'ko')).labels.title).toBe('Fale conosco');
});

it('[v1.2-w7] serves the display rules with the teaser in the visitor language, and off_hours only for the working hours schedule', async () => {
  h.display = { pages: { mode: 'only', patterns: ['/pricing'] }, teaser: { enabled: true, text: '', after_seconds: 3 }, schedule: 'working_hours' };
  const gate = (await widgetGate(KEY, 1))!;
  expect((await publicConfig(KEY, { ...gate, away: true }, 'es')).display).toEqual({ ...display, pages: { mode: 'only', patterns: ['/pricing'] },
    teaser: { text: '¿Tienes preguntas? Chatea con nosotros.', seconds: 3 }, off_hours: true });
  expect((await publicConfig(KEY, { ...gate, away: false }, 'es')).display.off_hours).toBe(false);
  expect((await publicConfig(KEY, { ...plain, away: true }, null)).display.off_hours).toBe(false);
  h.display = {};
});

it('[v1.5-j] loads the AI name, avatar and page rules only while WEBCHAT_AI_ENABLED and the widget\'s AI replies are on', async () => {
  const avatar = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  h.ai = { ai_replies: true, ai_display_name: '  Maya  ', ai_avatar: avatar };
  h.ruleLoads = 0;
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('WEBCHAT_AI_ENABLED', '');
  expect(await widgetGate(KEY)).toMatchObject({ aiReplies: false, aiName: null, aiAvatar: null, agentRules: [], hasPopups: false });
  expect(h.ruleLoads).toBe(0);
  clearWidgetGateCache();
  vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
  expect(await widgetGate(KEY)).toMatchObject({ aiReplies: true, aiName: 'Maya', aiAvatar: avatar.toLowerCase(),
    agentRules: [{ pattern: '/pricing*', agent_id: null, greeting: 'Hi', starters: [] }] });
  expect(h.ruleLoads).toBe(1);
  clearWidgetGateCache();
  h.ai = { ai_replies: true, ai_display_name: 'x'.repeat(41), ai_avatar: 'not-a-uuid' };
  expect(await widgetGate(KEY)).toMatchObject({ aiReplies: true, aiName: null, aiAvatar: null });
  clearWidgetGateCache();
  h.ai = { ai_replies: false, ai_display_name: 'Maya', ai_avatar: avatar };
  h.ruleLoads = 0;
  expect(await widgetGate(KEY)).toMatchObject({ aiReplies: false, aiName: null, aiAvatar: null, agentRules: [], hasPopups: false });
  expect(h.ruleLoads).toBe(0);
  h.ai = { ai_replies: null, ai_display_name: null, ai_avatar: null };
  vi.unstubAllEnvs();
});
