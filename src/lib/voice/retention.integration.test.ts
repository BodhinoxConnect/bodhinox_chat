// ca1-a retention of AI calls on PostgreSQL, with only the S3 client's network call replaced: pending recordings are
// settled from what storage holds, audio goes before its row, words go on time even while storage is down, and a new
// upload address or an erasure that arrives during the sweep never leaves a file without a row.
import { randomInt, randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { voiceRecordingKey } from '@/lib/storage/policy';
import { privateObjectSize } from '@/lib/storage/server';
import { sweepVoiceData } from './retention';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const recording = async (id: string) => (await q('SELECT * FROM voice_call_recordings WHERE id=$1', [id]))[0];
const rows = async (table: string, call: string) => Number((await q(`SELECT count(*) AS n FROM ${table} WHERE call_id=$1`, [call]))[0].n);

/** What storage holds, and what happens while it is asked. */
const store = { objects: new Map<string, number>(), refused: new Set<string>(), down: false, noBucket: false, hang: false, onHead: null as null | (() => Promise<void>), onDelete: null as null | (() => Promise<void>), heads: 0 };

async function call(account: string = A, daysAgo = 0, phone: string | null = null): Promise<string> {
  return (await q(`INSERT INTO voice_calls(account_id,channel,direction,status,remote_phone,livekit_call_id,max_call_seconds,started_at,answered_at,ended_at,duration_seconds)
    VALUES($1,'pstn','inbound','completed',$2,$3,300,now()-make_interval(days=>$4),now()-make_interval(days=>$4),now()-make_interval(days=>$4),0) RETURNING id`,
  [account, phone, randomUUID(), daysAgo]))[0].id;
}
async function words(account: string, id: string) {
  await q("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,0,'caller','private words'),($1,$2,1,'agent','more words')", [account, id]);
  await q("INSERT INTO voice_call_events(account_id,call_id,event_key,kind,source,applied,occurred_at) VALUES($1,$2,'svc:answered','answered','service',true,now())", [account, id]);
  await q('INSERT INTO voice_call_metrics(account_id,call_id,caller_turns) VALUES($1,$2,1)', [account, id]);
}
/** A recording whose upload address ended `endedMinutesAgo` ago; `file` is the size storage holds. */
async function audio(o: { account?: string; callId?: string | null; status?: string; declared?: number | null; file?: number; endedMinutesAgo?: number; daysAgo?: number } = {}) {
  const account = o.account ?? A, status = o.status ?? 'pending';
  const callId = o.callId === undefined ? await call(account) : o.callId;
  const id = (await q(`INSERT INTO voice_call_recordings(account_id,call_id,status,mime_type,byte_size,upload_expires_at,ready_at,created_at)
    VALUES($1,$2,$3::text,'audio/ogg',$4,now()-make_interval(mins=>$5),CASE WHEN $3::text='ready' THEN now() END,now()-make_interval(days=>$6)) RETURNING id`,
  [account, callId, status, o.declared === undefined ? 500 : o.declared, o.endedMinutesAgo ?? 90, o.daysAgo ?? 0]))[0].id as string;
  const key = voiceRecordingKey(account, id);
  if (o.file !== undefined) store.objects.set(key, o.file);
  return { id, key, callId: callId as string };
}

describe.skipIf(!ownerUrl || !workerUrl)('AI call retention on PostgreSQL (ca1-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Voice test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Voice A',$2),($3,'Voice B',$4)", [A, ownerA, B, ownerB]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    Object.assign(store, { objects: new Map(), refused: new Set(), down: false, noBucket: false, hang: false, onHead: null, onDelete: null, heads: 0 });
    for (const [name, value] of [['S3_BUCKET', 'b'], ['S3_ENDPOINT', 'http://127.0.0.1:1'], ['S3_REGION', 'auto'], ['S3_ACCESS_KEY_ID', 'test'], ['S3_SECRET_ACCESS_KEY', 'test']]) vi.stubEnv(name, value);
    vi.stubEnv('VOICE_AGENT_ENABLED', ''); // Off throughout: the clean-up never depends on the switch.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      if (command instanceof HeadObjectCommand) {
        store.heads += 1;
        if (store.hang) await new Promise((_, reject) => options!.abortSignal!.addEventListener('abort', () => reject(new Error('aborted'))));
        if (store.down) throw new Error('storage down');
        const size = store.objects.get(command.input.Key!);
        await store.onHead?.();
        if (size === undefined || store.noBucket) throw Object.assign(new Error('x'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: size };
      }
      if (store.noBucket) throw Object.assign(new Error('no bucket'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } });
      if (command instanceof ListObjectsV2Command) return {};
      if (command instanceof DeleteObjectsCommand) {
        if (store.down) throw new Error('storage down');
        await store.onDelete?.();
        const keys = command.input.Delete!.Objects!.map((o) => o.Key!), refused = keys.filter((key) => store.refused.has(key));
        for (const key of keys) if (!store.refused.has(key)) store.objects.delete(key);
        return refused.length ? { Errors: refused.map((Key) => ({ Key, Code: 'AccessDenied' })) } : {};
      }
      throw new Error('Unexpected storage call');
    }) as never);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await q('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM voice_call_recordings WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM voice_settings WHERE account_id=ANY($1::uuid[])', [[A, B]]);
  });

  it('keeps a complete file whose finish was lost as ready, and removes a missing, wrong-size or undeclared one', async () => {
    const good = await audio({ file: 500 });
    const gone = [await audio(), await audio({ file: 499 }), await audio({ declared: null, file: 500 })];
    expect(await sweepVoiceData(A)).toBe(3);
    expect(await recording(good.id)).toMatchObject({ status: 'ready', call_id: good.callId, byte_size: '500', ready_at: expect.any(Date) });
    expect([...store.objects.keys()]).toEqual([good.key]);
    for (const { id } of gone) expect(await recording(id)).toBeUndefined();
  });

  it('deletes requests to phone somebody 365 days after their end, and never one that is still open (ca3-c)', async () => {
    const ask = async (account: string, owner: string, state: string, days: number) => (await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Old') RETURNING id),
        l AS (INSERT INTO voice_lines(account_id,label,phone_number) VALUES($1,'Old',$4) RETURNING id)
      INSERT INTO voice_call_requests(account_id,contact_id,line_id,purpose,state,phone_number,created_at,next_at,ended_at)
      SELECT $1,c.id,l.id,'service',$5::text,CASE WHEN $5::text='unclear' THEN $3 END,now()-interval '900 days',now()-interval '900 days',CASE WHEN $5::text IN ('done','cancelled') THEN now()-make_interval(days=>$6) END
      FROM c, l RETURNING id`, [account, owner, `9190${randomInt(10_000_000, 99_999_999)}`, `9180${randomInt(10_000_000, 99_999_999)}`, state, days]))[0].id as string;
    const old = [await ask(A, ownerA, 'done', 366), await ask(A, ownerA, 'cancelled', 366)];
    const kept = [await ask(A, ownerA, 'done', 364), await ask(A, ownerA, 'cancelled', 364), await ask(A, ownerA, 'waiting', 0), await ask(A, ownerA, 'unclear', 0), await ask(B, ownerB, 'done', 366)];
    // Whether storage answers or not.
    store.down = true;
    expect(await sweepVoiceData(A)).toBe(2);
    expect((await q('SELECT id FROM voice_call_requests WHERE id=ANY($1::uuid[])', [[...old, ...kept]])).map((r) => r.id).sort()).toEqual([...kept].sort());
    await q('DELETE FROM contacts WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM voice_lines WHERE account_id=ANY($1::uuid[])', [[A, B]]);
  });

  it('waits for an hour after the upload address ended, also without a call or after a failure', async () => {
    const open = [await audio({ file: 500, endedMinutesAgo: -5 }), await audio({ file: 500, endedMinutesAgo: 55, callId: null }),
      await audio({ file: 500, endedMinutesAgo: 55, status: 'failed' })];
    expect(await sweepVoiceData(A)).toBe(0);
    expect(store.heads).toBe(0);
    expect(store.objects.size).toBe(3);
    for (const { id } of open) expect((await recording(id)).id).toBe(id);
  });

  it('leaves a recording pending while storage does not answer, stops asking, and still removes old words on time', async () => {
    const waiting = [];
    for (let i = 0; i < 5; i++) waiting.push(await audio({ file: 500 }));
    const old = await call(A, 91, '919000011111');
    await words(A, old);
    store.down = true;
    expect(await sweepVoiceData(A)).toBe(4);
    expect(store.heads).toBe(3);
    for (const { id } of waiting) expect((await recording(id)).status).toBe('pending');
    expect(await rows('voice_call_turns', old)).toBe(0);
    store.down = false;
    await sweepVoiceData(A);
    for (const { id } of waiting) expect((await recording(id)).status).toBe('ready');
  });

  it('one recording that storage cannot answer for does not hold back the others', async () => {
    const stuck = await audio({ file: 500, endedMinutesAgo: 200 }), fine = await audio({ file: 500 });
    store.onHead = async () => { store.onHead = null; throw new Error('storage error'); };
    await sweepVoiceData(A);
    expect((await recording(stuck.id)).status).toBe('pending');
    expect((await recording(fine.id)).status).toBe('ready');
  });

  it('one file that storage refuses to delete holds back no other, and the step still fails until it is gone', async () => {
    const refused = await audio({ callId: null, status: 'ready', file: 500, daysAgo: 200 });
    store.refused.add(refused.key);
    const ids: string[] = (await q(`INSERT INTO voice_call_recordings(account_id,status,mime_type,byte_size,upload_expires_at,created_at)
      SELECT $1,'failed','audio/ogg',500,now()-interval '2 days',now()-interval '100 days' FROM generate_series(1,150) RETURNING id`, [A])).map((r) => r.id);
    for (const id of ids) store.objects.set(voiceRecordingKey(A, id), 500);
    await expect(sweepVoiceData(A)).rejects.toThrow('Object delete failed');
    expect([...store.objects.keys()]).toEqual([refused.key]);
    expect((await q('SELECT id FROM voice_call_recordings WHERE account_id=$1', [A])).map((r) => r.id)).toEqual([refused.id]);
    store.refused.clear();
    expect(await sweepVoiceData(A)).toBe(1);
    expect(store.objects.size).toBe(0);
  });

  it('a wrong bucket setting is not a missing file: the recording stays pending on its call', async () => {
    const good = await audio({ file: 500 });
    store.noBucket = true;
    await sweepVoiceData(A);
    expect(await recording(good.id)).toMatchObject({ status: 'pending', call_id: good.callId });
    store.noBucket = false;
    expect(await sweepVoiceData(A)).toBe(0);
    expect(await recording(good.id)).toMatchObject({ status: 'ready', call_id: good.callId });
    expect(store.objects.has(good.key)).toBe(true);
  });

  it('gives up on a silent storage server instead of hanging', async () => {
    store.hang = true;
    await expect(privateObjectSize('k', 20)).rejects.toThrow('aborted');
  });

  it('does not overwrite a finish or a new upload address that arrives while storage is asked', async () => {
    const renewed = await audio({ file: 499 });
    store.onHead = async () => { await q("UPDATE voice_call_recordings SET upload_expires_at=now()+interval '10 minutes', byte_size=700 WHERE id=$1", [renewed.id]); };
    expect(await sweepVoiceData(A)).toBe(0);
    expect(await recording(renewed.id)).toMatchObject({ status: 'pending', byte_size: '700' });
    expect(store.objects.has(renewed.key)).toBe(true);

    const finished = await audio(); // The answer read "no file"; the finish then proved one.
    store.onHead = async () => { store.objects.set(finished.key, 500); await q("UPDATE voice_call_recordings SET status='ready', ready_at=now() WHERE id=$1", [finished.id]); };
    expect(await sweepVoiceData(A)).toBe(0);
    expect((await recording(finished.id)).status).toBe('ready');
    expect(store.objects.has(finished.key)).toBe(true);
  });

  it('takes a recording off its call before deleting the file, so an upload address asked for meanwhile gets a new key', async () => {
    const dead = await audio({ status: 'failed', file: 10 });
    let fresh = '';
    store.onDelete = async () => {
      store.onDelete = null;
      const renewed = await q("UPDATE voice_call_recordings SET status='pending', upload_expires_at=now()+interval '10 minutes' WHERE call_id=$1 RETURNING id", [dead.callId]);
      expect(renewed).toEqual([]);
      fresh = (await audio({ callId: dead.callId, file: 500, endedMinutesAgo: -10 })).id;
    };
    expect(await sweepVoiceData(A)).toBe(1);
    expect(await recording(dead.id)).toBeUndefined();
    expect(await recording(fresh)).toMatchObject({ status: 'pending', call_id: dead.callId });
    expect([...store.objects.keys()]).toEqual([voiceRecordingKey(A, fresh)]);
  });

  it('deletes the file first: a storage failure keeps the row, and the next run finishes', async () => {
    const orphan = await audio({ callId: null, status: 'ready', file: 500 }), old = await audio({ status: 'ready', file: 500, daysAgo: 91 });
    store.down = true;
    await expect(sweepVoiceData(A)).rejects.toThrow('storage down');
    for (const { id } of [orphan, old]) expect(await recording(id)).toBeDefined();
    store.down = false;
    expect(await sweepVoiceData(A)).toBe(2);
    expect(store.objects.size).toBe(0);
    for (const { id } of [orphan, old]) expect(await recording(id)).toBeUndefined();
  });

  it('removes words, events and the unlinked number after the workspace\'s own days; the call and its metrics stay', async () => {
    await q("INSERT INTO voice_settings(account_id,retention_days) VALUES($1,7)", [A]);
    const old = await call(A, 8, '919000022222'), recent = await call(A, 6, '919000022222'), otherOld = await call(B, 8, '919000022222');
    for (const [account, id] of [[A, old], [A, recent], [B, otherOld]]) await words(account, id);
    const oldAudio = await audio({ callId: old, status: 'ready', file: 500, daysAgo: 8 });
    const recentAudio = await audio({ callId: recent, status: 'ready', file: 500, daysAgo: 6 });
    const otherAudio = await audio({ account: B, callId: otherOld, status: 'failed', file: 500, daysAgo: 8 });
    expect(await sweepVoiceData(A)).toBe(5);
    expect((await q('SELECT status, remote_phone FROM voice_calls WHERE id=$1', [old]))[0]).toEqual({ status: 'completed', remote_phone: null });
    expect([await rows('voice_call_turns', old), await rows('voice_call_events', old), await rows('voice_call_metrics', old)]).toEqual([0, 0, 1]);
    // A younger call and another workspace (90 days without a settings row) are untouched.
    for (const id of [recent, otherOld]) {
      expect((await q('SELECT remote_phone FROM voice_calls WHERE id=$1', [id]))[0].remote_phone).toBe('919000022222');
      expect([await rows('voice_call_turns', id), await rows('voice_call_events', id)]).toEqual([2, 1]);
    }
    expect(await recording(oldAudio.id)).toBeUndefined();
    expect([...store.objects.keys()].sort()).toEqual([recentAudio.key, otherAudio.key].sort());
    expect((await recording(otherAudio.id)).status).toBe('failed');
    expect(await sweepVoiceData(A)).toBe(0);
  });

  it('skips a call that another transaction holds, without waiting or deadlock, and takes it the next hour', async () => {
    const old = await call(A, 91);
    await words(A, old);
    await q('BEGIN');
    try {
      await q('SELECT 1 FROM voice_calls WHERE id=$1 FOR UPDATE', [old]);
      expect(await sweepVoiceData(A)).toBe(0);
    } finally { await q('ROLLBACK'); }
    expect(await sweepVoiceData(A)).toBe(3);
  });
});
