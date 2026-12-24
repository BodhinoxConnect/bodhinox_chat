// The chats behind a chart point on PostgreSQL: a restricted member gets only the chats the Inbox
// shows them, with masked numbers, and another workspace's chats never appear.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { pointChats } from './point';
import { parseRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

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
});
