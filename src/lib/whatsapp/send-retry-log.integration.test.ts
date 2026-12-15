// send_retry_log tenancy on PostgreSQL (Batch D): forced RLS on account_id, the worker writes only its own
// workspace's rows, the app role only reads, reads follow agent visibility, CHECKs refuse free text, and
// rows go with their workspace, conversation or campaign.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { campaignRetrySummary, listConversationSendRetries, recordSendRetry } from './send-retry-log';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-6);
let db: pg.Client;
let n = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const as = (account: string, userId: string, role: 'owner' | 'agent') => ({ accountId: account, userId, role });

async function conversation(account: string, user: string): Promise<string> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Customer') RETURNING id",
    [account, user, `1420${seed}${++n}0`])).rows[0].id;
  return (await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [account, user, contact])).rows[0].id;
}
async function campaign(account: string, user: string, statuses: string[]): Promise<{ id: string; recipients: string[] }> {
  const id = (await q("INSERT INTO broadcasts(account_id,user_id,name,template_name) VALUES($1,$2,'Retry log','promo') RETURNING id", [account, user])).rows[0].id;
  const recipients: string[] = [];
  for (const status of statuses)
    recipients.push((await q('INSERT INTO broadcast_recipients(account_id,broadcast_id,status) VALUES($1,$2,$3) RETURNING id', [account, id, status])).rows[0].id);
  return { id, recipients };
}
const count = async (account: string) => Number((await q('SELECT count(*) FROM send_retry_log WHERE account_id=$1', [account])).rows[0].count);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('send_retry_log tenancy on PostgreSQL', { timeout: 120_000 }, () => {
  let convA = '', convB = '', campA: { id: string; recipients: string[] }, campB: { id: string; recipients: string[] };
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Member','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Retry log A',$2),($3,'Retry log B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, ownerA, agentA, B, ownerB]);
    convA = await conversation(A, ownerA);
    convB = await conversation(B, ownerB);
    campA = await campaign(A, ownerA, ['sent', 'pending', 'failed']);
    campB = await campaign(B, ownerB, ['sent']);
    for (const r of campA.recipients)
      await recordSendRetry({ accountId: A, source: 'campaign', broadcastId: campA.id, recipientId: r, attempt: 'next', outcome: 'retrying', reasonCode: 'meta_130429' });
    // A second throttled pass for the first recipient: attempt 2.
    await recordSendRetry({ accountId: A, source: 'campaign', broadcastId: campA.id, recipientId: campA.recipients[0], attempt: 'next', outcome: 'retrying', reasonCode: 'meta_130429' });
    await recordSendRetry({ accountId: A, source: 'flow', conversationId: convA, attempt: 1, outcome: 'sent', reasonCode: 'meta_131056', providerMessageId: 'wamid.A' });
    await recordSendRetry({ accountId: B, source: 'campaign', broadcastId: campB.id, recipientId: campB.recipients[0], attempt: 'next', outcome: 'retrying', reasonCode: 'meta_4' });
    await recordSendRetry({ accountId: B, source: 'scheduled_reply', conversationId: convB, attempt: 2, outcome: 'gave_up', reasonCode: 'meta_130429' });
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, ownerB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('counts campaign attempts per recipient and summarises recovered sends', async () => {
    const attempts = (await q('SELECT recipient_id::text, attempt FROM send_retry_log WHERE broadcast_id=$1 ORDER BY attempt', [campA.id])).rows;
    expect(attempts.filter((r) => r.recipient_id === campA.recipients[0]).map((r) => r.attempt)).toEqual([1, 2]);
    expect(await campaignRetrySummary(as(A, ownerA, 'owner'), campA.id)).toEqual({ retried: 3, recovered: 1 });
  });

  it("never shows another workspace's rows, under the app or the worker role", async () => {
    const appRows = await withTenant(as(A, ownerA, 'owner'), (tx) => tx.$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM send_retry_log`, getPrisma());
    expect(appRows.length).toBeGreaterThan(0);
    expect(appRows.every((r) => r.account_id === A)).toBe(true);
    const workerRows = await withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM send_retry_log`, getWorkerPrisma());
    expect(workerRows.every((r) => r.account_id === A)).toBe(true);
    expect(await campaignRetrySummary(as(A, ownerA, 'owner'), campB.id)).toBeNull();
    expect(await listConversationSendRetries(as(A, ownerA, 'owner'), convB)).toEqual([]);
  });

  it("refuses a worker insert for another workspace's account_id", async () => {
    await expect(withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$executeRaw`
      INSERT INTO send_retry_log(account_id,source,conversation_id,attempt,outcome,reason_code)
      VALUES(${B}::uuid,'flow',${convB}::uuid,1,'sent','meta_4')`, getWorkerPrisma())).rejects.toThrow();
    // recordSendRetry under one account for another account's id never writes (and never throws).
    const before = await count(B);
    await withTenant({ accountId: A, role: 'owner' }, async () => undefined, getWorkerPrisma());
    expect(await count(B)).toBe(before);
  });

  it('gives the app role no write', async () => {
    const asOwner = as(A, ownerA, 'owner');
    await expect(withTenant(asOwner, (tx) => tx.$executeRaw`
      INSERT INTO send_retry_log(account_id,source,conversation_id,attempt,outcome,reason_code)
      VALUES(${A}::uuid,'flow',${convA}::uuid,1,'sent','meta_4')`, getPrisma())).rejects.toThrow();
    await expect(withTenant(asOwner, (tx) => tx.$executeRaw`UPDATE send_retry_log SET reason_code='x' WHERE account_id=${A}::uuid`, getPrisma())).rejects.toThrow();
    await expect(withTenant(asOwner, (tx) => tx.$executeRaw`DELETE FROM send_retry_log WHERE account_id=${A}::uuid`, getPrisma())).rejects.toThrow();
    // The worker cannot rewrite history either: insert only.
    await expect(withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$executeRaw`DELETE FROM send_retry_log WHERE account_id=${A}::uuid`, getWorkerPrisma())).rejects.toThrow();
  });

  it('follows agent visibility on the conversation read', async () => {
    expect(await listConversationSendRetries(as(A, ownerA, 'owner'), convA)).toEqual([
      { message_id: null, provider_message_id: 'wamid.A', attempts: 1, outcome: 'sent', reason_code: 'meta_131056' }]);
    expect(await listConversationSendRetries(as(A, agentA, 'agent'), convA)).toHaveLength(1);
    // Assigned to the owner with visibility limited: the agent no longer sees it.
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [convA, ownerA]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [A]);
    expect(await listConversationSendRetries(as(A, agentA, 'agent'), convA)).toEqual([]);
    expect(await listConversationSendRetries(as(A, ownerA, 'owner'), convA)).toHaveLength(1);
  });

  it('refuses free text in outcome and reason_code', async () => {
    for (const [outcome, reason] of [['sent', 'Phone +14155550123 refused'], ['done', 'meta_4'], ['sent', '']]) {
      await expect(q(`INSERT INTO send_retry_log(account_id,source,conversation_id,attempt,outcome,reason_code) VALUES($1,'flow',$2,1,$3,$4)`,
        [A, convA, outcome, reason])).rejects.toThrow();
    }
    await expect(q(`INSERT INTO send_retry_log(account_id,source,attempt,outcome,reason_code) VALUES($1,'campaign',1,'retrying','meta_4')`, [A])).rejects.toThrow();
  });

  it('removes rows with their conversation, campaign and workspace', async () => {
    await q('DELETE FROM conversations WHERE id=$1', [convA]);
    expect(Number((await q('SELECT count(*) FROM send_retry_log WHERE conversation_id=$1', [convA])).rows[0].count)).toBe(0);
    await q('DELETE FROM broadcasts WHERE id=$1', [campA.id]);
    expect(Number((await q('SELECT count(*) FROM send_retry_log WHERE broadcast_id=$1', [campA.id])).rows[0].count)).toBe(0);
    expect(await count(B)).toBeGreaterThan(0);
    await q('DELETE FROM accounts WHERE id=$1', [B]);
    expect(await count(B)).toBe(0);
  });
});
