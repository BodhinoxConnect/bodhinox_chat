// v2.0-e call recordings on PostgreSQL with object storage and the WhatsApp send mocked: consent, who may start and
// upload, chunk order and limits, the finalize job, the sweep, playback and delete access, tenancy and the notice.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(), configured: true, log: [] as string[],
  onPut: null as null | ((key: string) => Promise<void>), deleteFails: false,
}));
vi.mock('@/lib/storage/server', async (original) => ({
  ...await original<typeof import('@/lib/storage/server')>(),
  storageConfigured: () => store.configured,
  isMissingObject: (error: { name?: string }) => error?.name === 'NoSuchKey',
  putPrivateObjectOnce: async (key: string, body: Uint8Array) => {
    if (store.objects.has(key)) return 'exists';
    store.objects.set(key, new Uint8Array(body));
    await store.onPut?.(key);
    return 'stored';
  },
  getPrivateObject: async (key: string) => {
    const body = store.objects.get(key);
    if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    return { body: new Response(body as Uint8Array<ArrayBuffer>).body!, size: body.byteLength };
  },
  deletePrivateObjects: async (keys: string[]) => { if (store.deleteFails) throw new Error('storage down'); for (const key of keys) if (store.objects.delete(key)) store.log.push(key); },
}));
const send = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('@/lib/whatsapp/send-message', async (original) => ({
  ...await original<typeof import('@/lib/whatsapp/send-message')>(), sendMessageToConversation: send.fn,
}));

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { callRecordingChunkKey, callRecordingKey } from '@/lib/storage/policy';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import type { Member } from './call-actions';
import { listCalls, parseCallFilter } from './call-list';
import { placeCall } from './outbound';
import { MAX_CHUNKS, MAX_RECORDING_BYTES } from './recording-limits';
import {
  auditPlayback, completeRecording, deleteRecording, finalizeRecording, getRecordingSettings, openRecording, RecordingError,
  saveRecordingSettings, sendRecordingNotice, startRecording, storeChunk, sweepCallRecordings, type RecordingSettingsInput,
} from './recordings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), mateA = randomUUID(), scopedA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, mateA, scopedA, ownerB];
const seed = String(Date.now()).slice(-8);
const as = (userId: string, role: Member['role'] = 'agent', accountId = A): Member => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), agent = as(agentA), mate = as(mateA), scoped = as(scopedA), other = as(ownerB, 'owner', B);

let db: pg.Client;
let numberA: string, numberB: string;
let seq = 0;
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const rec = (id: string) => one('SELECT * FROM whatsapp_call_recordings WHERE id=$1', [id]);
const jobs = (type: string) => all('SELECT payload, dedupe_key FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY created_at', [A, type]);
const audits = (action: string) => all('SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at', [A, action]);
const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => (error instanceof RecordingError ? error.code : String(error)));
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (key: string) => new TextDecoder().decode(store.objects.get(key));
const webm = { mimeType: 'audio/webm' as const, manual: false };

