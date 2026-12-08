// Real-database proof for V1 P3 row 10b ("Copy to a flow"): one click writes one
// draft flow and its steps in the caller's workspace, in one withTenant transaction;
// the rule and its steps stay exactly as they were (still active); a retry with the
// same request id writes nothing more; another workspace's rule is never read.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' as string } }));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: async () => ({ ...h.ctx, db: {}, account: { id: h.ctx.accountId, name: 'Copy' } }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: true, remaining: 19, reset: Date.now() + 60_000, limit: 20 }),
  rateLimitResponse: () => Response.json({ error: 'Too many' }, { status: 429 }),
}));

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { POST } from './route';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const ruleA = randomUUID(), ruleB = randomUUID(), tagA = randomUUID();
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const copy = (id: string, requestId: string) => POST(
  new Request('http://localhost/', { method: 'POST', body: JSON.stringify({ request_id: requestId }) }), { params: Promise.resolve({ id }) });
const count = async (table: string, account: string) =>
  Number((await q(`SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1`, [account])).rows[0].n);
const ruleState = async (id: string) => (await q(
  `SELECT a.is_active, a.trigger_type, a.trigger_config, a.updated_at,
     (SELECT json_agg(json_build_object('t', s.step_type, 'c', s.step_config, 'p', s.position) ORDER BY s.position)
        FROM automation_steps s WHERE s.automation_id=a.id) AS steps
   FROM automations a WHERE a.id=$1`, [id])).rows[0];

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('copy a rule to a flow on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const [account, owner, rule] of [[A, ownerA, ruleA], [B, ownerB, ruleB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Copy','test-only-hash')", [owner, `${owner}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Copy',$2)", [account, owner]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, owner]);
      await q(`INSERT INTO automations(id,account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
        VALUES($1,$2,$3,'Welcome','keyword_match','{"keywords":["hi"],"match_type":"contains"}',true,'whatsapp')`, [rule, account, owner]);
      const cond = randomUUID();
      await q(`INSERT INTO automation_steps(id,account_id,automation_id,parent_step_id,branch,step_type,step_config,position) VALUES
        ($1,$2,$3,NULL,NULL,'send_message','{"text":"Hello"}',0),
        ($4,$2,$3,NULL,NULL,'condition',$5,1),
        ($6,$2,$3,$4,'yes','send_message','{"text":"Tagged"}',0),
        ($7,$2,$3,NULL,NULL,'add_tag',$8,2)`,
        [randomUUID(), account, rule, cond, JSON.stringify({ subject: 'tag_presence', operand: tagA }), randomUUID(), randomUUID(),
          JSON.stringify({ tag_id: tagA })]);
    }
    h.ctx = { accountId: A, userId: ownerA, role: 'agent' };
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('writes one draft flow with every step in the caller\'s workspace and leaves the rule untouched', async () => {
    const before = await ruleState(ruleA);
    const flowsBefore = [await count('flows', A), await count('flows', B)];
    const response = await copy(ruleA, randomUUID());
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.issues).toEqual([]);
    expect(body.publish_issues.filter((i: { severity: string }) => i.severity === 'error')).toEqual([]);
    const row = (await q('SELECT account_id, user_id, status, channel_scope, trigger_type, trigger_config, entry_node_id FROM flows WHERE id=$1', [body.flow.id])).rows[0];
    expect(row).toEqual({ account_id: A, user_id: ownerA, status: 'draft', channel_scope: 'whatsapp', trigger_type: 'keyword',
      trigger_config: { keywords: ['hi'], match_type: 'contains' }, entry_node_id: 'start' });
    const nodes = (await q('SELECT account_id, node_key, node_type, config FROM flow_nodes WHERE flow_id=$1', [body.flow.id])).rows;
    expect(nodes.every((n) => n.account_id === A)).toBe(true);
    expect(nodes.map((n) => n.node_type).sort()).toEqual(['condition', 'end', 'send_message', 'send_message', 'set_tag', 'start']);
    expect([await count('flows', A), await count('flows', B)]).toEqual([flowsBefore[0] + 1, flowsBefore[1]]);
    // The rule is exactly as it was: still active, same trigger, same steps, not even touched.
    expect(await ruleState(ruleA)).toEqual(before);
  });

  it('writes nothing more when the same click is retried', async () => {
    const requestId = randomUUID();
    const first = await (await copy(ruleA, requestId)).json();
    const flows = await count('flows', A), nodes = await count('flow_nodes', A);
    const retry = await copy(ruleA, requestId);
    expect(retry.status).toBe(200);
    expect((await retry.json()).flow.id).toBe(first.flow.id);
    expect([await count('flows', A), await count('flow_nodes', A)]).toEqual([flows, nodes]);
  });

  it("refuses another workspace's rule with 404 and writes nothing in either workspace", async () => {
    const before = [await count('flows', A), await count('flow_nodes', A), await count('flows', B), await count('flow_nodes', B)];
    const ruleBBefore = await ruleState(ruleB);
    expect((await copy(ruleB, randomUUID())).status).toBe(404);
    expect([await count('flows', A), await count('flow_nodes', A), await count('flows', B), await count('flow_nodes', B)]).toEqual(before);
    expect(await ruleState(ruleB)).toEqual(ruleBBefore);
  });
});
