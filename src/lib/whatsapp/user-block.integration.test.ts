// spam-a on PostgreSQL: an admin's "Block on WhatsApp" is one row, one job and one audit row, the job calls Meta at most
// once per request, and an unclear answer is never tried again by itself. Meta is a fake.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { encrypt } from './encryption';
import { readWhatsAppBlock, requestWhatsAppBlock, type BlockAction } from './user-block';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const asOwner = { accountId: A, userId: ownerA, role: 'owner' as const };
const asAgent = { accountId: A, userId: agentA, role: 'agent' as const };
const asOwnerB = { accountId: B, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-8);
let db: pg.Client, serial = 0, number = '', phone = '', chat = '', contact = '';
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const meta = vi.fn();
const logs: unknown[] = [];
const listed = (list: 'added_users' | 'removed_users') => async () =>
  new Response(JSON.stringify({ block_users: { [list]: [{ input: `+${phone}`, wa_id: phone }] } }), { status: 200 });

const request = (action: BlockAction = 'block', ctx: TenantContext = asOwner, id = chat) => withTenant(ctx, (tx) => requestWhatsAppBlock(tx, ctx, id, action));
const state = (ctx: TenantContext = asOwner) => withTenant(ctx, (tx) => readWhatsAppBlock(tx, ctx.accountId, chat));
const jobs = () => q("SELECT * FROM jobs WHERE type='whatsapp.block_user' AND tenant_id=$1 ORDER BY created_at,dedupe_key", [A]) as Promise<Job[]>;
const runLast = async () => handleJob((await jobs()).at(-1)!);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Block on WhatsApp on PostgreSQL (spam-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, ownerB]) await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Block','test-only-hash')", [id, `${id}@example.invalid`]);
    for (const [account, user] of [[A, ownerA], [B, ownerB]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Block',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, agentA]);
    number = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id)
      VALUES($1,$2,$3,$4,'connected','Line',$5) RETURNING id`, [A, ownerA, `73${seed}`, encrypt('test-only-token'), `74${seed}`]))[0].id;
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_BLOCK_USERS_ENABLED', 'true');
    vi.stubGlobal('fetch', meta);
    phone = `9197${seed}${++serial}`;
    meta.mockReset().mockImplementation(listed('added_users'));
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    await q("DELETE FROM jobs WHERE tenant_id=$1", [A]);
    contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Block') RETURNING id", [A, ownerA, phone]))[0].id;
    chat = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contact, number]))[0].id;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','private words',now()-interval '1 hour')", [A, chat]);
  });
  afterEach(() => {
    const text = JSON.stringify(logs);
    for (const secret of [phone, 'private words', 'test-only-token']) expect(text).not.toContain(secret);
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('a request is one row, one job without the number, and one audit row; a second one waits', async () => {
    expect(await state()).toEqual({ state: 'none', error_code: null });
    expect(await request()).toEqual({ state: 'blocking' });
    expect(await state()).toEqual({ state: 'blocking', error_code: null });
    expect(await request()).toEqual({ refused: 'in_progress' });
    const queued = await jobs();
    expect(queued).toMatchObject([{ max_attempts: 1, payload: { blockId: expect.any(String), attempt: 1 } }]);
    expect(Object.keys(queued[0].payload)).toHaveLength(2);
    expect(await q("SELECT action,user_id,metadata FROM audit_logs WHERE resource_id=$1", [contact])).toEqual([
      { action: 'whatsapp.block_requested', user_id: ownerA, metadata: { conversation_id: chat, whatsapp_config_id: number } }]);
  });
  it('calls Meta once, also when the job runs again or is an old one, then unblocks', async () => {
    await request();
    await Promise.all([runLast(), runLast()]);
    await runLast();
    expect(meta).toHaveBeenCalledTimes(1);
    expect(meta.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', block_users: [{ user: `+${phone}` }] }) });
    expect(await state()).toEqual({ state: 'blocked', error_code: null });
    const [first] = await jobs();
    meta.mockImplementation(listed('removed_users'));
    expect(await request('unblock')).toEqual({ state: 'unblocking' });
    await handleJob(first);
    expect(meta).toHaveBeenCalledTimes(1);
    await runLast();
    expect(meta.mock.calls[1][1].method).toBe('DELETE');
    expect(await state()).toEqual({ state: 'unblocked', error_code: null });
  });
  it('an unclear answer stays unknown until an admin asks again', async () => {
    meta.mockRejectedValueOnce(new Error('timeout'));
    await request();
    await runLast();
    await runLast();
    expect(await state()).toEqual({ state: 'unknown', error_code: null });
    expect(meta).toHaveBeenCalledTimes(1);
    expect(await jobs()).toHaveLength(1);
    expect(await request()).toEqual({ state: 'blocking' });
    expect((await jobs()).map((job) => job.payload.attempt)).toEqual([1, 2]);
    await runLast();
    expect(await state()).toMatchObject({ state: 'blocked' });
  });
  it('names a refusal, and reads a request without an end as unknown', async () => {
    meta.mockImplementationOnce(async () => new Response(JSON.stringify({ error: { code: 139100 }, block_users: { failed_users: [{ input: `+${phone}`, errors: [{ code: 139101 }] }] } }), { status: 400 }));
    await request();
    await runLast();
    expect(await state()).toEqual({ state: 'failed', error_code: 'limit_reached' });
    await request();
    await q("UPDATE whatsapp_user_blocks SET state='calling',requested_at=now()-interval '11 minutes' WHERE contact_id=$1", [contact]);
    expect(await state()).toMatchObject({ state: 'unknown' });
    expect(await request()).toEqual({ state: 'blocking' });
  });
  it('refuses after 24 hours with no job, but still unblocks', async () => {
    await q("UPDATE messages SET created_at=now()-interval '25 hours' WHERE conversation_id=$1", [chat]);
    expect(await request()).toEqual({ refused: 'window_closed' });
    expect(await jobs()).toEqual([]);
    expect(await request('unblock')).toEqual({ state: 'unblocking' });
  });
  it('calls nothing once the switch is off or the number is disconnected', async () => {
    await request();
    vi.stubEnv('WHATSAPP_BLOCK_USERS_ENABLED', '');
    await runLast();
    expect(await state()).toEqual({ state: 'failed', error_code: 'disabled' });
    vi.stubEnv('WHATSAPP_BLOCK_USERS_ENABLED', 'true');
    await request();
    // An admin's disconnect clears the token (isNumberDisconnected).
    await q("UPDATE whatsapp_config SET status='disconnected',access_token='' WHERE id=$1", [number]);
    try { await runLast(); } finally { await q("UPDATE whatsapp_config SET status='connected',access_token=$2 WHERE id=$1", [number, encrypt('test-only-token')]); }
    expect(await state()).toEqual({ state: 'failed', error_code: 'not_connected' });
    expect(meta).not.toHaveBeenCalled();
  });
  it('belongs to its workspace: others see and change nothing, an agent cannot write, the worker keeps to its tenant', async () => {
    expect(await request('block', asOwnerB)).toBeNull();
    expect(await state(asOwnerB)).toBeNull();
    await expect(request('block', asAgent)).rejects.toThrow();
    expect(await jobs()).toEqual([]);
    await request();
    const count = (ctx: TenantContext) => withTenant(ctx, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM whatsapp_user_blocks`);
    expect((await count(asOwnerB))[0].n).toBe(0);
    await expect(withTenant(asOwnerB, (tx) => tx.$executeRaw`INSERT INTO whatsapp_user_blocks(account_id,contact_id,whatsapp_config_id,action,state)
      VALUES(${A}::uuid,${contact}::uuid,${number}::uuid,'block','queued')`)).rejects.toThrow();
    expect(await withTenant({ accountId: B, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE whatsapp_user_blocks SET state='done'`, getWorkerPrisma())).toBe(0);
  });
});
