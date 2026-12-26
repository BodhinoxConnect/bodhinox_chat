// The analytics redesign's read routes: trends, attention, team and automations.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
  getEntitlements: async () => ({ features: { web_chat: h.webchatFeature } }),
}));
const h = vi.hoisted(() => ({ role: 'viewer', calls: [] as { fn: string; args: unknown[] }[], member: true as boolean,
  webchatFeature: true, widget: true, widgetQueries: 0, session: true }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) {
      const { UnauthorizedError } = await import('@/lib/auth/errors');
      throw new UnauthorizedError();
    }
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' };
  },
}));
// The check of the filter itself: usable-channels.integration.test.ts.
vi.mock('@/lib/analytics/usable-channels', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/usable-channels')>()), assertReportChannels: async () => {},
}));
vi.mock('@/lib/analytics/queries', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: async (_ctx: unknown, op: (tx: unknown, tz: string) => unknown) => op({
    $queryRaw: async (q: { sql: string }) => {
      if (!q.sql.includes('FROM web_widgets')) throw new Error('unexpected query');
      h.widgetQueries += 1;
      return [{ found: h.widget }];
    },
  }, 'UTC'),
}));
vi.mock('@/lib/analytics/insights', async (original) => {
  const actual = await original<typeof import('@/lib/analytics/insights')>();
  const fake = (fn: string, result: unknown) => async (...args: unknown[]) => {
    h.calls.push({ fn, args: args.slice(1) });
    return typeof result === 'function' ? (result as () => unknown)() : result;
  };
  return {
    ...actual,
    trendReport: fake('trend', { bucket: 'day', points: [{ key: 'a' }, { key: 'b' }] }),
    previousPoints: async (tx: unknown, ...args: unknown[]) => {
      h.calls.push({ fn: 'previous', args: [...args, tx] });
      return Array.from({ length: args[3] as number }, () => ({ key: '', newC: 0, resolved: 0 }));
    },
    messageTotals: fake('messages', { msgs: 1, failed: 0 }),
    attentionCounts: fake('attention', { unowned: 1 }),
    teamStats: fake('team', []),
    teamFirstReply: fake('teamFirstReply', 240),
    memberDetail: fake('member', () => (h.member ? { bucket: 'day' } : null)),
    automationStats: fake('automations', { top: [], byKind: { flow: 0, rule: 0, sequence: 0 }, total: 3 }),
  };
});

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET as TRENDS } from './trends/route';
import { GET as ATTENTION } from './attention/route';
import { GET as TEAM } from './team/route';
import { GET as AUTOMATIONS } from './automations/route';

const A = '11111111-1111-4111-8111-111111111111';
const M = '33333333-3333-4333-8333-333333333333';
const get = (route: (r: Request) => Promise<Response>, query: string) => route(new Request(`http://x/api/analytics/x?${query}`));

beforeEach(() => {
  Object.assign(h, { role: 'viewer', calls: [], member: true, webchatFeature: true, widget: true, widgetQueries: 0, session: true });
  __resetRateLimitForTests();
});

afterEach(() => vi.unstubAllEnvs());

describe('attention route and the failure report switch', () => {
  it('adds nothing while FAILURE_REPORT_ENABLED is off', async () => {
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('FAILURE_REPORT_ENABLED', value);
      __resetRateLimitForTests();
      const body = await (await get(ATTENTION, '')).json();
      expect(Object.keys(body).sort()).toEqual(['attention', 'range']);
      expect(body.attention).toEqual({ unowned: 1 });
    }
  });

  it('says the report exists when the switch is on', async () => {
    vi.stubEnv('FAILURE_REPORT_ENABLED', 'true');
    const body = await (await get(ATTENTION, '')).json();
    expect(body.failureReport).toBe(true);
    expect(body.attention).toEqual({ unowned: 1 });
  });
});