async function chat(account: string = A, user: string = ownerA, number = numberA) {
  const contact = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, `+9166${String(++seq).padStart(3, '0')}${seed.slice(-5)}`, 'Recorded']))!.id as string;
  const conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, contact, number]))!.id as string;
  return { contact, conversation };
}
async function liveCall(options: { status?: string; by?: string | null; account?: string; withChat?: boolean } = {}) {
  const account = options.account ?? A;
  const c = options.withChat === false ? null : await chat(account, account === A ? ownerA : ownerB, account === A ? numberA : numberB);
  const id = (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,
      started_at,accepted_at,last_event_at) VALUES($1,$2,$3,'inbound',$4,$5,$6,$7,now(),now(),now()) RETURNING id`,
  [account, account === A ? numberA : numberB, `wacid.v2e.${seed}.${++seq}`, options.status ?? 'accepted', c?.contact ?? null, c?.conversation ?? null,
    options.by === undefined ? agentA : options.by])).id as string;
  return { id, contact: c?.contact, conversation: c?.conversation };
}
const endCall = (id: string, secondsAgo = 0, talk: number | null = null) => db.query(
  "UPDATE whatsapp_calls SET status='completed', ended_at=now() - make_interval(secs => $2), duration_seconds=$3 WHERE id=$1", [id, secondsAgo, talk]);
const setMode = (mode: 'off' | 'all' | 'ask', over: Partial<RecordingSettingsInput> = {}) => saveRecordingSettings(owner, {
  mode, retention_days: 90, consent_confirmed: true, notice_enabled: false, notice_text: null, ...over });
async function started(callId: string, member = agent): Promise<string> {
  const result = await startRecording(member, callId, webm);
  if (!result.recording) throw new Error(`not started: ${result.reason}`);
  return result.recording_id;
}
async function recorded(chunks = ['one-', 'two-', 'three']) {
  const call = await liveCall();
  const id = await started(call.id);
  for (const [i, chunk] of chunks.entries()) await storeChunk(agent, call.id, i, bytes(chunk));
  return { call: call.id, id, contact: call.contact!, conversation: call.conversation! };
}
async function ready() {
  const r = await recorded();
  await endCall(r.call, 0, 12);
  await completeRecording(agent, r.call, { partial: false });
  await finalizeRecording(A, r.id);
  return r;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('call recordings on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Rec test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Rec A',$2),($3,'Rec B',$4)", [A, ownerA, B, ownerB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'agent'),($6,$7,'owner')",
      [A, ownerA, agentA, mateA, scopedA, B, ownerB]);
    const number = async (account: string, user: string) => (await one(
      "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected') RETURNING id",
      [account, user, `6${++seq}${seed}`])).id as string;
    numberA = await number(A, ownerA);
    numberB = await number(B, ownerB);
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
  beforeEach(() => {
    process.env.WHATSAPP_CALLING_ENABLED = 'true';
    process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
    store.objects.clear(); store.log = []; store.configured = true; store.onPut = null; store.deleteFails = false;
    send.fn.mockReset().mockResolvedValue({ messageId: 'm', whatsappMessageId: 'w' });
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    delete process.env.WHATSAPP_CALLING_ENABLED;
    delete process.env.WHATSAPP_CALL_RECORDING_ENABLED;
    for (const table of ['whatsapp_call_recordings', 'whatsapp_call_recording_settings', 'whatsapp_calls', 'contacts', 'outbound_intents', 'audit_logs'])
      await db.query(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
    await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
  });

  describe('settings', () => {
    it('start at off, cannot leave it without consent, keep the first confirmation, and are audited without the text', async () => {
      expect(await getRecordingSettings(owner)).toEqual({ mode: 'off', retention_days: 90, consent_confirmed_at: null, notice_enabled: false, notice_text: null, transcripts_enabled: false });
      expect(await codeOf(setMode('all', { consent_confirmed: false }))).toBe('consent_required');
      await expect(db.query("INSERT INTO whatsapp_call_recording_settings(account_id,mode) VALUES($1,'all')", [A])).rejects.toThrow(/settings_consent/);
      const saved = await setMode('all', { notice_enabled: true, notice_text: '  Secret notice  ', retention_days: 30 });
      expect(saved).toMatchObject({ mode: 'all', retention_days: 30, notice_enabled: true, notice_text: 'Secret notice' });
      // Off and on again needs no second confirmation, and does not move the first.
      await setMode('off', { consent_confirmed: false });
      expect((await setMode('ask', { consent_confirmed: false })).consent_confirmed_at).toBe(saved.consent_confirmed_at);
      const rows = await audits('calls.recording.settings_updated');
      expect(rows).toHaveLength(3);
      expect(JSON.stringify(rows)).not.toContain('Secret');
      expect(rows[0].metadata).toEqual({ mode: 'all', retention_days: 30, notice_enabled: true, consent_confirmed: true, transcripts_enabled: false });
      // v2.0-e2: the transcript switch stays as it was when a save leaves it out.
      expect((await setMode('all', { transcripts_enabled: true })).transcripts_enabled).toBe(true);
      expect((await setMode('ask')).transcripts_enabled).toBe(true);
      expect((await setMode('ask', { transcripts_enabled: false })).transcripts_enabled).toBe(false);
    });

    it('refuse bad values, and an agent', async () => {
      for (const over of [{ retention_days: 6 }, { retention_days: 366 }, { retention_days: 7.5 }, { notice_text: 'x'.repeat(501) }]) expect(await codeOf(setMode('all', over))).toBe('invalid');
      expect(await codeOf(setMode('all', { notice_enabled: true, notice_text: '  ' }))).toBe('notice_text_required');
      await expect(saveRecordingSettings(agent, { mode: 'off', retention_days: 90, consent_confirmed: false, notice_enabled: false, notice_text: null })).rejects.toThrow();
    });
  });

  describe('recording', () => {
    it('starts only for the member on that live call', async () => {
      await setMode('all');
      const call = await liveCall();
      for (const member of [mate, owner, other]) expect(await codeOf(startRecording(member, call.id, webm))).toBe('not_found');
      expect(await codeOf(startRecording(agent, (await liveCall({ status: 'ringing' })).id, webm))).toBe('not_found');
      store.configured = false;
      expect(await codeOf(startRecording(agent, call.id, webm))).toBe('storage_unavailable');
      store.configured = true;
      expect(await startRecording(agent, call.id, webm)).toMatchObject({ recording: true, chunk_ms: 5000, bitrate: 32000 });
      expect(await startRecording(agent, call.id, webm)).toEqual({ recording: false, reason: 'exists' });
      expect(await audits('calls.recording.started')).toMatchObject([{ user_id: agentA, resource_id: call.id }]);
    });

    it('records a call the member placed, only once the customer accepted it, under the same rules (v2.0-c)', async () => {
      process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED = 'true';
      try {
        const c = await chat(), callId = randomUUID(), metaId = `wacid.rec.out.${seed}`;
        const sdp = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';
        const phoneNumberId = (await one('UPDATE whatsapp_config SET access_token=$2 WHERE id=$1 RETURNING phone_number_id', [numberA, encrypt('test-only-token')])).phone_number_id;
        await db.query(`INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')`, [A, numberA]);
        await db.query(`INSERT INTO whatsapp_call_permissions(account_id,whatsapp_config_id,contact_id,status,is_permanent) VALUES($1,$2,$3,'granted',true)`, [A, numberA, c.contact]);
        await setMode('all', { notice_enabled: true, notice_text: 'This call is recorded' });
        await placeCall(agent, { callId, conversationId: c.conversation, sdpOffer: sdp }, { initiateCall: async () => ({ callId: metaId }) });
        const webhook = (value: Record<string, unknown>) => processWebhook({ entry: [{ id: 'WABA', changes: [{ field: 'calls', value: {
          messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const event = { id: metaId, from: '1555', to: '1556', timestamp, direction: 'BUSINESS_INITIATED' };
        await webhook({ calls: [{ ...event, event: 'connect', session: { sdp_type: 'answer', sdp }, biz_opaque_callback_data: callId }] });

        // Still ringing at the customer: nothing is recorded and no notice goes out.
        expect(await codeOf(startRecording(agent, callId, webm))).toBe('not_found');
        expect(await jobs('whatsapp.call_recording_notice')).toEqual([]);
        await webhook({ statuses: [{ id: metaId, status: 'ACCEPTED', timestamp }] });
        for (const member of [mate, owner, other]) expect(await codeOf(startRecording(member, callId, webm))).toBe('not_found');
        const id = await started(callId);
        expect(await rec(id)).toMatchObject({ recorded_by: agentA, notice_state: 'queued' });
        expect((await jobs('whatsapp.call_recording_notice')).map((job) => job.payload)).toEqual([{ recordingId: id }]);
        expect(await storeChunk(agent, callId, 0, bytes('both sides'))).toEqual({ stored: true, next: 1 });

        await webhook({ calls: [{ ...event, event: 'terminate', status: 'Completed', start_time: timestamp, end_time: timestamp, duration: 1 }] });
        expect(await completeRecording(agent, callId, { partial: false })).toEqual({ status: 'processing' });
        await finalizeRecording(A, id);
        expect(text(callRecordingKey(A, id))).toBe('both sides');
        const outgoing = (await listCalls(owner, parseCallFilter(new URLSearchParams('tab=outgoing')))).calls;
        expect(outgoing).toMatchObject([{ id: callId, direction: 'outbound', recording: { status: 'ready', partial: false } }]);
      } finally {
        delete process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED;
        await db.query('DELETE FROM whatsapp_call_settings WHERE account_id=$1', [A]);
      }
    });

    it('follows the workspace mode: off and "agent chooses" create nothing until asked', async () => {
      const call = await liveCall();
      expect(await startRecording(agent, call.id, webm)).toEqual({ recording: false, reason: 'off' });
      await setMode('ask');
      expect(await startRecording(agent, call.id, webm)).toEqual({ recording: false, reason: 'ask' });
      expect(await all('SELECT id FROM whatsapp_call_recordings WHERE account_id=$1', [A])).toEqual([]);
      expect(await startRecording(agent, call.id, { ...webm, manual: true })).toMatchObject({ recording: true });
    });

    it('takes chunks in order, each once, from the recording member only', async () => {
      await setMode('all');
      const call = await liveCall();
      const id = await started(call.id);
      expect(await storeChunk(agent, call.id, 0, bytes('aa'))).toEqual({ stored: true, next: 1 });
      expect(await storeChunk(agent, call.id, 0, bytes('zz'))).toEqual({ stored: false, next: 1 });
      expect(text(callRecordingChunkKey(A, id, 0))).toBe('aa');
      await expect(storeChunk(agent, call.id, 3, bytes('dd'))).rejects.toMatchObject({ code: 'out_of_order', status: 409, next: 1 });
      for (const member of [mate, owner, other]) expect(await codeOf(storeChunk(member, call.id, 1, bytes('bb')))).toBe('not_found');
      expect(await codeOf(storeChunk(agent, call.id, 1, bytes('')))).toBe('invalid');
      expect(await rec(id)).toMatchObject({ next_chunk: 1, byte_size: '2', partial: false });
    });

    it('takes late chunks for two minutes after the call, and stops at the caps as partial', async () => {
      await setMode('all');
      const r = await recorded(['a']);
      await endCall(r.call, 60);
      expect(await storeChunk(agent, r.call, 1, bytes('b'))).toEqual({ stored: true, next: 2 });
      await endCall(r.call, 121);
      expect(await codeOf(storeChunk(agent, r.call, 2, bytes('c')))).toBe('not_found');
      for (const set of [`byte_size=${MAX_RECORDING_BYTES}`, `next_chunk=${MAX_CHUNKS}`]) {
        const full = await recorded(['a']);
        await db.query(`UPDATE whatsapp_call_recordings SET ${set} WHERE id=$1`, [full.id]);
        expect(await codeOf(storeChunk(agent, full.call, set.startsWith('next') ? MAX_CHUNKS : 1, bytes('b')))).toBe('too_large');
        expect((await rec(full.id)).partial).toBe(true);
      }
    });

    it('removes a chunk that lands after the recording was closed', async () => {
      await setMode('all');
      const r = await recorded(['a']);
      store.onPut = async () => { store.onPut = null; await completeRecording(agent, r.call, { partial: false }); };
      expect(await codeOf(storeChunk(agent, r.call, 1, bytes('late')))).toBe('not_found');
      expect(store.objects.has(callRecordingChunkKey(A, r.id, 1))).toBe(false);
      expect(store.objects.has(callRecordingChunkKey(A, r.id, 0))).toBe(true);
    });

    it('complete queues one finalize job with ids only; nothing uploaded deletes the row', async () => {
      await setMode('all');
      const r = await recorded();
      expect(await codeOf(completeRecording(mate, r.call, { partial: false }))).toBe('not_found');
      expect(await completeRecording(agent, r.call, { partial: true })).toEqual({ status: 'processing' });
      expect(await completeRecording(agent, r.call, { partial: false })).toEqual({ status: 'processing' });
      expect(await jobs('whatsapp.call_recording_finalize')).toEqual([{ payload: { recordingId: r.id }, dedupe_key: `call-recording-finalize:${r.id}` }]);
      expect(await rec(r.id)).toMatchObject({ status: 'processing', partial: true });
      const empty = await liveCall();
      const id = await started(empty.id);
      expect(await completeRecording(agent, empty.id, { partial: false })).toEqual({ status: 'empty' });
      expect(await rec(id)).toBeUndefined();
    });

    it('nothing counted: removes a first chunk that was stored but never counted; on a storage error the sweep does', async () => {
      await setMode('all');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      for (const down of [false, true]) {
        const call = await liveCall();
        const id = await started(call.id);
        const key = callRecordingChunkKey(A, id, 0);
        store.objects.set(key, bytes('uncounted'));
        store.deleteFails = down;
        expect(await completeRecording(agent, call.id, { partial: true })).toEqual({ status: 'empty' });
        store.deleteFails = false;
        expect([store.objects.has(key), (await rec(id))?.status]).toEqual(down ? [true, 'processing'] : [false, undefined]);
        if (!down) continue;
        await finalizeRecording(A, id);
        await sweepCallRecordings(A);
        expect([store.objects.has(key), (await rec(id)).status]).toEqual([false, 'failed']);
      }
      error.mockRestore();
    });
  });

  describe('finalize', () => {
    it('joins the chunks in order, deletes them, and changes nothing when run again', async () => {
      await setMode('all');
      const r = await ready();
      expect(text(callRecordingKey(A, r.id))).toBe('one-two-three');
      expect([...store.objects.keys()]).toEqual([callRecordingKey(A, r.id)]);
      const row = await rec(r.id);
      expect(row).toMatchObject({ status: 'ready', byte_size: '13', partial: false, duration_seconds: 12 });
      expect(row.chunks_purged_at).not.toBeNull();
      await finalizeRecording(A, r.id);
      expect(await rec(r.id)).toEqual(row);
    });

    it('keeps what comes before a missing chunk as partial, and never claims more time than there is audio', async () => {
      await setMode('all');
      const r = await recorded();
      store.objects.delete(callRecordingChunkKey(A, r.id, 1));
      await endCall(r.call, 0, 600);
      await completeRecording(agent, r.call, { partial: false });
      await finalizeRecording(A, r.id);
      expect(text(callRecordingKey(A, r.id))).toBe('one-');
      expect(await rec(r.id)).toMatchObject({ status: 'ready', partial: true, duration_seconds: 5 });
    });

    it('leaves no audio behind when the row went away while the job ran', async () => {
      await setMode('all');
      const r = await recorded();
      await completeRecording(agent, r.call, { partial: false });
      store.onPut = async () => { await db.query('DELETE FROM whatsapp_call_recordings WHERE id=$1', [r.id]); };
      await finalizeRecording(A, r.id);
      expect(store.objects.size).toBe(0);
    });
  });

  describe('sweep', () => {
    it('finishes a recording whose tab was closed, retries a stuck one and gives up after a day', async () => {
      await setMode('all');
      const fresh = await recorded(['a']);
      const stale = await recorded(['a']);
      await endCall(stale.call, 16 * 60);
      const stuck = await recorded(['a']), old = await recorded(['a']);
      await db.query("UPDATE whatsapp_call_recordings SET status='processing', ended_at=now() - interval '40 minutes' WHERE id=$1", [stuck.id]);
      await db.query("UPDATE whatsapp_call_recordings SET status='processing', ended_at=now() - interval '25 hours' WHERE id=$1", [old.id]);
      expect(await sweepCallRecordings(A)).toBe(0);
      expect((await rec(fresh.id)).status).toBe('recording');
      expect(await rec(stale.id)).toMatchObject({ status: 'processing', partial: true });
      // Given up: its audio goes at once, not at the end of the retention.
      expect(await rec(old.id)).toMatchObject({ status: 'failed', chunks_purged_at: expect.any(Date) });
      expect([...store.objects.keys()].sort()).toEqual([fresh, stale, stuck].map((r) => callRecordingChunkKey(A, r.id, 0)).sort());
      const queued = await jobs('whatsapp.call_recording_finalize');
      expect(queued.map((j) => j.payload.recordingId).sort()).toEqual([stale.id, stuck.id].sort());
    });

    it('deletes the audio, then the row, past the workspace retention and once the call is gone; with the switch off too', async () => {
      delete process.env.WHATSAPP_CALL_RECORDING_ENABLED;
      await setMode('all', { retention_days: 30 });
      const kept = await ready(), expired = await ready(), orphan = await ready();
      const failed = await recorded(['a', 'b']);
      await db.query("UPDATE whatsapp_call_recordings SET started_at=now() - interval '29 days' WHERE id=$1", [kept.id]);
      await db.query("UPDATE whatsapp_call_recordings SET started_at=now() - interval '31 days' WHERE id=$1", [expired.id]);
      await db.query("UPDATE whatsapp_call_recordings SET started_at=now() - interval '31 days', status='failed' WHERE id=$1", [failed.id]);
      await db.query('DELETE FROM contacts WHERE id=$1', [orphan.contact]);
      expect(await rec(orphan.id)).toMatchObject({ call_id: null, status: 'ready' });
      expect(await sweepCallRecordings(A)).toBe(3);
      expect([...store.objects.keys()]).toEqual([callRecordingKey(A, kept.id)]);
      expect(await all('SELECT id FROM whatsapp_call_recordings WHERE account_id=$1', [A])).toEqual([{ id: kept.id }]);
    });
  });

  describe('playback, delete and tenancy', () => {
    it('opens a ready recording for members who see the chat, and for nobody else', async () => {
      await setMode('all');
      const r = await ready();
      for (const member of [owner, agent, mate]) expect(await openRecording(member, r.call)).toEqual({ id: r.id, mime_type: 'audio/webm', byte_size: 13 });
      for (const member of [scoped, other]) expect(await codeOf(openRecording(member, r.call))).toBe('not_found');
      const unready = await recorded();
      expect(await codeOf(openRecording(owner, unready.call))).toBe('not_found');
      // One play sends several requests, some at the same time; another member, or a later play, counts again.
      const plays = async () => (await audits('calls.recording.played')).map((row) => [row.user_id, row.resource_id]);
      // Hold back every audit insert until both requests have looked for an earlier row and wait: only one may write.
      await db.query('BEGIN');
      await db.query('LOCK TABLE audit_logs IN SHARE ROW EXCLUSIVE MODE');
      const together = Promise.all([auditPlayback(agent, r.call), auditPlayback(agent, r.call)]);
      try {
        await vi.waitFor(async () => expect((await db.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rowCount).toBe(2), { timeout: 5_000 });
      } finally {
        await db.query('COMMIT');
      }
      await together;
      await auditPlayback(agent, r.call);
      expect(await plays()).toEqual([[agentA, r.call]]);
      await auditPlayback(mate, r.call);
      expect(await plays()).toHaveLength(2);
      await db.query("UPDATE audit_logs SET created_at = now() - interval '6 minutes' WHERE account_id=$1", [A]);
      await auditPlayback(agent, r.call);
      expect(await plays()).toHaveLength(3);
    });

    it('deletes audio and row with an audit row; another workspace and an unsettled recording are not found', async () => {
      await setMode('all');
      const r = await ready(), live = await recorded();
      expect(await codeOf(deleteRecording(other, r.call))).toBe('not_found');
      expect(await codeOf(deleteRecording(owner, live.call))).toBe('not_found');
      await deleteRecording(owner, r.call);
      expect(store.objects.has(callRecordingKey(A, r.id))).toBe(false);
      expect(await rec(r.id)).toBeUndefined();
      expect(await audits('calls.recording.deleted')).toMatchObject([{ user_id: ownerA, resource_id: r.call }]);
    });

    it('row level security: B reads nothing of A, the app role writes no recording, an agent writes no settings', async () => {
      await setMode('all');
      const r = await ready();
      const read = (ctx: Member) => withTenant(ctx, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM whatsapp_call_recordings WHERE account_id=${A}::uuid`);
      expect(await read(agent)).toHaveLength(1);
      expect(await read(other)).toEqual([]);
      expect(await withTenant(other, (tx) => tx.$queryRaw<unknown[]>`SELECT mode FROM whatsapp_call_recording_settings WHERE account_id=${A}::uuid`)).toEqual([]);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`INSERT INTO whatsapp_call_recordings(account_id,recorded_by,mime_type) VALUES(${A}::uuid,${ownerA}::uuid,'audio/webm')`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recordings SET partial=true WHERE id=${r.id}::uuid`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`DELETE FROM whatsapp_call_recordings WHERE id=${r.id}::uuid`)).rejects.toThrow(/permission denied/);
      expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE whatsapp_call_recording_settings SET mode='off' WHERE account_id=${A}::uuid`)).toBe(0);
      expect(await all("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('whatsapp_call_recordings','whatsapp_call_recording_settings') ORDER BY relname"))
        .toEqual(['whatsapp_call_recording_settings', 'whatsapp_call_recordings'].map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
    });

    it('deleting the workspace removes its rows', async () => {
      const C = randomUUID();
      await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Rec C',$2)", [C, ownerB]);
      await db.query('INSERT INTO whatsapp_call_recording_settings(account_id) VALUES($1)', [C]);
      await db.query("INSERT INTO whatsapp_call_recordings(account_id,recorded_by,mime_type) VALUES($1,$2,'audio/mp4')", [C, ownerB]);
      await db.query('DELETE FROM accounts WHERE id=$1', [C]);
      expect(await all('SELECT account_id FROM whatsapp_call_recordings WHERE account_id=$1 UNION ALL SELECT account_id FROM whatsapp_call_recording_settings WHERE account_id=$1', [C])).toEqual([]);
    });

    it('the call list carries the recording only while the switch is on', async () => {
      await setMode('all');
      const r = await ready(), live = await recorded();
      const list = async () => new Map((await listCalls(owner, parseCallFilter(new URLSearchParams()))).calls.map((c) => [c.id, c]));
      let calls = await list();
      expect(calls.get(r.call)!.recording).toEqual({ status: 'ready', duration_seconds: 12, partial: false });
      expect(calls.get(live.call)!.recording).toBeNull();
      delete process.env.WHATSAPP_CALL_RECORDING_ENABLED;
      calls = await list();
      expect(calls.get(r.call)).toBeDefined();
      expect(calls.get(r.call)).not.toHaveProperty('recording');
    });
  });

  describe('notice', () => {
    const withNotice = () => setMode('all', { notice_enabled: true, notice_text: 'This call is recorded' });

    it('is queued with ids only and sent once', async () => {
      await withNotice();
      const call = await liveCall();
      const id = await started(call.id);
      expect(await jobs('whatsapp.call_recording_notice')).toEqual([{ payload: { recordingId: id }, dedupe_key: `call-recording-notice:${id}` }]);
      await sendRecordingNotice(A, id);
      await sendRecordingNotice(A, id);
      expect(send.fn).toHaveBeenCalledTimes(1);
      expect(send.fn.mock.calls[0].slice(1)).toEqual([A, { conversationId: call.conversation, messageType: 'text', contentText: 'This call is recorded' }]);
      expect((await rec(id)).notice_state).toBe('sent');
    });

    it('is not queued when it is off or the call has no chat', async () => {
      await setMode('all');
      expect((await rec(await started((await liveCall()).id))).notice_state).toBe('none');
      await withNotice();
      expect((await rec(await started((await liveCall({ withChat: false })).id))).notice_state).toBe('none');
      expect(await jobs('whatsapp.call_recording_notice')).toEqual([]);
    });

    it('is skipped for a closed window, and before any intent for a blocked or opted-out contact or with the switch off', async () => {
      await withNotice();
      send.fn.mockRejectedValueOnce(new SendMessageError('window_closed', 'closed', 409));
      const closed = await started((await liveCall()).id);
      await sendRecordingNotice(A, closed);
      expect((await rec(closed)).notice_state).toBe('skipped');
      send.fn.mockClear();
      for (const column of ['blocked_at', 'opted_out_at']) {
        const call = await liveCall();
        const id = await started(call.id);
        await db.query(`UPDATE contacts SET ${column}=now() WHERE id=$1`, [call.contact]);
        await sendRecordingNotice(A, id);
        expect((await rec(id)).notice_state).toBe('skipped');
      }
      const off = await started((await liveCall()).id);
      delete process.env.WHATSAPP_CALL_RECORDING_ENABLED;
      await sendRecordingNotice(A, off);
      expect((await rec(off)).notice_state).toBe('skipped');
      expect(send.fn).not.toHaveBeenCalled();
    });

    it('an unclear result is kept for review and never sent again on its own', async () => {
      await withNotice();
      send.fn.mockRejectedValue(new Error('socket hang up'));
      const id = await started((await liveCall()).id);
      await sendRecordingNotice(A, id);
      expect((await rec(id)).notice_state).toBe('uncertain');
      await sendRecordingNotice(A, id);
      expect(send.fn).toHaveBeenCalledTimes(1);
      expect(await all('SELECT status FROM outbound_intents WHERE account_id=$1', [A])).toEqual([{ status: 'unknown' }]);
    });
  });
});
