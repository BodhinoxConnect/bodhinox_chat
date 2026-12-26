// S10a on PostgreSQL: GET /api/account/consent-report counts the workspace's own opt-ins and opt-outs by its own days, one
// person once per STOP, for admins only, and holds nothing about a contact.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;

describe.skipIf(!fixtureDatabaseUrls())('opt-in report (S10a)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const report = async (user: FixtureUser, from: string, to: string) => {
    const { GET } = await import('@/app/api/account/consent-report/route');
    return callRoute(GET, await signedRequest(user, 'GET', `/api/account/consent-report?from=${from}&to=${to}`));
  };
  const event = (t: TenantFixture, at: string, state: string, source = 'keyword', channel = 'whatsapp', kind = 'marketing') =>
    q('INSERT INTO contact_consent_events(account_id,contact_id,channel,kind,state,source,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t.accountId, t.contactId, channel, kind, state, source, at]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'consent-report' });
    await q('DELETE FROM contact_consent_events WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    // India: 10 March starts at 18:30 UTC on the 9th.
    await event(pair.a, '2026-03-09T18:29:59Z', 'opted_in');
    await event(pair.a, '2026-03-09T18:30:00Z', 'opted_in', 'import');
    await event(pair.a, '2026-03-11T18:29:59Z', 'opted_out', 'agent');
    await event(pair.a, '2026-03-11T18:30:00Z', 'opted_out');
    // One STOP on every channel is one opt-out; SMS, privacy consent and a cleared state are not counted.
    for (const channel of ['whatsapp', 'instagram']) await event(pair.a, '2026-03-10T08:00:00Z', 'opted_out', 'keyword', channel);
    await event(pair.a, '2026-03-10T09:00:00Z', 'opted_out', 'keyword', 'sms');
    await event(pair.a, '2026-03-10T10:00:00Z', 'opted_in', 'form', 'all', 'privacy');
    await event(pair.a, '2026-03-10T11:00:00Z', 'unknown', 'agent');
    await event(pair.b, '2026-03-10T08:00:00Z', 'opted_in', 'api');
  }, 120_000);
  beforeEach(() => { vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true'); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('counts by the workspace\'s own days, with every day and only its own events', async () => {
    const res = await report(pair.a.users.admin, '2026-03-10', '2026-03-12');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({
      totals: { opted_in: 1, opted_out: 3 },
      daily: [{ day: '2026-03-10', opted_in: 1, opted_out: 1 }, { day: '2026-03-11', opted_in: 0, opted_out: 1 }, { day: '2026-03-12', opted_in: 0, opted_out: 1 }],
      by_source: [{ source: 'keyword', count: 2 }, { source: 'agent', count: 1 }, { source: 'import', count: 1 }],
    });
    expect(await (await report(pair.b.users.owner, '2026-03-10', '2026-03-10')).json())
      .toEqual({ totals: { opted_in: 1, opted_out: 0 }, daily: [{ day: '2026-03-10', opted_in: 1, opted_out: 0 }], by_source: [{ source: 'api', count: 1 }] });
  });

  it('uses the zone the workspace set', async () => {
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'America/New_York')
      ON CONFLICT(account_id) DO UPDATE SET timezone='America/New_York'`, [pair.a.accountId]);
    try {
      const { daily } = await (await report(pair.a.users.owner, '2026-03-09', '2026-03-11')).json();
      expect(daily).toEqual([{ day: '2026-03-09', opted_in: 2, opted_out: 0 }, { day: '2026-03-10', opted_in: 0, opted_out: 1 }, { day: '2026-03-11', opted_in: 0, opted_out: 2 }]);
    } finally {
      await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [pair.a.accountId]);
    }
  });

  it('is for admins, takes at most 92 days, and is 404 with the switch off', async () => {
    for (const user of [pair.a.users.agent, pair.a.users.viewer]) expect((await report(user, '2026-03-10', '2026-03-10')).status).toBe(403);
    expect((await report(pair.a.users.admin, '2026-01-01', '2026-04-02')).status).toBe(200);
    for (const [from, to, code] of [['2026-01-01', '2026-04-03', 'range_too_long'], ['2026-03-11', '2026-03-10', 'invalid_range'], ['2026-02-30', '2026-03-10', 'invalid_range'],
      ['', '', 'invalid_range'], ['2026-3-1', '2026-03-10', 'invalid_range']]) {
      const res = await report(pair.a.users.admin, from, to);
      expect(res.status, `${from} ${to}`).toBe(400);
      expect(await res.json()).toMatchObject({ code });
    }
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', '');
    expect((await report(pair.a.users.admin, '2026-03-10', '2026-03-10')).status).toBe(404);
  });

  it('sees a real change made through the contacts triggers', async () => {
    const before = randomUUID();
    await q('UPDATE contacts SET opted_out_at=now(), name=$2 WHERE id=$1', [pair.a.contactId, before]);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const text = await (await report(pair.a.users.admin, today, today)).text();
    expect(JSON.parse(text)).toMatchObject({ totals: { opted_in: 0, opted_out: 1 }, by_source: [{ source: 'system', count: 1 }] });
    expect(text).not.toContain(before);
    expect(text).not.toContain(pair.a.contactId);
  });
});
