// The chats behind a chart point on PostgreSQL: a restricted member gets only the chats the Inbox
// shows them, with masked numbers, and another workspace's chats never appear. Also through GET /api/analytics/point,
// with every figure and grouping it accepts.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { GET } from '@/app/api/analytics/point/route';
import { pointChats, type PointChat } from './point';
import { parseRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const h = vi.hoisted(() => ({ session: null as null | { accountId: string; userId: string; role: string } }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ ...h.session, sessionId: 's', user: { id: h.session!.userId, email: 'x@example.invalid', user_metadata: {} } }),
}));

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), agent = randomUUID(), ownerB = randomUUID();
const [n1, nB] = [randomUUID(), randomUUID()];
const [k1, k2, kB] = [randomUUID(), randomUUID(), randomUUID()];
const [mine, theirs, vB] = [randomUUID(), randomUUID(), randomUUID()];
const seed = `${Date.now()}`.slice(-8);
const WEEK = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata', new Date('2026-11-03T00:00:00Z'));
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

const chats = (userId: string, role: AccountRole, accountId = A) =>
  withTenant({ accountId: A, userId, role }, (tx) =>
    pointChats(tx, { accountId, userId, role }, WEEK, { metric: 'new', group: 'day', key: '2026-10-06' }));

/** The route as this member, over the week of the seeded chats. */
const get = async (userId: string, role: AccountRole, query: Record<string, string>, range: Record<string, string> = { from: '2026-10-01', to: '2026-10-07' }) => {
  h.session = { accountId: A, userId, role };
  const res = await GET(new Request(`http://x/api/analytics/point?${new URLSearchParams({ ...range, ...query })}`));
  return { status: res.status, body: await res.json() as { rows: PointChat[]; more: boolean; range: { startDay: string; days: number } } };
};

describe.skipIf(!ownerUrl || !appUrl)('chats behind a chart point on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Point', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, agent, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Point A',$2),($3,'Point B',$4)", [A, owner, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES($1,$2,'owner',false),($1,$3,'agent',true),($4,$5,'owner',false)", [A, owner, agent, B, ownerB]);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [A]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES
      ($1,$3,$4,$5,'unused','disconnected',true),($2,$6,$7,$8,'unused','disconnected',true)`, [n1, nB, A, owner, `94${seed}`, B, ownerB, `95${seed}`]);
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$4,$5,'Mine','9181'||$8),($2,$4,$5,'Theirs','9182'||$8),
      ($3,$6,$7,'Other','9183'||$8)`, [k1, k2, kB, A, owner, B, ownerB, seed]);
    const conv = (id: string, account: string, user: string, contact: string, number: string, assigned: string | null) =>
      q(`INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id,created_at,last_message_at,status,assigned_agent_id)
        VALUES($1,$2,$3,$4,$5,'2026-10-06T05:00:00Z','2026-10-06T05:00:00Z','open',$6)`, [id, account, user, contact, number, assigned]);
    await conv(mine, A, owner, k1, n1, agent);
    await conv(theirs, A, owner, k2, n1, owner);
    await conv(vB, B, ownerB, kB, nB, null);
    for (const [id, account, sender] of [[mine, A, agent], [theirs, A, owner], [vB, B, ownerB]]) {
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at,sender_id) VALUES
        ($1,$2,'customer','text','body','delivered','2026-10-06T05:00:00Z',NULL),($1,$2,'agent','text','body','delivered','2026-10-06T05:04:00Z',$3),
        ($1,$2,'agent','text','body','failed','2026-10-06T05:05:00Z',$3)`, [account, id, sender]);
      // The lifecycle trigger stamps resolved_at with now(); set the real time.
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [id]);
      await q("UPDATE conversations SET resolved_at='2026-10-06T05:20:00Z' WHERE id=$1", [id]);
    }
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[owner, agent, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('gives an owner every chat of the point with its number', async () => {
    const { rows, more } = await chats(owner, 'owner');
    expect(rows.map((r) => r.id).sort()).toEqual([mine, theirs].sort());
    expect(rows.find((r) => r.id === mine)?.phone).toContain(`9181${seed}`);
    expect(more).toBe(false);
  });

  it('gives a restricted member only their own chat, with a masked number', async () => {
    const { rows } = await chats(agent, 'agent');
    expect(rows.map((r) => r.id)).toEqual([mine]);
    expect(rows[0].phone).not.toContain(seed);
  });

  it('never lists the chats of another workspace', async () => {
    expect((await chats(owner, 'owner', B)).rows).toEqual([]);
  });

  // Every chat was new, resolved, answered and had a failed message at 10:30 to 10:50 on Tuesday 6 October, so each point holds them all.
  const POINTS = { time: '2026-10-06', day: '2026-10-06', week: '2026-10-05', month: '2026-10-01', hour: '10', weekday: '2', channel: 'whatsapp', member: '', label: 'none' };
  it.each(['new', 'resolved', 'firstReply', 'failed'])('lists the chats of %s for every grouping, only those the member may open', async (metric) => {
    for (const [group, fixed] of Object.entries(POINTS)) {
      const ids = async (userId: string, role: AccountRole, key: string) => {
        const { status, body } = await get(userId, role, { metric, group, key });
        expect(status, group).toBe(200);
        return body.rows.map((r) => r.id).sort();
      };
      // Each chat is its own member's, so a member's point holds one.
      expect(await ids(owner, 'owner', fixed || owner), group).toEqual((fixed ? [mine, theirs] : [theirs]).sort());
      expect(await ids(agent, 'agent', fixed || agent), group).toEqual([mine]);
      if (!fixed) expect(await ids(agent, 'agent', owner), group).toEqual([]);
    }
  });

  it('masks numbers, also one used as a name, and never reads more than 366 days', async () => {
    const day = { metric: 'new', group: 'day', key: '2026-10-06' };
    await q("UPDATE contacts SET name='9181'||$2 WHERE id=$1", [k1, seed]);
    const masked = await get(agent, 'agent', day);
    expect(masked.body.rows).toHaveLength(1);
    expect(JSON.stringify(masked.body)).not.toContain(seed);
    expect((await get(owner, 'owner', day)).body.rows.find((r) => r.id === mine)?.name).toBe(`9181${seed}`);
    const long = await get(owner, 'owner', { ...day, key: '2025-10-06' }, { from: '2024-01-01', to: '2026-10-07' });
    expect(long.body).toMatchObject({ rows: [], range: { startDay: '2025-10-07', days: 366 } });
    expect((await get(owner, 'owner', { ...day, key: "2026-10-06' OR 1=1" })).status).toBe(400);
  });
});
