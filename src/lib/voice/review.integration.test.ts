// ca1-e: one AI call on PostgreSQL as the app role: its details, transcript and recording, who gets them, and the audit row
// that must exist before a word or a byte leaves.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases } from '@/lib/db/prisma';
import { auditVoiceReview, openVoiceRecording, readVoiceTranscript, TRANSCRIPT_PAGE, voiceCallDetail } from './review';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), mateA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, mateA, ownerB];
const as = (userId: string, role: AccountRole = 'agent', accountId = A) => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), admin = as(adminA, 'admin'), agent = as(agentA), mate = as(mateA), otherOwner = as(ownerB, 'owner', B);
const missing = { code: 'not_found', status: 404 };
const VIEWED = 'voice.transcript.viewed', PLAYED = 'voice.recording.played';

let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
/** An ended browser test of agentA: agentA, the owner and the admin may see it, mateA may not. */
async function call(o: { status?: 'completed' | 'in_progress'; turns?: number; reason?: string | null; daysAgo?: number; account?: string } = {}): Promise<string> {
  const status = o.status ?? 'completed', account = o.account ?? A;
  const [{ id }] = await q(`INSERT INTO voice_calls(account_id,channel,direction,status,livekit_call_id,provider_call_id,max_call_seconds,language,started_at,answered_at,ended_at,ended_by,end_reason,started_by)
    SELECT $1,'web_test','inbound',$2,$3,$4,300,'hi-IN',t,t,CASE WHEN $2 = 'completed' THEN t + interval '30 seconds' END,'caller',$5,$6 FROM (SELECT now() - make_interval(days => $7::int, mins => 5) AS t) x RETURNING id`,
  [account, status, `app_${randomUUID()}`, `prov_${randomUUID()}`, o.reason === undefined ? 'caller_hung_up' : o.reason, account === A ? agentA : ownerB, o.daysAgo ?? 0]);
  await q(`INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content,started_ms) SELECT $1,$2,n,CASE WHEN n % 2 = 0 THEN 'agent' ELSE 'caller' END,'words ' || n,n * 1000
    FROM generate_series(0, $3::int - 1) n`, [account, id, o.turns ?? 0]);
  return id;
}
const record = async (id: string, status: 'pending' | 'ready' | 'failed') => (await q(`INSERT INTO voice_call_recordings(account_id,call_id,status,mime_type,byte_size,duration_seconds,ready_at,upload_expires_at)
  VALUES($1,$2,$3::text,'audio/ogg',500,28,CASE WHEN $3::text='ready' THEN now() END,now()) RETURNING id`, [A, id, status]))[0].id as string;
