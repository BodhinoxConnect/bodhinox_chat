// V1.2 website chat (v1.2-w4) on PostgreSQL: the install check reads the widget's newest visit inside
// the member's own transaction (app role: proves the SELECT grant), never another workspace's widget
// or visits, and returns no visitor id or token hash.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { getInstallCheck } from './install-check';
import { openSession } from './ingest';
import { WebchatError } from './widgets';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const key = () => `wk_${randomBytes(18).toString('base64url')}`;

let a: TenantFixture, b: TenantFixture;
const accountIds: string[] = [];

async function widget(t: TenantFixture, domains: string[] = ['shop.example.com']): Promise<string> {
  return (await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
    [t.accountId, `I ${randomUUID().slice(0, 8)}`, key(), domains]))[0].id;
}
const check = (t: TenantFixture, widgetId: string) =>
  withTenant(t.users.admin.context, (tx) => getInstallCheck(tx, t.accountId, widgetId));
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => e instanceof WebchatError ? e.code : 'error');
const visit = (t: TenantFixture, widgetId: string, host = 'shop.example.com') => openSession({
  accountId: t.accountId, widgetId, tokenHash: null, referrerHost: null,
  page: { pageUrl: `https://${host}/pricing`, host, utm: { source: null, medium: null, campaign: null, term: null, content: null } },
});

describe.skipIf(!databases)('website chat install check on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'webchat-install' }));
    accountIds.push(a.accountId, b.accountId);
    for (const t of [a, b]) await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'install check test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
  });

  afterAll(async () => {
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accountIds]).catch(() => undefined);
      await cleanupTenants(accountIds);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('is not seen before any visit, then seen with the host and a timestamp', async () => {
    const w = await widget(a);
    expect(await check(a, w)).toEqual({ enabled: true, has_domains: true, seen: false, last_seen_at: null, host: null, sessions_24h: 0 });
    await visit(a, w);
    const seen = await check(a, w);
    expect(seen).toMatchObject({ enabled: true, has_domains: true, seen: true, host: 'shop.example.com', sessions_24h: 1 });
    expect(Date.now() - Date.parse(seen.last_seen_at as string)).toBeLessThan(60_000);
    expect(Object.keys(seen).sort()).toEqual(['enabled', 'has_domains', 'host', 'last_seen_at', 'seen', 'sessions_24h']);
    const text = JSON.stringify(seen);
    const [{ id: visitorId, token_hash: tokenHash }] = await q<{ id: string; token_hash: string }>(
      'SELECT id::text AS id, token_hash FROM web_visitors WHERE web_widget_id=$1', [w]);
    expect(text).not.toContain(visitorId);
    expect(text).not.toContain(tokenHash);
  });

  it("never reads another workspace's widget or counts its visits", async () => {
    const wA = await widget(a);
    const wB = await widget(b);
    await visit(b, wB);
    expect(await code(check(a, wB))).toBe('not_found');
    // Forge B's visit onto A's widget id is impossible (FK on account_id), so B's rows can only be B's.
    expect((await check(a, wA)).seen).toBe(false);
    expect((await check(b, wB)).sessions_24h).toBe(1);
  });

  it('a deleted widget is not_found; a disabled one reports enabled false', async () => {
    const w = await widget(a, []);
    expect(await check(a, w)).toMatchObject({ enabled: true, has_domains: false });
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [w]);
    expect((await check(a, w)).enabled).toBe(false);
    await q('UPDATE web_widgets SET deleted_at=now() WHERE id=$1', [w]);
    expect(await code(check(a, w))).toBe('not_found');
  });
});
