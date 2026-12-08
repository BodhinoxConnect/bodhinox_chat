// Real-database proof for P3 row 3 (copy a flow to the other channel): the
// flow and every step land in one withTenant transaction, so a step insert
// that fails mid-way leaves no copy and no orphan steps; a cross-channel copy
// keeps the triggers the target offers; another account's flow is never read.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' as string }, failNodes: false }));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: async () => ({ ...h.ctx, db: {}, account: { id: h.ctx.accountId, name: 'Copy' } }),
}));
// The real transaction, with a step insert that writes its rows and then fails, as a dropped connection would.
vi.mock('@/lib/db/tenant', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/db/tenant')>();
  return {
    ...real,
    withTenant: ((ctx, op, ...rest) => real.withTenant(ctx, (tx) => op(!h.failNodes ? tx : new Proxy(tx, {
      get: (target, prop) => prop !== 'flow_nodes' ? Reflect.get(target, prop) : {
        ...target.flow_nodes,
        findMany: target.flow_nodes.findMany.bind(target.flow_nodes),
        createMany: async (args: { data: unknown[] }) => {
          await target.flow_nodes.createMany({ data: args.data.slice(0, 1) as never });
          throw new Error('simulated failure after the first step');
        },
      },
    })), ...rest)) as typeof real.withTenant,
  };
});

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { POST } from './route';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const flowA = randomUUID(), flowB = randomUUID();
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const copyTo = (id: string, channel: string) => POST(new Request('http://localhost/', { method: 'POST', body: JSON.stringify({ channel_scope: channel }) }),
  { params: Promise.resolve({ id }) });
const flowCount = async (account: string) => Number((await q('SELECT count(*)::int AS n FROM flows WHERE account_id=$1', [account])).rows[0].n);
const nodeCount = async (account: string) => Number((await q('SELECT count(*)::int AS n FROM flow_nodes WHERE account_id=$1', [account])).rows[0].n);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('copy a flow to the other channel on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const [account, owner, flow] of [[A, ownerA, flowA], [B, ownerB, flowB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Copy','test-only-hash')", [owner, `${owner}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Copy',$2)", [account, owner]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, owner]);
      await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope)
        VALUES($1,$2,$3,'Comments','draft','ig_comment','{"post_scope":"any"}',$4::jsonb,'start','instagram')`,
        [flow, account, owner, JSON.stringify([{ trigger_type: 'keyword', config: { keywords: ['price'] } }, { trigger_type: 'ig_story_reply', config: {} }])]);
      for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'card' }], ['card', 'send_card', { card: { title: 'Hi' }, next_node_key: 'done' }], ['done', 'end', {}]] as const) {
        await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [account, flow, key, type, JSON.stringify(cfg)]);
      }
    }
    h.ctx = { accountId: A, userId: ownerA, role: 'owner' };
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('rolls the whole copy back when a step insert fails mid-way', async () => {
    const before = [await flowCount(A), await nodeCount(A)];
    h.failNodes = true;
    try {
      expect((await copyTo(flowA, 'whatsapp')).status).toBe(500);
    } finally {
      h.failNodes = false;
    }
    expect([await flowCount(A), await nodeCount(A)]).toEqual(before);
  });

  it('copies to WhatsApp as a draft with every step, the triggers WhatsApp has, and the unsupported step as an error', async () => {
    const response = await copyTo(flowA, 'whatsapp');
    expect(response.status).toBe(201);
    const { flow, issues, dropped_triggers } = await response.json();
    const row = (await q('SELECT account_id, status, channel_scope, trigger_type, trigger_config, extra_triggers, test_numbers FROM flows WHERE id=$1', [flow.id])).rows[0];
    expect(row).toEqual({ account_id: A, status: 'draft', channel_scope: 'whatsapp', trigger_type: 'keyword',
      trigger_config: { keywords: ['price'] }, extra_triggers: [], test_numbers: [] });
    expect(dropped_triggers).toEqual(['ig_comment', 'ig_story_reply']);
    expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', node_key: 'card' }));
    const steps = (await q('SELECT account_id, node_key FROM flow_nodes WHERE flow_id=$1 ORDER BY node_key', [flow.id])).rows;
    expect(steps).toEqual([{ account_id: A, node_key: 'card' }, { account_id: A, node_key: 'done' }, { account_id: A, node_key: 'start' }]);
  });

  it("refuses another account's flow with 404 and writes nothing in either account", async () => {
    const before = [await flowCount(A), await nodeCount(A), await flowCount(B), await nodeCount(B)];
    expect((await copyTo(flowB, 'whatsapp')).status).toBe(404);
    expect([await flowCount(A), await nodeCount(A), await flowCount(B), await nodeCount(B)]).toEqual(before);
  });
});
