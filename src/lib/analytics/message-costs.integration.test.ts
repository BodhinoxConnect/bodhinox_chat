// Message costs on PostgreSQL: per-message pricing from status webhooks (first delivered status wins),
// the daily Meta cost rows (idempotent, tenant-scoped upsert), their admin-only RLS, and the summary.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { storeMessageCosts, type MessageCostRow } from '@/lib/whatsapp/message-cost-sync';
import { messageCostSummary, ownRateEstimate } from './message-costs';
import { parseRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), agent = randomUUID(), admin = randomUUID(), ownerB = randomUUID();
const [cA, cB, vA, vB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const seed = `${Date.now()}`.slice(-8);
const wamid = (n: number) => `wamid.cost-${seed}-${n}`;
const TODAY = new Date().toISOString().slice(0, 10);
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const outbound = (account: string, conversation: string, messageId: string) =>
  q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id)
     VALUES($1,$2,'bot','text','body','sent',$3)`, [account, conversation, messageId]);
const pricingOf = async (account: string, messageId: string) => (await q(
  'SELECT pricing_category,pricing_type,pricing_billable FROM messages WHERE account_id=$1 AND message_id=$2', [account, messageId])).rows[0];
const status = (id: string, s: string, pricing?: Record<string, unknown>) =>
  ({ id, status: s, timestamp: String(Math.floor(Date.now() / 1000)), ...(pricing ? { pricing } : {}) });
const as = (accountId: string, userId: string, role: 'owner' | 'admin' | 'agent') => ({ accountId, userId, role });
const row = (over: Partial<MessageCostRow> = {}): MessageCostRow =>
  ({ day: TODAY, category: 'marketing', pricingType: 'regular', country: 'IN', volume: 10, cost: 8.5, ...over });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('message costs on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Costs', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[owner, agent, admin, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Costs A',$2),($3,'Costs B',$4)", [A, owner, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'admin'),($5,$6,'owner')",
      [A, owner, agent, admin, B, ownerB]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$3,$4,'A','9194'||$6),($2,$5,$7,'B','9193'||$6)",
      [cA, cB, A, owner, B, seed, ownerB]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id,status) VALUES($1,$3,$4,$5,\'open\'),($2,$6,$7,$8,\'open\')',
      [vA, vB, A, owner, cA, B, ownerB, cB]);
  });

  afterAll(async () => {
    if (db) {
      await q("DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])", [[A, B]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[owner, agent, admin, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('stores pricing from the first delivered status only, never overwritten, and only in its workspace', async () => {
    await outbound(A, vA, wamid(1));
    await outbound(B, vB, wamid(1)); // the same provider id in another workspace
    await applyProviderStatus(A, status(wamid(1), 'sent', { billable: true, pricing_model: 'PMP', type: 'regular', category: 'utility' }));
    expect(await pricingOf(A, wamid(1))).toEqual({ pricing_category: null, pricing_type: null, pricing_billable: null });
    await applyProviderStatus(A, status(wamid(1), 'delivered', { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' }));
    await applyProviderStatus(A, status(wamid(1), 'read', { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service' }));
    await applyProviderStatus(A, status(wamid(1), 'delivered', { billable: false, type: 'free_entry_point', category: 'service' })); // a replay
    expect(await pricingOf(A, wamid(1))).toEqual({ pricing_category: 'marketing', pricing_type: 'regular', pricing_billable: true });
    expect(await pricingOf(B, wamid(1))).toEqual({ pricing_category: null, pricing_type: null, pricing_billable: null });

    // Read arriving before delivered also counts as delivery; a status without pricing stores nothing.
    await outbound(A, vA, wamid(2));
    await applyProviderStatus(A, status(wamid(2), 'read', { billable: false, type: 'free_customer_service', category: 'service' }));
    await applyProviderStatus(A, status(wamid(2), 'delivered', { billable: true, type: 'regular', category: 'marketing' }));
    expect(await pricingOf(A, wamid(2))).toEqual({ pricing_category: 'service', pricing_type: 'free_customer_service', pricing_billable: false });
    await outbound(A, vA, wamid(3));
    await applyProviderStatus(A, status(wamid(3), 'delivered'));
    expect((await pricingOf(A, wamid(3))).pricing_category).toBeNull();
  });

  it("keeps Meta's detailed reason only while INBOX_REPORTS_ENABLED is on, and an odd one never stops a status (backlog 318)", async () => {
    const free = (subtype?: unknown) => ({ billable: false, type: 'free_customer_service', category: 'service', subtype });
    const stored = async (id: string) => (await q('SELECT status,pricing_category,pricing_subtype FROM messages WHERE account_id=$1 AND message_id=$2', [A, id])).rows[0];
    for (const id of [31, 32, 33]) await outbound(A, vA, wamid(id));
    try {
      for (const off of ['', 'TRUE', '1']) {
        vi.stubEnv('INBOX_REPORTS_ENABLED', off);
        await q('UPDATE messages SET pricing_category=NULL WHERE account_id=$1 AND message_id=$2', [A, wamid(31)]);
        await applyProviderStatus(A, status(wamid(31), 'delivered', free('free_tier')));
        expect(await stored(wamid(31))).toEqual({ status: 'delivered', pricing_category: 'service', pricing_subtype: null });
      }
      vi.stubEnv('INBOX_REPORTS_ENABLED', 'true');
      await applyProviderStatus(A, status(wamid(32), 'delivered', free('free_tier')));
      await applyProviderStatus(A, status(wamid(32), 'read', free('paid_exempt')));
      expect(await stored(wamid(32))).toEqual({ status: 'read', pricing_category: 'service', pricing_subtype: 'free_tier' });
      await applyProviderStatus(A, status(wamid(33), 'delivered', free({ odd: "x'; --" })));
      expect(await stored(wamid(33))).toEqual({ status: 'delivered', pricing_category: 'service', pricing_subtype: null });
    } finally {
      vi.unstubAllEnvs();
      await q('DELETE FROM messages WHERE account_id=$1 AND message_id=ANY($2)', [A, [wamid(31), wamid(32), wamid(33)]]);
    }
  });

  it('upserts Meta cost rows idempotently and per workspace', async () => {
    expect(await storeMessageCosts(A, '111', 'INR', [row(), row({ category: 'utility', volume: 4, cost: 0.6 })])).toBe(2);
    expect(await storeMessageCosts(A, '111', 'INR', [row(), row({ category: 'utility', volume: 5, cost: 0.75 })])).toBe(2);
    expect(await storeMessageCosts(B, '111', 'USD', [row({ volume: 999, cost: 99 })])).toBe(1);
    const rows = (await q(`SELECT category, volume::int AS volume, cost::float8 AS cost, currency FROM whatsapp_message_costs
      WHERE account_id=$1 ORDER BY category`, [A])).rows;
    expect(rows).toEqual([
      { category: 'marketing', volume: 10, cost: 8.5, currency: 'INR' },
      { category: 'utility', volume: 5, cost: 0.75, currency: 'INR' },
    ]);
    expect((await q('SELECT count(*)::int AS n FROM whatsapp_message_costs WHERE account_id=$1', [B])).rows[0].n).toBe(1);
  });

  it('lets owners and admins read only their own workspace; agents see nothing and the app role cannot write', async () => {
    const count = (ctx: ReturnType<typeof as>) => withTenant(ctx, (tx) =>
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM whatsapp_message_costs`.then((r) => r[0].n));
    expect(await count(as(A, owner, 'owner'))).toBe(2);
    expect(await count(as(A, admin, 'admin'))).toBe(2);
    expect(await count(as(A, agent, 'agent'))).toBe(0);
    expect(await count(as(B, ownerB, 'owner'))).toBe(1);
    await expect(withTenant(as(A, owner, 'owner'), (tx) => tx.$executeRaw`INSERT INTO whatsapp_message_costs
      (account_id,waba_id,day,category,pricing_type,country,volume) VALUES(${A}::uuid,'222',${TODAY}::date,'marketing','regular','IN',1)`)).rejects.toThrow();
    await expect(withTenant(as(A, owner, 'owner'), (tx) => tx.$executeRaw`UPDATE whatsapp_message_costs SET volume=0`)).rejects.toThrow();
  });

  it("summarises this month for an admin: Meta's billable and cost per category, free messages from webhooks", async () => {
    const range = parseRange({ preset: 'this_month' }, 'UTC');
    const summary = await withTenant(as(A, admin, 'admin'), (tx) => messageCostSummary(tx, A, range));
    expect(summary.categories).toEqual([
      { category: 'marketing', currency: 'INR', billable: 10, cost: 8.5 },
      { category: 'utility', currency: 'INR', billable: 5, cost: 0.75 },
    ]);
    expect(summary.firstDay).toBe(TODAY);
    expect(summary.totals).toEqual([{ currency: 'INR', billable: 15, cost: 9.25 }]);
    expect(summary.free).toEqual({ customerService: 1, entryPoint: 0, other: 0 });
    expect(summary.syncedAt).not.toBeNull();
    // The wizard's own-rate line: admins get it, agents (RLS) do not.
    expect(await withTenant(as(A, admin, 'admin'), (tx) => ownRateEstimate(tx, A, 'marketing', { IN: 100, GB: 10 })))
      .toEqual({ currency: 'INR', total: 93.5, pricedRecipients: 110, days: 30 });
    expect(await withTenant(as(A, agent, 'agent'), (tx) => ownRateEstimate(tx, A, 'marketing', { IN: 100 }))).toBeNull();
  });
});