const audits = (id: string) => q('SELECT user_id, action, metadata FROM audit_logs WHERE account_id=ANY($1::uuid[]) AND resource_id=$2 ORDER BY created_at', [[A, B], id]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('one AI call on PostgreSQL (ca1-e)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Voice test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Voice A',$2),($3,'Voice B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($6,$7,'owner')", [A, ownerA, adminA, agentA, mateA, B, ownerB]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });
  afterEach(async () => {
    for (const table of ['voice_calls', 'voice_call_recordings', 'voice_settings', 'role_permission_restrictions', 'audit_logs'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });

  it('gives the details, with an unknown reason as "technical" and no provider or room id', async () => {
    const id = await call({ turns: 2, reason: 'sarvam_exploded' });
    await record(id, 'ready');
    const detail = await voiceCallDetail(agent, id);
    expect(detail).toMatchObject({ id, kind: 'voice', duration_seconds: 30, language: 'hi-IN', ended_by: 'caller', reason: 'technical', recording: 'ready', recording_seconds: 28,
      has_transcript: true, past_keeping_time: false, can_review: true, can_delete: false });
    expect(JSON.stringify(detail)).not.toMatch(/sarvam|prov_|app_|words/);
    expect(await voiceCallDetail(owner, await call())).toMatchObject({ reason: 'caller_hung_up', has_transcript: false, recording: 'none', can_delete: true });
    // Looking at the details is not reading the words.
    expect(await audits(id)).toEqual([]);
  });

  it('says what the member may do from the live permissions', async () => {
    const id = await call();
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'agent','voice.review',$2),($1,'admin','voice.settings',$2)", [A, ownerA]);
    expect(await voiceCallDetail(agent, id)).toMatchObject({ can_review: false, can_delete: false });
    expect(await voiceCallDetail(admin, id)).toMatchObject({ can_review: true, can_delete: false });
    expect(await voiceCallDetail(owner, id)).toMatchObject({ can_review: true, can_delete: true });
  });

  it("measures the keeping time with the workspace's own days, 90 without settings", async () => {
    const recent = await call({ daysAgo: 40 }), old = await call({ daysAgo: 91 });
    expect([(await voiceCallDetail(owner, recent)).past_keeping_time, (await voiceCallDetail(owner, old)).past_keeping_time]).toEqual([false, true]);
    await q('INSERT INTO voice_settings(account_id,retention_days) VALUES($1,30)', [A]);
    expect((await voiceCallDetail(owner, recent)).past_keeping_time).toBe(true);
  });

  it('is not found for a member who may not see the call, for another workspace and for an unknown id, with nothing audited', async () => {
    const id = await call({ turns: 1 });
    await record(id, 'ready');
    for (const [ctx, target] of [[mate, id], [otherOwner, id], [owner, randomUUID()]] as const) {
      await expect(voiceCallDetail(ctx, target)).rejects.toMatchObject(missing);
      await expect(readVoiceTranscript(ctx, target, 0)).rejects.toMatchObject(missing);
      await expect(openVoiceRecording(ctx, target)).rejects.toMatchObject(missing);
    }
    expect(await audits(id)).toEqual([]);
  });

  it('reads the words in order, a page at a time, audited once per member', async () => {
    const id = await call({ turns: TRANSCRIPT_PAGE + 2 });
    const first = await readVoiceTranscript(agent, id, 0);
    expect([first.turns.length, first.turns[1], first.next_seq]).toEqual([TRANSCRIPT_PAGE,
      { seq: 1, speaker: 'caller', content: 'words 1', language: null, started_ms: 1000, interrupted: false }, TRANSCRIPT_PAGE]);
    const rest = await readVoiceTranscript(agent, id, first.next_seq!);
    expect([rest.turns.map((t) => t.seq), rest.next_seq]).toEqual([[TRANSCRIPT_PAGE, TRANSCRIPT_PAGE + 1], null]);
    await readVoiceTranscript(owner, id, 0);
    expect(await audits(id)).toEqual([{ user_id: agentA, action: VIEWED, metadata: {} }, { user_id: ownerA, action: VIEWED, metadata: {} }]);
  });

  it('gives no words and writes no audit row while the call runs, or when none are stored', async () => {
    for (const id of [await call({ status: 'in_progress', turns: 3 }), await call()]) {
      expect(await readVoiceTranscript(owner, id, 0)).toEqual({ turns: [], next_seq: null });
      expect(await audits(id)).toEqual([]);
    }
    expect(await voiceCallDetail(owner, await call({ status: 'in_progress', turns: 3 }))).toMatchObject({ has_transcript: false, duration_seconds: null });
  });

  it('opens a finished recording only', async () => {
    const ready = await call(), id = await record(ready, 'ready');
    expect(await openVoiceRecording(agent, ready)).toEqual({ id, mime_type: 'audio/ogg', byte_size: 500 });
    for (const status of ['pending', 'failed'] as const) {
      const other = await call();
      await record(other, status);
      await expect(openVoiceRecording(owner, other)).rejects.toMatchObject(missing);
    }
    await q('DELETE FROM voice_calls WHERE id=$1', [ready]);
    await expect(openVoiceRecording(owner, ready)).rejects.toMatchObject(missing);
  });

  it('writes one row for the many requests of one play, also when they arrive together, and a new one after five minutes', async () => {
    const id = await call();
    // An agent cannot read audit rows: without the worker role each request would write its own.
    // Hold back every audit insert until both requests have looked for an earlier row and wait: only one may write.
    await q('BEGIN');
    await q('LOCK TABLE audit_logs IN SHARE ROW EXCLUSIVE MODE');
    const together = Promise.all([auditVoiceReview(agent, id, PLAYED), auditVoiceReview(agent, id, PLAYED)]);
    try {
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM pg_locks WHERE NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())')).toHaveLength(2), { timeout: 5_000 });
    } finally {
      await q('COMMIT');
    }
    await together;
    await auditVoiceReview(agent, id, PLAYED);
    expect(await audits(id)).toEqual([{ user_id: agentA, action: PLAYED, metadata: {} }]);
    await auditVoiceReview(agent, id, VIEWED);
    await auditVoiceReview(owner, id, PLAYED);
    expect(await audits(id)).toHaveLength(3);
    await q("UPDATE audit_logs SET created_at = now() - interval '6 minutes' WHERE account_id=$1", [A]);
    await auditVoiceReview(agent, id, PLAYED);
    expect(await audits(id)).toHaveLength(4);
  });
});
