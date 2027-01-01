// v2.0-e2 call transcripts on PostgreSQL with object storage and the speech provider faked: queueing with a finished
// recording, the job and its metering, asking again, deletion, and who may read what.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>(), reads: [] as string[], down: false, deleteFails: false }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...await original<typeof import('@/lib/storage/server')>(),
  storageConfigured: () => true,
  isMissingObject: (error: { name?: string }) => error?.name === 'NoSuchKey',
  putPrivateObjectOnce: async (key: string, body: Uint8Array) => { store.objects.set(key, new Uint8Array(body)); return 'stored'; },
  getPrivateObject: async (key: string) => {
    store.reads.push(key);
    if (store.down) throw new Error(`storage down for ${key}`);
    const body = store.objects.get(key);
    if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    return { body: new Response(body as Uint8Array<ArrayBuffer>).body!, size: body.byteLength };
  },
  deletePrivateObjects: async (keys: string[]) => { if (store.deleteFails) throw new Error('storage down'); for (const key of keys) store.objects.delete(key); },
}));

import { createFakeTransport, setAiTransportForTests, type FakeTransport } from '@/lib/ai/providers/fake';
import { AiMemberLimitError } from '@/lib/ai/member-limits';
import { TranscribeError } from '@/lib/ai/transcribe';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { callRecordingKey } from '@/lib/storage/policy';
import type { Member } from './call-actions';
import { listCalls, parseCallFilter } from './call-list';
import { CallError } from './errors';
import { auditPlayback, completeRecording, deleteRecording, finalizeRecording, saveRecordingSettings, startRecording, storeChunk, sweepCallRecordings } from './recordings';
import { enqueueCallTranscript, handleCallTranscribeJob, readTranscript, requireCallTranscriptRoom } from './transcripts';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SPOKEN = 'my secret order number is seven';
const ENV = { WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_RECORDING_ENABLED: 'true', AI_ENABLED: '', AI_TRANSCRIBE_PROVIDER: 'openai',
  AI_TRANSCRIBE_API_KEY: 'test-only-key', AI_TRANSCRIBE_MODEL: 'test-speech', VOICE_TRANSCRIPTS_ENABLED: '' };
const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), scopedA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, scopedA, ownerB];
const seed = String(Date.now()).slice(-8);
const as = (userId: string, role: Member['role'] = 'agent', accountId = A): Member => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), agent = as(agentA), scoped = as(scopedA), other = as(ownerB, 'owner', B);
/** A WebM file by its first bytes. */
const AUDIO = new Uint8Array(4_000);
AUDIO.set([0x1a, 0x45, 0xdf, 0xa3]);

let db: pg.Client;
let number: string;
let seq = 0;
const transcribe = vi.fn<NonNullable<FakeTransport['transcribe']>>();
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const rowOf = (recordingId: string) => one('SELECT * FROM whatsapp_call_transcripts WHERE recording_id=$1', [recordingId]);
const jobsOf = (recordingId: string) => all("SELECT id, payload, dedupe_key, max_attempts, lane_key FROM jobs WHERE type='whatsapp.call_transcribe' AND payload->>'recordingId'=$1 ORDER BY created_at", [recordingId]);
const audits = (action: string) => all('SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action=$2', [A, action]);
const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => (error instanceof CallError ? error.code : String(error)));
const settings = (on: boolean) => saveRecordingSettings(owner, { mode: 'all', retention_days: 90, consent_confirmed: true, notice_enabled: false, notice_text: null, transcripts_enabled: on });
const run = (recordingId: string, request = 1, attempts = 1) => handleCallTranscribeJob(A, { recordingId, request }, { attempts, maxAttempts: 3 });
const ask = (recordingId: string, requestedBy: string | null = agentA, accountId = A) => enqueueCallTranscript({ accountId, recordingId, requestedBy });
const usage = () => all('SELECT mode, total_tokens, conversation_id::text AS conversation FROM ai_usage_log WHERE account_id=$1', [A]);
const quarters = async () => Number((await one("SELECT COALESCE(sum(value),0) AS n FROM usage_counters WHERE account_id=$1 AND metric='ai_credit_quarters'", [A])).n);