describe('attention route and the calling switch (v2.0-f)', () => {
  it('has no callReport key while WHATSAPP_CALLING_ENABLED is off, the same body as before', async () => {
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', value);
      vi.stubEnv('FAILURE_REPORT_ENABLED', '');
      __resetRateLimitForTests();
      const body = await (await get(ATTENTION, '')).json();
      expect(body).toEqual({ range: body.range, attention: { unowned: 1 } });
      expect('callReport' in body).toBe(false);
    }
  });

  it('says the Calls page exists when the switch is on, beside the failure report flag', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('FAILURE_REPORT_ENABLED', 'true');
    const body = await (await get(ATTENTION, '')).json();
    expect(body).toMatchObject({ callReport: true, failureReport: true, attention: { unowned: 1 } });
  });
});

describe('attention route and the website chat card (v1.2-w8)', () => {
  it('has no webchatReport key and runs no availability query while WEBCHAT_ENABLED is off', async () => {
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('WEBCHAT_ENABLED', value);
      const body = await (await get(ATTENTION, '')).json();
      expect(body).toEqual({ range: body.range, attention: { unowned: 1 } });
    }
    expect(h.widgetQueries).toBe(0);
  });

  it('needs the plan feature and a widget when the switch is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    h.webchatFeature = false;
    expect(await (await get(ATTENTION, '')).json()).not.toHaveProperty('webchatReport');
    Object.assign(h, { webchatFeature: true, widget: false });
    expect(await (await get(ATTENTION, '')).json()).not.toHaveProperty('webchatReport');
    h.widget = true;
    expect(await (await get(ATTENTION, '')).json()).toMatchObject({ webchatReport: true, attention: { unowned: 1 } });
  });
});

describe('analytics insight routes', () => {
  it('answer viewers with the workspace\'s figures and the range, never cached', async () => {
    const trends = await get(TRENDS, 'preset=7d&channel=whatsapp');
    expect(trends.status).toBe(200);
    expect(trends.headers.get('Cache-Control')).toBe('no-store');
    const body = await trends.json();
    expect(body.range.days).toBe(7);
    expect(body.previousRange.days).toBe(7);
    expect(h.calls.find((c) => c.fn === 'trend')?.args[0]).toBe(A);
    expect(h.calls.find((c) => c.fn === 'trend')?.args[2]).toEqual({ channel: 'whatsapp', whatsappConfigId: null });
    // One previous-period point per current point, for the same workspace and filters, on the tenant transaction.
    expect(body.previousTrend.points).toHaveLength(body.trend.points.length);
    const previous = h.calls.find((c) => c.fn === 'previous')!;
    expect(previous.args[0]).toBe(A);
    expect(previous.args[2]).toEqual({ channel: 'whatsapp', whatsappConfigId: null });
    expect(previous.args[4]).toHaveProperty('$queryRaw');
    expect((await get(ATTENTION, '')).status).toBe(200);
    expect((await get(TEAM, 'preset=30d')).status).toBe(200);
    const automations = await get(AUTOMATIONS, 'preset=30d');
    expect(await automations.json()).toMatchObject({ automations: { total: 3 }, previousTotal: 3 });
  });

  it('refuse a signed-out caller and keep the shared request limit on trends', async () => {
    h.session = false;
    expect((await get(TRENDS, 'preset=7d')).status).toBe(401);
    expect(h.calls).toEqual([]);
    h.session = true;
    for (let i = 0; i < 60; i++) expect((await get(TRENDS, 'preset=7d')).status).toBe(200);
    expect((await get(TRENDS, 'preset=7d')).status).toBe(429);
  });

  it('refuse invalid filters with 400 before running a query', async () => {
    for (const route of [TRENDS, ATTENTION, TEAM, AUTOMATIONS]) {
      expect((await get(route, 'channel=sms')).status).toBe(400);
      expect((await get(route, "number=1' OR '1")).status).toBe(400);
    }
    expect((await get(TRENDS, 'preset=forever')).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it('drops the number filter for Instagram, and 404s a member detail outside the workspace', async () => {
    await get(TRENDS, `channel=instagram&number=${M}`);
    expect(h.calls.find((c) => c.fn === 'trend')?.args[2]).toEqual({ channel: 'instagram', whatsappConfigId: null });
    expect((await get(TEAM, `member=${M}`)).status).toBe(200);
    h.member = false;
    expect((await get(TEAM, `member=${M}`)).status).toBe(404);
  });
});
