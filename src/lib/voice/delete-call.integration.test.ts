// ca1-a: deleting one AI call. Who may, which calls, what goes with it, and what the audit row holds. Real database with
// the constrained roles; storage is replaced.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...await original<typeof import('@/lib/storage/server')>(),
  deletePrivateObjects: async (keys: string[]) => { store.deleted.push(...keys); },
}));

import { ForbiddenError } from '@/lib/auth/errors';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { voiceRecordingKey } from '@/lib/storage/policy';
import { issueInboundToken } from './call-tokens';
import { deleteVoiceCall } from './delete-call';
import { sweepVoiceData } from './retention';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, ownerB];
const PHONE = '919000033333';
const admin = { accountId: A, userId: adminA, role: 'admin' as const };
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
async function call(status: 'completed' | 'in_progress' | 'ringing' | 'unknown' = 'completed') {
  const id = (await q(`INSERT INTO voice_calls(account_id,channel,direction,status,remote_phone,livekit_call_id,max_call_seconds,answered_at,ended_at)
    VALUES($1,'pstn','inbound',$2::text,$3,$4,300,CASE WHEN $2::text IN ('completed','in_progress') THEN now() END,CASE WHEN $2::text IN ('completed','unknown') THEN now() END) RETURNING id`,
  [A, status, PHONE, randomUUID()]))[0].id as string;
  await q("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,0,'caller','private words')", [A, id]);
  return id;
}
const exists = async (id: string) => (await q('SELECT 1 FROM voice_calls WHERE id=$1', [id])).length === 1;
const audits = () => q("SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=ANY($1::uuid[]) AND action='voice.call.deleted'", [[A, B]]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('deleteVoiceCall on PostgreSQL (ca1-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Voice test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Voice A',$2),($3,'Voice B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')", [A, ownerA, adminA, agentA, B, ownerB]);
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
    store.deleted.length = 0;
    await q('DELETE FROM voice_calls WHERE account_id=$1', [A]);
    await q('DELETE FROM voice_call_recordings WHERE account_id=$1', [A]);
    await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [A]);
  });

  it('an admin deletes one ended call with its words; the audio goes with the next sweep; the audit row has no number', async () => {
    const id = await call(), other = await call();
    const [{ id: rec }] = await q(`INSERT INTO voice_call_recordings(account_id,call_id,status,mime_type,byte_size,ready_at,upload_expires_at)
      VALUES($1,$2,'ready','audio/ogg',500,now(),now()-interval '2 hours') RETURNING id`, [A, id]);
    await deleteVoiceCall(admin, id);
    expect([await exists(id), await exists(other)]).toEqual([false, true]);
    expect(await q('SELECT call_id FROM voice_call_turns WHERE account_id=$1', [A])).toEqual([{ call_id: other }]);
    expect((await q('SELECT call_id FROM voice_call_recordings WHERE id=$1', [rec]))[0].call_id).toBeNull();
    expect(await sweepVoiceData(A)).toBe(1);
    expect(store.deleted).toEqual([voiceRecordingKey(A, rec)]);
    expect(await audits()).toEqual([{ user_id: adminA, resource_id: id, metadata: {} }]);
    await expect(deleteVoiceCall(admin, id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(await audits()).toHaveLength(1);
  });

  it('takes the call\'s events and alert along, and leaves those of another call (ca2-e)', async () => {
    const id = await call(), other = await call();
    for (const callId of [id, other]) {
      await q("INSERT INTO domain_events(account_id,type,subject_kind,subject_id) VALUES($1,'voice_call.completed','voice_call',$2)", [A, callId]);
      await q("INSERT INTO notifications(account_id,user_id,type,title,dedupe_key) VALUES($1,$2,'handoff_unassigned','notice',$3)", [A, ownerA, `voice-alert:${callId}`]);
    }
    await deleteVoiceCall(admin, id);
    expect(await q('SELECT subject_id FROM domain_events WHERE account_id=$1', [A])).toEqual([{ subject_id: other }]);
    expect(await q('SELECT dedupe_key FROM notifications WHERE account_id=$1', [A])).toEqual([{ dedupe_key: `voice-alert:${other}` }]);
    for (const table of ['domain_events', 'notifications', 'audit_logs']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [A]);
  });

  it('takes an unknown caller\'s task along, and leaves a known caller\'s (ca2-b)', async () => {
    const id = await call();
    const [{ id: person }] = await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Caller') RETURNING id", [A, ownerA, PHONE]);
    await q("INSERT INTO tasks(account_id,kind,title,contact_id,voice_call_id) VALUES($1,'manual','unknown',NULL,$2),($1,'manual','known',$3,$2)", [A, id, person]);
    await deleteVoiceCall(admin, id);
    expect(await q('SELECT title, voice_call_id FROM tasks WHERE account_id=$1', [A])).toEqual([{ title: 'known', voice_call_id: null }]);
    await q('DELETE FROM contacts WHERE id=$1', [person]);
    await q('DELETE FROM audit_logs WHERE account_id=$1', [A]);
  });

  it('refuses an agent, an admin whose permission was taken away, another workspace and a bad id', async () => {
    const id = await call(), before = (await audits()).length;
    await expect(deleteVoiceCall({ accountId: A, userId: agentA, role: 'agent' }, id)).rejects.toBeInstanceOf(ForbiddenError);
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'admin','voice.settings',$2)", [A, ownerA]);
    await expect(deleteVoiceCall(admin, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(deleteVoiceCall({ accountId: B, userId: ownerB, role: 'owner' }, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(deleteVoiceCall({ accountId: A, userId: ownerA, role: 'owner' }, 'x')).rejects.toMatchObject({ code: 'not_found' });
    expect(await exists(id)).toBe(true);
    expect(await audits()).toHaveLength(before);
  });

  it('refuses a call that still runs, and takes one the sweep closed as unknown', async () => {
    for (const status of ['ringing', 'in_progress'] as const) {
      const id = await call(status);
      await expect(deleteVoiceCall(admin, id)).rejects.toMatchObject({ code: 'call_running', status: 409 });
      expect(await exists(id)).toBe(true);
    }
    const closed = await call('unknown');
    await deleteVoiceCall(admin, closed);
    expect(await exists(closed)).toBe(false);
  });

  it('refuses a call the sweep closed while the voice service still holds its live-call slot', async () => {
    const id = await call('unknown');
    await withTenant({ accountId: A, role: 'owner' }, (tx) => issueInboundToken(tx,
      { callId: id, agentId: null, instanceId: randomBytes(16).toString('base64url'), attempt: 1, maxCallSeconds: 300 }), getWorkerPrisma());
    await expect(deleteVoiceCall(admin, id)).rejects.toMatchObject({ code: 'call_running', status: 409 });
    await q("UPDATE voice_call_tokens SET slot_until=now()-interval '1 second' WHERE call_id=$1", [id]);
    await deleteVoiceCall(admin, id);
    expect(await exists(id)).toBe(false);
  });

  it('refuses a call that is reopened while the delete waits for it', async () => {
    const id = await call('unknown');
    await q('BEGIN');
    await q("UPDATE voice_calls SET status='in_progress', answered_at=now(), ended_at=NULL WHERE id=$1", [id]);
    const refused = expect(deleteVoiceCall(admin, id)).rejects.toMatchObject({ code: 'call_running' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await q('COMMIT');
    await refused;
    expect(await exists(id)).toBe(true);
  });
});
