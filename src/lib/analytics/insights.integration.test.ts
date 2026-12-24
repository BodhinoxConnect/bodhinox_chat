// The Overview and Conversations figures on PostgreSQL: the weekday by hour grid, the first-reply
// spread, the reply target, the channel and number filters, tenancy and RLS, and the previous
// period's points against the trend report of that period.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { previousRange } from './http';
import { previousPoints, teamFirstReply, trendReport, type InsightFilters } from './insights';
import { parseRange, type AnalyticsRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), ownerB = randomUUID();
const [n1, n2, nB] = [randomUUID(), randomUUID(), randomUUID()];
const [k1, k2, k3, kB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [v1, v2, vOld, vB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const seed = `${Date.now()}`.slice(-8);
// 2026-10-01 .. 2026-10-07 in India; 2026-10-06 is a Tuesday.
const WEEK = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata', new Date('2026-11-03T00:00:00Z'));
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

const trends = (filters: InsightFilters = {}, range: AnalyticsRange = WEEK, accountId = A) =>
  withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => trendReport(tx, accountId, range, filters));
const total = (grid: number[][]) => grid.flat().reduce((a, b) => a + b, 0);

describe.skipIf(!ownerUrl || !appUrl)('trend figures on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Insights', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Insights A',$2),($3,'Insights B',$4)", [A, owner, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, owner, B, ownerB]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES
      ($1,$4,$5,$6,'unused','disconnected',true),($2,$4,$5,$7,'unused','disconnected',false),($3,$8,$9,$10,'unused','disconnected',true)`,
    [n1, n2, nB, A, owner, `91${seed}`, `92${seed}`, B, ownerB, `93${seed}`]);
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$5,$6,'C1','9171'||$7),($2,$5,$6,'C2','9172'||$7),
      ($3,$5,$6,'C3','9173'||$7),($4,$8,$9,'CB','9174'||$7)`, [k1, k2, k3, kB, A, owner, seed, B, ownerB]);
    const conv = (id: string, account: string, user: string, contact: string, number: string, created: string, status = 'open') =>
      q(`INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id,created_at,last_message_at,status)
        VALUES($1,$2,$3,$4,$5,$6,$6,$7)`, [id, account, user, contact, number, created, status]);
    await conv(v1, A, owner, k1, n1, '2026-10-06T03:40:00Z'); // Tuesday 09:10 local
    await conv(v2, A, owner, k2, n2, '2026-10-06T05:00:00Z');
    await conv(vOld, A, owner, k3, n1, '2026-09-29T05:00:00Z', 'closed'); // the previous period
    await conv(vB, B, ownerB, kB, nB, '2026-10-06T03:40:00Z');
    // The lifecycle trigger stamps resolved_at with now(); set the real time.
    await q("UPDATE conversations SET resolved_at='2026-09-30T05:00:00Z' WHERE id=$1", [vOld]);
    const msg = (account: string, conversation: string, sender: string, at: string) =>
      q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at,sender_id)
        VALUES($1,$2,$3,'text','body','delivered',$4,$5)`, [account, conversation, sender, at, sender === 'agent' ? (account === A ? owner : ownerB) : null]);
    await msg(A, v1, 'customer', '2026-10-06T03:40:00Z');
    await msg(A, v1, 'agent', '2026-10-06T03:44:00Z');
    await msg(B, vB, 'customer', '2026-10-06T03:40:00Z');
    await msg(B, vB, 'agent', '2026-10-06T03:41:00Z');
    await q(`INSERT INTO workspace_inbox_settings(account_id,sla_first_response_minutes) VALUES($1,5)
      ON CONFLICT (account_id) DO UPDATE SET sla_first_response_minutes=5`, [A]);
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[owner, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('places conversations and first replies by local weekday and hour, for this workspace only', async () => {
    const r = await trends();
    expect(r.weekHours.newC[1][9]).toBe(1);
    expect(r.weekHours.newC[1][10]).toBe(1);
    expect(total(r.weekHours.newC)).toBe(2);
    expect(r.weekHours.frtCount[1][9]).toBe(1);
    expect(r.weekHours.frtMedian[1][9]).toBe(240);
    expect(total(r.weekHours.frtCount)).toBe(1);
    expect(r.firstReplySpread).toEqual([0, 1, 0, 0, 0, 0]);
    expect(r.sla).toEqual({ minutes: 5, within: 1 });
    // A's tenant context asking for B's account id sees nothing: RLS hides B's rows.
    const other = await trends({}, WEEK, B);
    expect(total(other.weekHours.newC)).toBe(0);
    expect(other.sla).toEqual({ minutes: null, within: 0 });
  });

  it('applies the channel and number filters', async () => {
    expect(total((await trends({ whatsappConfigId: n2 })).weekHours.newC)).toBe(1);
    expect((await trends({ whatsappConfigId: n2 })).firstReplySpread).toEqual([0, 0, 0, 0, 0, 0]);
    const instagram = await trends({ channel: 'instagram' });
    expect(total(instagram.weekHours.newC)).toBe(0);
    expect(instagram.sla).toEqual({ minutes: 5, within: 0 });
  });

  it('takes the team median over every answered wait of this workspace', async () => {
    const team = (accountId: string, range = WEEK) => withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => teamFirstReply(tx, accountId, range));
    expect(await team(A)).toBe(240);
    expect(await team(A, previousRange(WEEK))).toBeNull();
    expect(await team(B)).toBeNull();
  });

  it('gives the previous period the same new and resolved counts as its own trend report', async () => {
    const previous = previousRange(WEEK);
    for (const filters of [{}, { whatsappConfigId: n1 }, { whatsappConfigId: n2 }, { channel: 'instagram' as const }]) {
      const own = await trends(filters, previous);
      const points = await withTenant({ accountId: A, userId: owner, role: 'owner' },
        (tx) => previousPoints(tx, A, previous, filters, own.points.length));
      expect(points).toEqual(own.points.map((p) => ({ key: p.key, newC: p.newC, resolved: p.resolved })));
    }
    expect((await trends({ whatsappConfigId: n1 }, previous)).totals).toMatchObject({ newC: 1, resolved: 1 });
  });

  it('counts no reply as on time while no target is set', async () => {
    await q('UPDATE workspace_inbox_settings SET sla_first_response_minutes=NULL WHERE account_id=$1', [A]);
    expect((await trends()).sla).toEqual({ minutes: null, within: 0 });
  });
});
