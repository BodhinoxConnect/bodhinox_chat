import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', sessions: 0, mutationOk: true, saved: [] as unknown[] }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    return { userId: 'u1', accountId: 'a1', role: h.role, sessionId: 's' };
  },
  assertMutation: async () => {
    if (!h.mutationOk) {
      const { UnauthorizedError } = await import('@/lib/auth/errors');
      throw new UnauthorizedError();
    }
  },
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/analytics/reply-open-times', () => ({
  readReplyTimeInfo: async () => ({ since: '2026-12-01', defaultMeasure: 'clock' }),
  saveReplyTimeDefault: async (actor: { accountId: string }, measure: string) => {
    h.saved.push([actor.accountId, measure]);
    return { since: '2026-12-01', defaultMeasure: measure };
  },
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET, PUT } from './route';

const url = 'http://x/api/analytics/options';
const get = () => GET(new Request(url));
const put = (body: unknown) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  Object.assign(h, { role: 'admin', sessions: 0, mutationOk: true, saved: [] });
  __resetRateLimitForTests();
  vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', 'true');
  vi.stubEnv('REPORT_XLSX_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

it('shows nothing while both switches are off, and PUT is 404 before the session is read', async () => {
  vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', '');
  vi.stubEnv('REPORT_XLSX_ENABLED', '');
  expect((await put({ default_measure: 'open' })).status).toBe(404);
  expect(h.sessions).toBe(0);
  const res = await get();
  expect(await res.json()).toEqual({ xlsx: false, replyTime: null });
  expect(res.headers.get('Cache-Control')).toContain('no-store');
});

it('names the flow report only while FLOW_REPORTS_ENABLED is exactly true', async () => {
  for (const value of ['', '1', 'TRUE']) {
    vi.stubEnv('FLOW_REPORTS_ENABLED', value);
    expect(await (await get()).json()).not.toHaveProperty('flowReports');
  }
  vi.stubEnv('FLOW_REPORTS_ENABLED', 'true');
  expect(await (await get()).json()).toMatchObject({ xlsx: true, flowReports: true });
});

it('names the team reports only while TEAM_REPORTS_ENABLED is exactly true', async () => {
  for (const value of ['', '1', 'TRUE']) {
    vi.stubEnv('TEAM_REPORTS_ENABLED', value);
    expect(await (await get()).json()).not.toHaveProperty('teamReports');
  }
  vi.stubEnv('TEAM_REPORTS_ENABLED', 'true');
  expect(await (await get()).json()).toMatchObject({ teamReports: true });
});

it('tells every member the setting, and only admins and owners that they may change it', async () => {
  for (const [role, canEdit] of [['viewer', false], ['agent', false], ['admin', true], ['owner', true]] as const) {
    h.role = role;
    expect(await (await get()).json()).toEqual({ xlsx: true, replyTime: { since: '2026-12-01', defaultMeasure: 'clock', canEdit } });
  }
});

it('refuses a bad origin, a role below admin and an unknown body', async () => {
  h.mutationOk = false;
  expect((await put({ default_measure: 'open' })).status).toBe(401);
  h.mutationOk = true;
  h.role = 'agent';
  expect((await put({ default_measure: 'open' })).status).toBe(403);
  h.role = 'admin';
  for (const body of [{}, null, { default_measure: 'seconds' }, { default_measure: 'open', open_since: '2020-01-01' }])
    expect((await put(body)).status).toBe(400);
  expect(h.saved).toEqual([]);
});

it('saves an admin\'s choice for their own workspace', async () => {
  const res = await put({ default_measure: 'open' });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ replyTime: { since: '2026-12-01', defaultMeasure: 'open', canEdit: true } });
  expect(h.saved).toEqual([['a1', 'open']]);
});
