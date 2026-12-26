// ca1-a: erasing a contact removes their AI calls, linked or only carrying their number, and nobody else's; the audio
// follows with the retention sweep. Real database, constrained roles; storage is replaced.
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...await original<typeof import('@/lib/storage/server')>(),
  privateObjectSize: async () => 500,
  deletePrivateObjects: async (keys: string[]) => { store.deleted.push(...keys); },
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { voiceRecordingKey } from '@/lib/storage/policy';
import { sweepVoiceData } from './retention';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const rest = String(randomInt(10_000_000, 99_999_999));
const PHONE = `9190${rest}`, TRUNK_FORM = `91090${rest}`, OTHER = `9180${rest}`;
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const contact = async (account: string, user: string, phone: string) =>
  (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Caller') RETURNING id", [account, user, phone]))[0].id as string;
async function call(o: { account?: string; contactId?: string; phone?: string; live?: boolean }) {
  const account = o.account ?? A;
  const id = (await q(`INSERT INTO voice_calls(account_id,channel,direction,status,contact_id,remote_phone,livekit_call_id,max_call_seconds,answered_at,ended_at)
    VALUES($1,'pstn','inbound',$2,$3,$4,$5,300,now(),CASE WHEN $6 THEN NULL ELSE now() END) RETURNING id`,
  [account, o.live ? 'in_progress' : 'completed', o.contactId ?? null, o.phone ?? null, randomUUID(), !!o.live]))[0].id as string;
  await q("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,0,'caller','private words')", [account, id]);
  await q("INSERT INTO voice_call_events(account_id,call_id,event_key,kind,source,applied,occurred_at) VALUES($1,$2,'e','answered','service',true,now())", [account, id]);
  await q('INSERT INTO voice_call_metrics(account_id,call_id) VALUES($1,$2)', [account, id]);
  return id;
}
/** What call-ended.ts and emergency-alert.ts leave of a call. */
async function traces(callId: string, o: { account?: string; user?: string; contactId?: string } = {}) {
  const account = o.account ?? A;
  await q("INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id) VALUES($1,'voice_call.completed','voice_call',$2,$3),($1,'voice_field.proposed','voice_call',$2,$3)", [account, callId, o.contactId ?? null]);
  await q("INSERT INTO notifications(account_id,user_id,type,contact_id,title,dedupe_key) VALUES($1,$2,'handoff_unassigned',$3,'notice',$4)", [account, o.user ?? ownerA, o.contactId ?? null, `voice-alert:${callId}`]);
}
const tracesLeft = async () => [
  (await q('SELECT DISTINCT subject_id FROM domain_events WHERE account_id=ANY($1::uuid[])', [[A, B]])).map((r) => r.subject_id as string).sort(),
  (await q('SELECT dedupe_key FROM notifications WHERE account_id=ANY($1::uuid[])', [[A, B]])).map((r) => r.dedupe_key.split(':')[1] as string).sort(),
];
const task = async (o: { callId?: string; contactId?: string }) => (await q("INSERT INTO tasks(account_id,kind,title,contact_id,voice_call_id) VALUES($1,'manual','private wish',$2,$3) RETURNING id", [A, o.contactId ?? null, o.callId ?? null]))[0].id as string;
const tasksLeft = async () => (await q('SELECT id FROM tasks WHERE account_id=$1', [A])).map((r) => r.id as string).sort();
const left = async (ids: string[]) => (await q('SELECT id FROM voice_calls WHERE id=ANY($1::uuid[])', [ids])).map((r) => r.id as string).sort();
const erase = (contactId: string) => runContactErasure(A, { contactId, requestedBy: ownerA }, randomUUID());

describe.skipIf(!ownerUrl || !workerUrl)('AI calls and contact erasure on PostgreSQL (ca1-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Voice test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Voice A',$2),($3,'Voice B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });
  afterEach(async () => {
    store.deleted.length = 0;
    for (const table of ['tasks', 'domain_events', 'notifications', 'voice_calls', 'voice_call_recordings', 'contacts']) await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });

  it('removes linked calls and unlinked ones with either form of the number, and nothing of anybody else', async () => {
    const person = await contact(A, ownerA, PHONE), other = await contact(A, ownerA, OTHER), foreign = await contact(B, ownerB, PHONE);
    const gone = [await call({ contactId: person }), await call({ phone: PHONE }), await call({ phone: TRUNK_FORM })];
    const kept = [await call({ contactId: other }), await call({ phone: OTHER }), await call({}), await call({ account: B, contactId: foreign }), await call({ account: B, phone: PHONE })];
    expect(await erase(person)).toMatchObject({ contacts: 1, voiceCalls: 3 });
    expect(await left([...gone, ...kept])).toEqual([...kept].sort());
    for (const table of ['voice_call_turns', 'voice_call_events', 'voice_call_metrics']) {
      expect((await q(`SELECT DISTINCT call_id FROM ${table} WHERE call_id=ANY($1::uuid[])`, [[...gone, ...kept]])).map((r) => r.call_id).sort()).toEqual([...kept].sort());
    }
    const [audit] = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='contact.erased' AND resource_id=$2", [A, person]);
    expect(audit.metadata.voiceCalls).toBe(3);
    expect(JSON.stringify(audit.metadata)).not.toContain(rest);
  });

  it('removes the events and alerts of those calls, also of an unknown caller, and nothing of anybody else (ca2-e)', async () => {
    const person = await contact(A, ownerA, PHONE), other = await contact(A, ownerA, OTHER), foreign = await contact(B, ownerB, PHONE);
    await traces(await call({ contactId: person }), { contactId: person });
    await traces(await call({ phone: PHONE }));
    const kept = [await call({ contactId: other }), await call({ phone: OTHER }), await call({ account: B, phone: PHONE }), await call({ account: B, contactId: foreign })];
    await traces(kept[0], { contactId: other });
    await traces(kept[1]);
    await traces(kept[2], { account: B, user: ownerB });
    await traces(kept[3], { account: B, user: ownerB, contactId: foreign });
    expect(await erase(person)).toMatchObject({ voiceCalls: 2, domainEvents: 4 });
    expect(await tracesLeft()).toEqual([[...kept].sort(), [...kept].sort()]);
  });

  it('erases an unknown caller once a contact with that number is created and erased', async () => {
    const unknown = [await call({ phone: PHONE }), await call({ phone: PHONE })];
    expect(await erase(await contact(A, ownerA, `+${PHONE}`))).toMatchObject({ voiceCalls: 2 });
    expect(await left(unknown)).toEqual([]);
  });

  it('erases the tasks of an unknown caller, which only their call leads to, and no other task (ca2-b)', async () => {
    const theirs = await call({ phone: PHONE }), someone = await call({ phone: OTHER });
    await task({ callId: theirs });
    const kept = [await task({ callId: someone }), await task({})];
    expect(await erase(await contact(A, ownerA, PHONE))).toMatchObject({ voiceCalls: 1, tasks: 1 });
    expect(await tasksLeft()).toEqual([...kept].sort());
  });

  it('erases a task that an action writes while the erasure runs (ca2-b)', async () => {
    const person = await contact(A, ownerA, PHONE), linked = await call({ contactId: person, live: true }), unknown = await call({ phone: PHONE, live: true });
    await q('BEGIN');
    // The locks of a running action (actions/run.ts): the contact and the call.
    await q('SELECT 1 FROM contacts WHERE id=$1 FOR KEY SHARE', [person]);
    await q('SELECT 1 FROM voice_calls WHERE id=ANY($1::uuid[]) FOR UPDATE', [[linked, unknown]]);
    const erased = erase(person);
    const other = new pg.Client({ connectionString: ownerUrl });
    await other.connect();
    try {
      await vi.waitFor(async () => {
        expect((await other.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
      await task({ contactId: person, callId: linked });
      await task({ callId: unknown });
    } finally {
      await other.end();
      await q('COMMIT');
    }
    expect(await erased).toMatchObject({ voiceCalls: 2 });
    expect(await tasksLeft()).toEqual([]);
  });

  it('waits for the delete of one call without a deadlock (ca2-b)', async () => {
    const person = await contact(A, ownerA, PHONE), linked = await call({ contactId: person }), known = await task({ contactId: person, callId: linked });
    await q('BEGIN');
    // delete-call.ts: the call, then its task, then the call's delete.
    await q('SELECT 1 FROM voice_calls WHERE id=$1 FOR UPDATE', [linked]);
    const erased = erase(person);
    const other = new pg.Client({ connectionString: ownerUrl });
    await other.connect();
    try {
      await vi.waitFor(async () => {
        expect((await other.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
      await q('UPDATE tasks SET voice_call_id=NULL WHERE id=$1', [known]);
      await q('DELETE FROM voice_calls WHERE id=$1', [linked]);
    } finally {
      await other.end();
      await q('COMMIT');
    }
    expect(await erased).toMatchObject({ voiceCalls: 0, tasks: 1 });
    expect(await tasksLeft()).toEqual([]);
  });

  it('retention removes an unknown caller\'s task with the number, also while it is open, and keeps a known caller\'s (ca2-b)', async () => {
    const person = await contact(A, ownerA, OTHER), old = [await call({ phone: PHONE }), await call({ contactId: person })], fresh = await call({ phone: PHONE });
    await q("UPDATE voice_calls SET started_at=now()-interval '400 days', answered_at=now()-interval '400 days', ended_at=now()-interval '400 days' WHERE id=ANY($1::uuid[])", [old]);
    await task({ callId: old[0] });
    const kept = [await task({ callId: old[1], contactId: person }), await task({ callId: fresh })];
    await sweepVoiceData(A);
    expect(await tasksLeft()).toEqual([...kept].sort());
  });

  it('never deletes the call of another number that only looks like a trunk-0 form', async () => {
    // +49 30 1234567 (Berlin) and +49 31234567: two different German numbers.
    const person = await contact(A, ownerA, '+49 30 1234567'), own = await call({ phone: '49301234567' }), someoneElse = await call({ phone: '4931234567' });
    expect(await erase(person)).toMatchObject({ voiceCalls: 1 });
    expect(await left([own, someoneElse])).toEqual([someoneElse]);
  });

  it('finds the calls of a contact whose number was saved with 00 instead of +', async () => {
    const unlinked = await call({ phone: PHONE });
    expect(await erase(await contact(A, ownerA, `00${PHONE}`))).toMatchObject({ voiceCalls: 1 });
    expect(await left([unlinked])).toEqual([]);
  });

  it('erases a call that is being stored for the contact at that moment', async () => {
    const person = await contact(A, ownerA, PHONE);
    await q('BEGIN');
    const arriving = await call({ contactId: person, live: true });
    const erased = erase(person);
    const other = new pg.Client({ connectionString: ownerUrl });
    await other.connect();
    try {
      await vi.waitFor(async () => {
        expect((await other.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
    } finally {
      await other.end();
      await q('COMMIT');
    }
    expect(await erased).toMatchObject({ voiceCalls: 1 });
    expect(await left([arriving])).toEqual([]);
  });

  it('finds the calls of a contact that a member had deleted, once it is created again and erased', async () => {
    const person = await contact(A, ownerA, PHONE), linked = await call({ contactId: person });
    await q('DELETE FROM contacts WHERE id=$1', [person]);
    expect(await left([linked])).toEqual([linked]);
    expect(await erase(await contact(A, ownerA, PHONE))).toMatchObject({ voiceCalls: 1 });
    expect(await left([linked])).toEqual([]);
  });

  it('erases a running call; its audio waits for the upload address to end, then goes', async () => {
    const person = await contact(A, ownerA, PHONE), live = await call({ contactId: person, live: true });
    const [{ id }] = await q(`INSERT INTO voice_call_recordings(account_id,call_id,mime_type,byte_size,upload_expires_at)
      VALUES($1,$2,'audio/ogg',500,now()+interval '10 minutes') RETURNING id`, [A, live]);
    expect(await erase(person)).toMatchObject({ voiceCalls: 1 });
    expect(await left([live])).toEqual([]);
    // The service's next post finds no call, so nothing can be written back.
    await expect(q("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,9,'caller','late words')", [A, live])).rejects.toMatchObject({ code: '23503' });
    expect((await q('SELECT call_id FROM voice_call_recordings WHERE id=$1', [id]))[0].call_id).toBeNull();
    await sweepVoiceData(A);
    expect(store.deleted).toEqual([]);
    await q("UPDATE voice_call_recordings SET upload_expires_at=now()-interval '61 minutes' WHERE id=$1", [id]);
    expect(await sweepVoiceData(A)).toBe(1);
    expect(store.deleted).toEqual([voiceRecordingKey(A, id)]);
    expect(await q('SELECT 1 FROM voice_call_recordings WHERE id=$1', [id])).toEqual([]);
  });
});
