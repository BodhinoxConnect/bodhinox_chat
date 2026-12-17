// V1.2 website chat (v1.2-w4) on PostgreSQL: the frame gate on the worker role. widgetGate reads the
// workspace's working hours (away), and frameGuard allows framing only by that widget's own allowed
// domains; a disabled, deleted, unplanned or suspended widget and the switch off all keep DENY.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { publicAppearance } from './appearance';
import { frameGuard } from './frame-headers';
import { clearWidgetGateCache, widgetGate } from './public-config';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const newKey = () => `wk_${randomBytes(18).toString('base64url')}`;

let a: TenantFixture, b: TenantFixture;
const accountIds: string[] = [];
let ip = 0;

async function widget(t: TenantFixture, domains: string[]): Promise<{ key: string; id: string }> {
  const k = newKey();
  const [{ id }] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
    [t.accountId, `F ${randomUUID().slice(0, 8)}`, k, domains]);
  return { key: k, id };
}
async function override(t: TenantFixture, webChat: boolean, unbranded = false) {
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, $2::jsonb, '{}'::jsonb, 'frame gate test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId, JSON.stringify({ web_chat: webChat, ...(unbranded ? { web_chat_unbranded: true } : {}) })]);
}
const guard = (k: string) => frameGuard(new Request(`https://app.test/widget/frame/${k}`, { headers: { 'x-forwarded-for': `203.0.113.${ip}` } }),
  `/widget/frame/${k}`);

describe.skipIf(!databases)('website chat frame gate on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'webchat-frame' }));
    accountIds.push(a.accountId, b.accountId);
    await override(a, true);
    await override(b, true);
  });

  beforeEach(() => {
    ip += 1;
    __resetRateLimitForTests();
    clearWidgetGateCache();
    process.env.WEBCHAT_ENABLED = 'true';
  });
  afterEach(() => { delete process.env.WEBCHAT_ENABLED; });

  afterAll(async () => {
    if (databases) {
      await q('DELETE FROM account_lifecycle WHERE account_id = ANY($1::uuid[])', [accountIds]).catch(() => undefined);
      await cleanupTenants(accountIds);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('away is false without working hours and true outside configured hours (the worker reads the settings)', async () => {
    const w = await widget(a, ['shop.example.com']);
    expect((await widgetGate(w.key))?.away).toBe(false);
    // Open one minute a week (Sunday 00:00-00:01 UTC).
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours) VALUES($1,'UTC',$2::jsonb)
      ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone, working_hours=EXCLUDED.working_hours`,
    [a.accountId, JSON.stringify({ sun: [{ start: '00:00', end: '00:01' }] })]);
    clearWidgetGateCache();
    const now = new Date();
    const openNow = now.getUTCDay() === 0 && now.getUTCHours() === 0 && now.getUTCMinutes() === 0;
    expect((await widgetGate(w.key))?.away).toBe(!openNow);
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [a.accountId]);
  });

  it('allows exactly the widget domains, and never mixes workspaces', async () => {
    const wA = await widget(a, ['shop.example.com', '*.example.org']);
    const wB = await widget(b, ['b-shop.example.net']);
    expect(await guard(wA.key)).toEqual({ kind: 'allow',
      csp: "frame-ancestors 'self' https://shop.example.com http://shop.example.com https://*.example.org http://*.example.org" });
    expect(await guard(wB.key)).toEqual({ kind: 'allow', csp: "frame-ancestors 'self' https://b-shop.example.net http://b-shop.example.net" });
    const empty = await widget(a, []);
    expect(await guard(empty.key)).toEqual({ kind: 'allow', csp: "frame-ancestors 'self'" });
  });

  it('[v1.2-w6] a hidden branding line written straight into the table needs the plan feature, at every load', async () => {
    const w = await widget(a, ['shop.example.com']);
    await q('UPDATE web_widgets SET appearance=$2::jsonb WHERE id=$1', [w.id, JSON.stringify({ hide_branding: true, color: 'url(x)' })]);
    const branded = async () => {
      clearWidgetGateCache();
      const gate = (await widgetGate(w.key))!;
      expect(gate.appearance.color).toBeNull();
      return publicAppearance(gate.appearance, { key: w.key, unbranded: gate.unbranded, locale: 'en' }).branded;
    };
    expect(await branded()).toBe(true);
    try {
      await override(a, true, true);
      expect(await branded()).toBe(false);
    } finally {
      await override(a, true);
    }
    expect(await branded()).toBe(true);
  });

  it('denies a disabled, deleted, unplanned or suspended widget, an unknown key and the switch off', async () => {
    const w = await widget(a, ['shop.example.com']);
    const deny = { kind: 'deny' };
    expect(await guard(newKey())).toEqual(deny);
    process.env.WEBCHAT_ENABLED = 'false';
    expect(await guard(w.key)).toEqual(deny);
    process.env.WEBCHAT_ENABLED = 'true';
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [w.id]);
    clearWidgetGateCache();
    expect(await guard(w.key)).toEqual(deny);
    await q('UPDATE web_widgets SET enabled=true, deleted_at=now() WHERE id=$1', [w.id]);
    clearWidgetGateCache();
    expect(await guard(w.key)).toEqual(deny);
    await q('UPDATE web_widgets SET deleted_at=NULL WHERE id=$1', [w.id]);
    await override(a, false);
    clearWidgetGateCache();
    expect(await guard(w.key)).toEqual(deny);
    await override(a, true);
    await q(`INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email)
      VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')`, [a.accountId]);
    try {
      clearWidgetGateCache();
      expect(await guard(w.key)).toEqual(deny);
    } finally {
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]);
    }
    clearWidgetGateCache();
    expect((await guard(w.key)).kind).toBe('allow');
  });
});
