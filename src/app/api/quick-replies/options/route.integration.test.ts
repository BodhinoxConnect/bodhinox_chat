// Real-database proof for fix-n: a quick reply button can not point at a website chat flow. The list leaves it out, both
// save routes refuse it, and another workspace's flow is neither listed nor accepted.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' as const } }));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: async () => {
    const { createScopedClient } = await import('@/lib/data/server');
    return { ...h.ctx, db: createScopedClient(h.ctx), account: { id: h.ctx.accountId, name: 'Quick' } };
  },
}));

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { PATCH } from '../[id]/route';
import { POST } from '../route';
import { GET } from './route';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const flows = { whatsapp: randomUUID(), instagram: randomUUID(), any: randomUUID(), webchat: randomUUID() };
const flowB = randomUUID();
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const body = (targetId: string) => JSON.stringify({
  title: 'Start', kind: 'interactive',
  interactive_payload: { kind: 'buttons', body: 'Choose', buttons: [{ id: 'start', title: 'Start', action: { type: 'flow', targetId } }] },
});
const create = (targetId: string) => POST(new Request('http://localhost/api/quick-replies', { method: 'POST', body: body(targetId) }));
const update = (id: string, targetId: string) =>
  PATCH(new Request(`http://localhost/api/quick-replies/${id}`, { method: 'PATCH', body: body(targetId) }), { params: Promise.resolve({ id }) });
const saved = () => q('SELECT id::text, interactive_payload FROM quick_replies WHERE account_id=$1', [A]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('quick reply flow targets on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const [account, user] of [[A, userA], [B, userB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Quick','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Quick',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    }
    for (const [account, user, id, scope] of [...Object.entries(flows).map(([scope, id]) => [A, userA, id, scope]), [B, userB, flowB, 'whatsapp']])
      await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,channel_scope) VALUES($1,$2,$3,$4,'active','manual',$4)", [id, account, user, scope]);
    h.ctx = { accountId: A, userId: userA, role: 'agent' };
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it("lists this workspace's flows without the website chat one", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const listed = (await res.json()).flows as Record<string, unknown>[];
    expect(listed.map((flow) => flow.id).sort()).toEqual([flows.whatsapp, flows.instagram, flows.any].sort());
    expect(Object.keys(listed[0]).sort()).toEqual(['id', 'name', 'status']);
  });

  it("refuses a website chat flow or another workspace's flow on save, and changes nothing", async () => {
    for (const target of [flows.webchat, flowB]) {
      const res = await create(target);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/unavailable/);
    }
    expect(await saved()).toEqual([]);

    expect((await create(flows.whatsapp)).status).toBe(201);
    const before = await saved();
    expect(before).toHaveLength(1);
    for (const target of [flows.webchat, flowB]) expect((await update(before[0].id, target)).status).toBe(400);
    expect(await saved()).toEqual(before);
    expect((await update(before[0].id, flows.any)).status).toBe(200);
  });
});
