// v3.0-a: the AI summary note of a resolve (RESOLVE_SUMMARY_ENABLED) on a real PostgreSQL: queued once per resolve,
// written once, and skipped whenever something changed since. The AI call itself is mocked.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ runAiTask: vi.fn() }));
vi.mock('@/lib/ai/task', () => ({ runAiTask: h.runAiTask }));

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { resolveWithFollowUps } from './conversation-actions';
import { handleResolveSummaryJob, summaryNoteId } from './resolve-summary';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
type Actor = Required<Omit<TenantContext, 'clientIp'>>;
const asAgent: Actor = { accountId: A, userId: agentA, role: 'agent' };
const asOwner: Actor = { accountId: A, userId: ownerA, role: 'owner' };
const seed = String(Date.now()).slice(-7);
let db: pg.Client;
let n = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

async function chat(messages: number): Promise<string> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Summary') RETURNING id", [A, ownerA, `92${seed}${100 + ++n}`])).rows[0].id;
  const id = (await q("INSERT INTO conversations(account_id,user_id,contact_id,status) VALUES($1,$2,$3,'open') RETURNING id::text", [A, ownerA, contact])).rows[0].id;
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
    SELECT $1,$2,CASE WHEN g % 2 = 0 THEN 'agent' ELSE 'customer' END,'text','line ' || g, now() - (g || ' minutes')::interval FROM generate_series(1,$3::int) g`, [A, id, messages]);
  return id;
}
const resolve = (id: string, actor = asAgent) => withTenant(actor, (tx) => resolveWithFollowUps(tx, A, [id], { bulk: false }), getPrisma());
const reopen = (id: string) => q("UPDATE conversations SET status='open' WHERE id=$1", [id]);
const jobs = async (id: string) => (await q("SELECT payload, dedupe_key, max_attempts FROM jobs WHERE type='inbox.resolve_summary' AND payload->>'conversationId'=$1 ORDER BY created_at, dedupe_key", [id])).rows;
const notes = async (id: string) => (await q('SELECT id::text, author_id::text, body, mentions, deleted_at FROM conversation_notes WHERE conversation_id=$1', [id])).rows;
const setting = (on: boolean) => q(`INSERT INTO workspace_inbox_settings(account_id,resolve_summary_enabled) VALUES($1,$2)
  ON CONFLICT (account_id) DO UPDATE SET resolve_summary_enabled=EXCLUDED.resolve_summary_enabled`, [A, on]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI summary note on resolve (v3.0-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Summary','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Summary A',$2),($3,'Summary B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, ownerA, agentA, B, ownerB]);
  });
  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('RESOLVE_SUMMARY_ENABLED', 'true');
    h.runAiTask.mockReset().mockResolvedValue({ ok: true, value: { summary: 'Asked about delivery.', nextSteps: ['Call back'] } });
    await setting(true);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('queues one job per resolve, ids only, for 6 messages or more', async () => {
    const short = await chat(5);
    expect((await resolve(short)).summaryQueued).toBe(0);
    expect(await jobs(short)).toEqual([]);
    const id = await chat(6);
    expect((await resolve(id)).summaryQueued).toBe(1);
    expect((await resolve(id)).summaryQueued).toBe(0);
    expect(await jobs(id)).toEqual([{ payload: { conversationId: id, cycle: 0 }, dedupe_key: `resolve-summary:${A}:${id}:0`, max_attempts: 3 }]);
    await reopen(id);
    expect((await resolve(id)).summaryQueued).toBe(1);
    expect((await jobs(id)).map((job) => job.payload.cycle).sort()).toEqual([0, 1]);
  });

  it('queues nothing unless the workspace asked for summaries', async () => {
    await setting(false);
    const id = await chat(6);
    expect((await resolve(id)).summaryQueued).toBe(0);
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
    await reopen(id);
    expect((await resolve(id)).summaryQueued).toBe(0);
    expect(await jobs(id)).toEqual([]);
  });

  it('writes one private note by the member who resolved, and a retry neither writes nor asks again', async () => {
    const id = await chat(6);
    await resolve(id);
    await handleResolveSummaryJob(A, { conversationId: id, cycle: 0 });
    const [note, ...more] = await notes(id);
    expect(more).toEqual([]);
    expect(note).toMatchObject({ id: summaryNoteId(A, id, 0), author_id: agentA, mentions: [], deleted_at: null });
    expect(note.body).toBe('AI summary (written when the chat was resolved)\nAsked about delivery.\n- Call back');
    await handleResolveSummaryJob(A, { conversationId: id, cycle: 0 });
    // Deleted by a person: it stays deleted.
    await q('UPDATE conversation_notes SET deleted_at=now() WHERE id=$1', [note.id]);
    await handleResolveSummaryJob(A, { conversationId: id, cycle: 0 });
    expect(await notes(id)).toHaveLength(1);
    expect(h.runAiTask).toHaveBeenCalledTimes(1);
    // The workspace's setting asked, so it never counts toward the resolving member's AI limit (backlog 367).
    expect(h.runAiTask.mock.calls[0][0]).toMatchObject({ memberId: null });
    expect((await q('SELECT count(*)::int AS n FROM notifications WHERE conversation_id=$1', [id])).rows[0].n).toBe(0);
    // Row-level security: another workspace does not see it, even by id.
    expect(await withTenant({ accountId: B, userId: ownerB, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM conversation_notes WHERE id=${note.id}::uuid`, getPrisma())).toEqual([]);
  });

  it('drops the note when the chat is reopened while the AI writes', async () => {
    const id = await chat(6);
    await resolve(id);
    h.runAiTask.mockImplementation(async () => { await reopen(id); return { ok: true, value: { summary: 'Late.', nextSteps: [] } }; });
    await handleResolveSummaryJob(A, { conversationId: id, cycle: 0 });
    expect(await notes(id)).toEqual([]);
  });

  it.each([
    ['the chat was reopened', (id: string) => reopen(id)],
    ['it is another resolve by now', async (id: string) => { await reopen(id); await resolve(id); }],
    ['the workspace turned summaries off', () => setting(false)],
    ['the switch went off', async () => { vi.stubEnv('RESOLVE_SUMMARY_ENABLED', ''); }],
    ['the member may no longer work on chats', () => q("UPDATE account_memberships SET role='viewer' WHERE account_id=$1 AND user_id=$2", [A, agentA])],
    ['the member left the workspace', () => q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, agentA])],
  ])('asks nothing and writes nothing when %s', async (_name, change) => {
    const id = await chat(6);
    await resolve(id);
    try {
      await change(id);
      await handleResolveSummaryJob(A, { conversationId: id, cycle: 0 });
      expect(h.runAiTask).not.toHaveBeenCalled();
      expect(await notes(id)).toEqual([]);
    } finally {
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent') ON CONFLICT (account_id,user_id) DO UPDATE SET role='agent'", [A, agentA]);
    }
  });

  it('never gives the AI a message hidden from the team, even when an owner resolved', async () => {
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    const id = await chat(8);
    await q("UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE conversation_id=$1 AND content_text='line 3'", [id, ownerA]);
    await resolve(id, asOwner);
    await handleResolveSummaryJob(A, { conversationId: id, cycle: 0 });
    const sent = JSON.stringify(h.runAiTask.mock.calls[0][0].untrusted);
    expect(sent).toContain('line 2');
    expect(sent).not.toContain('line 3');
  });
});