async function recorded() {
  const contact = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, `+9155${String(++seq).padStart(3, '0')}${seed.slice(-5)}`, 'Recorded'])).id as string;
  const conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contact, number])).id as string;
  const call = (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,started_at,accepted_at,last_event_at)
    VALUES($1,$2,$3,'inbound','accepted',$4,$5,$6,now(),now(),now()) RETURNING id`, [A, number, `wacid.v2e2.${seed}.${seq}`, contact, conversation, agentA])).id as string;
  const started = await startRecording(agent, call, { mimeType: 'audio/webm', manual: false });
  if (!started.recording) throw new Error(started.reason);
  for (const index of [0, 1]) await storeChunk(agent, call, index, AUDIO.slice(index * 2_000, (index + 1) * 2_000));
  await db.query("UPDATE whatsapp_calls SET status='completed', ended_at=now(), duration_seconds=8 WHERE id=$1", [call]);
  await completeRecording(agent, call, { partial: false });
  return { call, contact, conversation, id: started.recording_id };
}
/** A finished recording, with its transcript queued when the workspace has them on. */
async function ready() {
  const r = await recorded();
  await finalizeRecording(A, r.id);
  return r;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('call transcripts on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Transcript test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Text A',$2),($3,'Text B',$4)", [A, ownerA, B, ownerB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')", [A, ownerA, agentA, scopedA, B, ownerB]);
    number = (await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected') RETURNING id", [A, ownerA, `5${seed}`])).id;
    // scopedA may work on no number at all.
    await db.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
  });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    store.objects.clear(); store.reads = []; store.down = false; store.deleteFails = false;
    transcribe.mockReset().mockResolvedValue({ text: SPOKEN, language: 'en', usage: null, seconds: null });
    setAiTransportForTests({ ...createFakeTransport(), transcribe });
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await settings(true);
  });
  afterEach(async () => {
    setAiTransportForTests(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const table of ['whatsapp_call_recordings', 'whatsapp_call_recording_settings', 'whatsapp_calls', 'contacts', 'audit_logs', 'ai_usage_log', 'usage_events', 'usage_counters', 'ai_workspace_settings', 'workspace_inbox_settings'])
      await db.query(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
    await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
  });

  describe('queueing', () => {
    it('queues one row and one job with a finished recording, also when that step runs again', async () => {
      const r = await recorded();
      // The chunks cannot be deleted at first: the step before the purge has run, and runs again.
      store.deleteFails = true;
      await expect(finalizeRecording(A, r.id)).rejects.toThrow('storage down');
      expect(await rowOf(r.id)).toMatchObject({ status: 'pending', requests: 1, call_id: r.call, requested_by: null });
      store.deleteFails = false;
      for (let i = 0; i < 2; i++) await finalizeRecording(A, r.id);
      expect(await jobsOf(r.id)).toMatchObject([{ payload: { recordingId: r.id, request: 1 }, dedupe_key: `call-transcribe:${r.id}:1`, max_attempts: 3, lane_key: 'call-transcribe' }]);
      expect(await audits('calls.transcript.requested')).toEqual([]);
    });

    it('queues nothing while the workspace, AI or the provider is off', async () => {
      await settings(false);
      const off = await ready();
      await settings(true);
      for (const name of ['AI_ENABLED', 'AI_TRANSCRIBE_PROVIDER']) {
        vi.stubEnv(name, 'off');
        expect(await rowOf((await ready()).id)).toBeUndefined();
        vi.stubEnv(name, ENV[name as keyof typeof ENV]);
      }
      expect(await rowOf(off.id)).toBeUndefined();
      expect(await all("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='whatsapp.call_transcribe'", [A])).toEqual([]);
      // Staff can ask for an older one by hand.
      expect(await ask(off.id)).toBe('queued');
    });

    it('a queueing error never stops a recording from settling', async () => {
      await db.query('REVOKE INSERT ON whatsapp_call_transcripts FROM bodhinox_worker');
      try {
        const r = await ready();
        expect(await one('SELECT status, (chunks_purged_at IS NOT NULL) AS purged FROM whatsapp_call_recordings WHERE id=$1', [r.id])).toEqual({ status: 'ready', purged: true });
        expect(await jobsOf(r.id)).toEqual([]);
      } finally { await db.query('GRANT INSERT ON whatsapp_call_transcripts TO bodhinox_worker'); }
    });

    it('a member can ask again after a failure, or when it got stuck, five times in all', async () => {
      const r = await ready();
      const fail = (code: string) => db.query("UPDATE whatsapp_call_transcripts SET status='failed', error_code=$2 WHERE recording_id=$1", [r.id, code]);
      expect(await ask(r.id)).toBe('exists');
      const stale = () => db.query("UPDATE whatsapp_call_transcripts SET updated_at=now() - interval '121 minutes' WHERE recording_id=$1", [r.id]);
      await stale();
      expect(await readTranscript(agent, r.call)).toMatchObject({ status: 'failed', error: 'timeout', can_request: true });
      // Its job still waits in the queue: no second one, and no request spent.
      expect(await ask(r.id)).toBe('exists');
      expect(await readTranscript(agent, r.call)).toMatchObject({ status: 'pending' });
      expect(await rowOf(r.id)).toMatchObject({ requests: 1 });
      await stale();
      await db.query("UPDATE jobs SET status='failed' WHERE type='whatsapp.call_transcribe' AND payload->>'recordingId'=$1", [r.id]);
      expect(await ask(r.id)).toBe('queued');
      await fail('too_long');
      expect(await ask(r.id)).toBe('exists');
      for (let request = 2; request < 5; request++) { await fail('unavailable'); expect(await ask(r.id)).toBe('queued'); }
      await fail('unavailable');
      expect(await ask(r.id, null)).toBe('exists');
      expect(await ask(r.id)).toBe('limit');
      expect(await readTranscript(agent, r.call)).toMatchObject({ status: 'failed', can_request: false });
      expect((await jobsOf(r.id)).map((job) => job.payload.request)).toEqual([1, 2, 3, 4, 5]);
      expect(await audits('calls.transcript.requested')).toHaveLength(4);
      await settings(false);
      expect(await ask(r.id)).toBe('not_available');
      expect(await ask(randomUUID())).toBe('not_available');
    });
  });

  describe('the job', () => {
    it('writes the call out, meters it once and logs nothing of it', async () => {
      const r = await ready();
      await run(r.id);
      expect(await rowOf(r.id)).toMatchObject({ status: 'ready', text: SPOKEN, language: 'en', provider: 'openai', model: 'test-speech', duration_seconds: 8 });
      expect(transcribe).toHaveBeenCalledExactlyOnceWith({ provider: 'openai', model: 'test-speech', mime: 'audio/webm', byteLength: 4_000 });
      expect(await usage()).toEqual([{ mode: 'transcribe', total_tokens: expect.any(Number), conversation: r.conversation }]);
      expect((await usage())[0].total_tokens).toBeGreaterThanOrEqual(8 * 32);
      expect(await quarters()).toBe(1);
      // Run again: done already. The worker died before storing it and the job runs again: no second charge.
      await run(r.id);
      expect(transcribe).toHaveBeenCalledOnce();
      await db.query("UPDATE whatsapp_call_transcripts SET status='pending', text=NULL WHERE recording_id=$1", [r.id]);
      await run(r.id, 2);
      expect(transcribe).toHaveBeenCalledOnce();
      await run(r.id);
      expect(await rowOf(r.id)).toMatchObject({ status: 'ready' });
      expect([await quarters(), (await usage()).length]).toEqual([1, 1]);
      const written = JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.error).mock.calls, await all('SELECT payload, last_error FROM jobs WHERE tenant_id=$1', [A]),
        await all('SELECT data FROM domain_events WHERE account_id=$1', [A]), await all('SELECT metadata FROM audit_logs WHERE account_id=$1', [A])]);
      for (const secret of [SPOKEN, callRecordingKey(A, r.id)]) expect(written).not.toContain(secret);
    });

    it('keeps a call without speech as empty, and drops an unreadable language', async () => {
      const r = await ready();
      transcribe.mockResolvedValue({ text: ' ', language: 'not a language', usage: null, seconds: null });
      await run(r.id);
      expect(await rowOf(r.id)).toMatchObject({ status: 'empty', text: null, language: null });
    });

    it("counts a transcript a member asked for toward their own limit, an automatic one toward nobody's (backlog 367)", async () => {
      vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
      await db.query('INSERT INTO ai_member_limits(account_id,user_id,monthly_tokens) VALUES($1,$2,1)', [A, agentA]);
      try {
        const automatic = await ready();
        await run(automatic.id);
        expect((await rowOf(automatic.id)).status).toBe('ready');
        await settings(false);
        const asked = await ready();
        await settings(true);
        expect(await ask(asked.id)).toBe('queued');
        await run(asked.id);
        expect(await rowOf(asked.id)).toMatchObject({ status: 'failed', error_code: 'member_limit' });
        expect(transcribe).toHaveBeenCalledOnce();
        await db.query('DELETE FROM ai_member_limits WHERE account_id=$1', [A]);
        expect(await ask(asked.id)).toBe('queued');
        await run(asked.id, 2);
        expect((await rowOf(asked.id)).status).toBe('ready');
        expect(await all("SELECT requested_by FROM usage_events WHERE account_id=$1 AND metric='ai_tokens' ORDER BY requested_by NULLS FIRST", [A])).toEqual([{ requested_by: null }, { requested_by: agentA }]);
      } finally {
        await db.query('DELETE FROM ai_member_limits WHERE account_id=$1', [A]);
      }
    });

    it("finds a member's own limit too small for this call before anything is queued (backlog 367)", async () => {
      const r = await ready();
      await db.query("UPDATE whatsapp_call_transcripts SET status='failed', error_code='member_limit' WHERE recording_id=$1", [r.id]);
      const { duration_seconds: seconds } = await one('SELECT duration_seconds FROM whatsapp_call_recordings WHERE id=$1', [r.id]);
      expect(seconds).toBeGreaterThan(0);
      // Exactly what the job holds for it: its audio tokens and the room for the text.
      const needed = seconds * 32 + 2_000;
      const room = (memberId = agentA, accountId = A) => requireCallTranscriptRoom(accountId, memberId, r.id);
      await db.query('INSERT INTO ai_member_limits(account_id,user_id,monthly_tokens) VALUES($1,$2,$3)', [A, agentA, needed - 1]);
      try {
        await expect(room()).rejects.toBeInstanceOf(AiMemberLimitError);
        expect([(await rowOf(r.id)).requests, (await jobsOf(r.id)).length]).toEqual([1, 1]);
        await expect(room(ownerA)).resolves.toBeUndefined();
        await expect(room(agentA, B)).resolves.toBeUndefined();
        await db.query('UPDATE ai_member_limits SET monthly_tokens=$2 WHERE account_id=$1', [A, needed]);
        await expect(room()).resolves.toBeUndefined();
        expect(await ask(r.id)).toBe('queued');
        vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
        await run(r.id, 2);
        expect(await rowOf(r.id)).toMatchObject({ status: 'ready', requests: 2 });
      } finally {
        await db.query('DELETE FROM ai_member_limits WHERE account_id=$1', [A]);
      }
    });

    it('makes no call over the AI budget, or when switched off after queueing', async () => {
      const r = await ready(), later = await ready();
      await db.query('INSERT INTO ai_workspace_settings(account_id,monthly_token_cap) VALUES($1,1000)', [A]);
      await run(r.id);
      expect(await rowOf(r.id)).toMatchObject({ status: 'failed', error_code: 'quota' });
      await settings(false);
      await run(later.id);
      expect(await rowOf(later.id)).toMatchObject({ status: 'failed', error_code: 'switched_off' });
      expect(transcribe).not.toHaveBeenCalled();
      expect(await quarters()).toBe(0);
    });

    it('counts each request against the AI budget, also after one that timed out', async () => {
      const r = await ready();
      transcribe.mockRejectedValue(new TranscribeError('timeout'));
      for (const attempt of [1, 2]) await expect(run(r.id, 1, attempt)).rejects.toThrow(/timeout/);
      await run(r.id, 1, 3);
      expect(await rowOf(r.id)).toMatchObject({ status: 'failed', error_code: 'timeout' });
      expect(await ask(r.id)).toBe('queued');
      await db.query('INSERT INTO ai_workspace_settings(account_id,monthly_token_cap) VALUES($1,1000)', [A]);
      transcribe.mockClear();
      await run(r.id, 2);
      expect(await rowOf(r.id)).toMatchObject({ status: 'failed', error_code: 'quota', requests: 2 });
      expect(transcribe).not.toHaveBeenCalled();
      // With room again, the next request is written out and costs one credit.
      await db.query('UPDATE ai_workspace_settings SET monthly_token_cap=NULL WHERE account_id=$1', [A]);
      transcribe.mockResolvedValue({ text: SPOKEN, language: 'en', usage: null, seconds: null });
      expect(await ask(r.id)).toBe('queued');
      await run(r.id, 3);
      expect(await rowOf(r.id)).toMatchObject({ status: 'ready' });
      expect(await quarters()).toBe(1);
    });

    it('counts the stale time from when the job starts', async () => {
      const r = await ready();
      await db.query("UPDATE whatsapp_call_transcripts SET updated_at=now() - interval '3 hours' WHERE recording_id=$1", [r.id]);
      transcribe.mockRejectedValueOnce(new TranscribeError('timeout'));
      await expect(run(r.id)).rejects.toThrow(/timeout/);
      expect(await readTranscript(agent, r.call)).toMatchObject({ status: 'pending' });
    });

    it('refuses a recording that is too long or too large before reading it, and says when the audio is gone', async () => {
      const long = await ready(), large = await ready(), gone = await ready();
      await db.query('UPDATE whatsapp_call_recordings SET duration_seconds=1201 WHERE id=$1', [long.id]);
      await db.query('UPDATE whatsapp_call_recordings SET byte_size=$2 WHERE id=$1', [large.id, 16 * 1024 * 1024 + 1]);
      store.objects.delete(callRecordingKey(A, gone.id));
      store.reads = [];
      for (const { id } of [long, large, gone]) await run(id);
      expect([(await rowOf(long.id)).error_code, (await rowOf(large.id)).error_code, (await rowOf(gone.id)).error_code]).toEqual(['too_long', 'too_large', 'media_missing']);
      expect(store.reads).toEqual([callRecordingKey(A, gone.id)]);
    });

    it('tries a passing problem again and gives up on the last attempt, repeating no message', async () => {
      const r = await ready();
      store.down = true;
      await expect(run(r.id)).rejects.toThrow(/^Call not written out: unavailable$/);
      store.down = false;
      transcribe.mockRejectedValueOnce(new TranscribeError('timeout'));
      await expect(run(r.id, 1, 2)).rejects.toThrow(/^Call not written out: timeout$/);
      expect(await rowOf(r.id)).toMatchObject({ status: 'pending' });
      transcribe.mockRejectedValueOnce(new TranscribeError('unavailable'));
      await run(r.id, 1, 3);
      expect(await rowOf(r.id)).toMatchObject({ status: 'failed', error_code: 'unavailable' });
      // A failure costs no credit.
      expect(await quarters()).toBe(0);
    });
  });

  describe('deletion', () => {
    it('goes with its recording, its call or its contact, and a job that finishes later writes nothing', async () => {
      const deletes: ((r: Awaited<ReturnType<typeof ready>>) => Promise<unknown>)[] = [
        (r) => deleteRecording(owner, r.call),
        async (r) => { await db.query("UPDATE whatsapp_call_recordings SET started_at=now() - interval '91 days' WHERE id=$1", [r.id]); await sweepCallRecordings(A); },
        (r) => db.query('DELETE FROM whatsapp_calls WHERE id=$1', [r.call]),
        (r) => db.query('DELETE FROM contacts WHERE id=$1', [r.contact]),
      ];
      for (const remove of deletes) {
        const done = await ready(), running = await ready();
        await run(done.id);
        await remove(done);
        expect(await rowOf(done.id)).toBeUndefined();
        transcribe.mockImplementationOnce(async () => { await remove(running); return { text: SPOKEN, language: 'en', usage: null, seconds: null }; });
        await run(running.id);
        expect(await rowOf(running.id)).toBeUndefined();
      }
    });
  });

  describe('access', () => {
    it('follows the recording: not for another workspace, a hidden number or a hidden chat', async () => {
      const r = await ready();
      await run(r.id);
      for (const member of [owner, agent]) expect(await readTranscript(member, r.call)).toMatchObject({ status: 'ready', text: SPOKEN, language: 'en', can_request: false });
      for (const member of [other, scoped]) expect(await codeOf(readTranscript(member, r.call))).toBe('not_found');
      expect(await codeOf(readTranscript({ ...agent, accountId: B }, r.call))).toBe('not_found');
      expect(await ask(r.id, ownerB, B)).toBe('not_available');
      await db.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [r.conversation, ownerA]);
      await db.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
      expect(await codeOf(readTranscript(agent, r.call))).toBe('not_found');
      const unfinished = await recorded();
      expect(await codeOf(readTranscript(owner, unfinished.call))).toBe('not_found');
    });

    it('row level security: B reads nothing of A, and the app role only reads', async () => {
      const r = await ready();
      const read = (ctx: Member) => withTenant(ctx, (tx) => tx.$queryRaw<unknown[]>`SELECT recording_id FROM whatsapp_call_transcripts WHERE account_id=${A}::uuid`);
      expect(await read(agent)).toHaveLength(1);
      expect(await read(other)).toEqual([]);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`INSERT INTO whatsapp_call_transcripts(account_id,recording_id,call_id) VALUES(${A}::uuid,${r.id}::uuid,${r.call}::uuid)`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`UPDATE whatsapp_call_transcripts SET status='empty' WHERE recording_id=${r.id}::uuid`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`DELETE FROM whatsapp_call_transcripts WHERE recording_id=${r.id}::uuid`)).rejects.toThrow(/permission denied/);
      expect(await one("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE oid='public.whatsapp_call_transcripts'::regclass")).toEqual({ on: true, forced: true });
      expect(await all("SELECT confrelid::regclass::text AS t, confdeltype AS d, convalidated AS v FROM pg_constraint WHERE conrelid='public.whatsapp_call_transcripts'::regclass AND contype='f' ORDER BY 1"))
        .toEqual(['accounts', 'whatsapp_call_recordings', 'whatsapp_calls'].map((t) => ({ t, d: 'c', v: true })));
    });

    it('audits a reading once per member and call in five minutes, apart from plays', async () => {
      const r = await ready();
      for (let i = 0; i < 2; i++) await auditPlayback(agent, r.call, 'calls.transcript.viewed');
      await auditPlayback(agent, r.call);
      expect(await audits('calls.transcript.viewed')).toEqual([{ user_id: agentA, resource_id: r.call, metadata: {} }]);
      expect(await audits('calls.recording.played')).toHaveLength(1);
    });

    it('the call list says where the transcript stands, never what it says, and only while recording is on', async () => {
      const r = await ready();
      const recordingOf = async () => (await listCalls(agent, parseCallFilter(new URLSearchParams()))).calls.find((call) => call.id === r.call)!.recording;
      expect((await recordingOf())?.transcript).toEqual({ status: 'pending', error: null, can_request: false });
      await run(r.id);
      expect((await recordingOf())?.transcript).toEqual({ status: 'ready', error: null, can_request: false });
      expect(JSON.stringify(await recordingOf())).not.toContain(SPOKEN);
      await db.query("UPDATE whatsapp_call_transcripts SET status='failed', text=NULL, error_code='quota' WHERE recording_id=$1", [r.id]);
      expect((await recordingOf())?.transcript).toEqual({ status: 'failed', error: 'quota', can_request: true });
      await db.query('DELETE FROM whatsapp_call_transcripts WHERE recording_id=$1', [r.id]);
      expect((await recordingOf())?.transcript).toEqual({ status: 'none', error: null, can_request: true });
      expect(await readTranscript(agent, r.call)).toMatchObject({ status: 'none', can_request: true });
      // Without ai.assist there is nothing to press.
      await db.query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','ai.assist')", [A]);
      expect(await recordingOf()).toEqual({ status: 'ready', duration_seconds: 8, partial: false });
      expect(await readTranscript(agent, r.call)).toMatchObject({ status: 'none', can_request: false });
      expect(await readTranscript(owner, r.call)).toMatchObject({ status: 'none', can_request: true });
      await db.query('DELETE FROM role_permission_restrictions WHERE account_id=$1', [A]);
      await settings(false);
      expect(await recordingOf()).toEqual({ status: 'ready', duration_seconds: 8, partial: false });
      vi.stubEnv('WHATSAPP_CALL_RECORDING_ENABLED', '');
      expect(await recordingOf()).toBeUndefined();
    });
  });
});
