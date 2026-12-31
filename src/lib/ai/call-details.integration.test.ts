// v3.4-b on PostgreSQL, with object storage, the speech provider and the chat model faked: the 'ai.call_details' job (queueing, filling an
// empty field, suggestions, charging), what staff see and decide, and what goes when a contact, a recording or a workspace's right to it goes.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>() }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...await original<typeof import('@/lib/storage/server')>(),
  storageConfigured: () => true,
  isMissingObject: (error: { name?: string }) => error?.name === 'NoSuchKey',
  putPrivateObjectOnce: async (key: string, body: Uint8Array) => { store.objects.set(key, new Uint8Array(body)); return 'stored'; },
  getPrivateObject: async (key: string) => {
    const body = store.objects.get(key);
    if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    return { body: new Response(body as Uint8Array<ArrayBuffer>).body!, size: body.byteLength };
  },
  deletePrivateObjects: async (keys: string[]) => { for (const key of keys) store.objects.delete(key); },
}));

import { createAdminClient } from '@/lib/data/admin';
import type { Member } from '@/lib/calls/call-actions';
import { completeRecording, deleteRecording, finalizeRecording, saveRecordingSettings, startRecording, storeChunk } from '@/lib/calls/recordings';
import { enqueueCallTranscript, handleCallTranscribeJob } from '@/lib/calls/transcripts';
import { decideAiSuggestion, listAiSuggestions, type SuggestionDecision } from '@/lib/contacts/ai-suggestions';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { handleCallDetailsJob } from './call-details';
import { createFakeTransport, setAiTransportForTests, type FakeChatArgs, type FakeTransport } from './providers/fake';
import { AiError, type ProviderResult } from './types';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = { WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_RECORDING_ENABLED: 'true', AI_ENABLED: '', AI_TRANSCRIBE_PROVIDER: 'openai',
  AI_TRANSCRIBE_API_KEY: 'test-only-key', AI_TRANSCRIBE_MODEL: 'test-speech', VOICE_TRANSCRIPTS_ENABLED: '', GEMINI_API_KEY: 'test-only-gemini-key',
  AI_CONTACT_DETAILS_V2_ENABLED: 'true' };
const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), scopedA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, scopedA, viewerA, ownerB];
const seed = String(Date.now()).slice(-8);
const as = (userId: string, role: Member['role'] = 'agent', accountId = A): Member => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), agent = as(agentA), scoped = as(scopedA), viewer = as(viewerA, 'viewer'), other = as(ownerB, 'owner', B);
const AUDIO = new Uint8Array(4_000);
AUDIO.set([0x1a, 0x45, 0xdf, 0xa3]);
const SPOKEN = 'thank you for calling, this is Priya. hi, I am Asha Zebrano of Quokkaworks, mail me at asha.zebrano@quokka.example or on 9876501234';

let db: pg.Client;
let number: string, field: string, choice: string, fieldB: string;
let seq = 0;
const transcribe = vi.fn<NonNullable<FakeTransport['transcribe']>>();
const chat = vi.fn<(args: FakeChatArgs) => Promise<ProviderResult>>();
let logged: unknown[][] = [];
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const says = (values: Record<string, unknown>, confidence = 0.95) => chat.mockResolvedValue({ usage: null,
  text: JSON.stringify({ values, confidence: Object.fromEntries(Object.keys(values).map((key) => [key, confidence])) }) });
const setting = (columns: { call_details_enabled?: boolean; call_detail_fields?: string[]; monthly_token_cap?: number | null }) => db.query(
  `INSERT INTO ai_workspace_settings(account_id,call_details_enabled,call_detail_fields,monthly_token_cap) VALUES($1,$2,$3,$4)
   ON CONFLICT (account_id) DO UPDATE SET call_details_enabled=$2, call_detail_fields=$3, monthly_token_cap=$4`,
  [A, columns.call_details_enabled ?? true, JSON.stringify(columns.call_detail_fields ?? ['name', 'email', 'company', `custom:${field}`]), columns.monthly_token_cap ?? null]);
const contactOf = (id: string) => one(`SELECT k.name, k.email, k.company, k.phone, (SELECT value FROM contact_custom_values v WHERE v.contact_id=k.id AND v.custom_field_id=$2) AS custom
  FROM contacts k WHERE k.id=$1`, [id, field]);
const suggestions = (contactId: string) => all('SELECT field, value, status, decided_by FROM ai_contact_suggestions WHERE contact_id=$1 ORDER BY field', [contactId]);
const activity = (contactId: string) => all('SELECT kind, detail, actor_id FROM contact_activity WHERE contact_id=$1 ORDER BY created_at, id', [contactId]);
const detailJobs = () => all("SELECT payload, dedupe_key, lane_key, max_attempts FROM jobs WHERE tenant_id=$1 AND type='ai.call_details' ORDER BY created_at", [A]);
const charges = async () => Number((await one("SELECT count(*) AS n FROM ai_usage_log WHERE account_id=$1 AND mode='call_details'", [A])).n);
const run = (recordingId: string, request = 1, attempts = 1) => handleCallDetailsJob(A, { recordingId, request }, { attempts, maxAttempts: 3 });
/** Decides as `who`; `current` is what their card shows, by default what the list says now. */
const decide = async (who: Member, contactId: string, id: string, decision: SuggestionDecision, current?: string | null) => decideAiSuggestion(createAdminClient(),
  { ...who, callRole: who.role }, contactId, id, decision,
  current !== undefined ? current : (await listAiSuggestions(who, contactId)).find((s) => s.id === id)?.current ?? null);

async function person(columns: { name?: string | null; company?: string | null } = {}, account = A, user = ownerA): Promise<string> {
  return (await one('INSERT INTO contacts(account_id,user_id,phone,name,company) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, user, `+9155${String(++seq).padStart(3, '0')}${seed.slice(-5)}`, columns.name ?? null, columns.company ?? null])).id;
}
/** A finished recording of a call with this contact, written out. */
async function called(contact: string, { transcript = true } = {}) {
  const conversation = (await one(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)
    ON CONFLICT DO NOTHING RETURNING id`, [A, ownerA, contact, number]) ?? await one('SELECT id FROM conversations WHERE contact_id=$1', [contact])).id as string;
  const call = (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,started_at,accepted_at,last_event_at)
    VALUES($1,$2,$3,'inbound','accepted',$4,$5,$6,now(),now(),now()) RETURNING id`, [A, number, `wacid.v34b.${seed}.${++seq}`, contact, conversation, agentA])).id as string;
  const started = await startRecording(agent, call, { mimeType: 'audio/webm', manual: false });
  if (!started.recording) throw new Error(started.reason);
  for (const index of [0, 1]) await storeChunk(agent, call, index, AUDIO.slice(index * 2_000, (index + 1) * 2_000));
  await db.query("UPDATE whatsapp_calls SET status='completed', ended_at=now(), duration_seconds=8 WHERE id=$1", [call]);
  await completeRecording(agent, call, { partial: false });
  await finalizeRecording(A, started.recording_id);
  if (transcript) await handleCallTranscribeJob(A, { recordingId: started.recording_id, request: 1 }, { attempts: 1, maxAttempts: 3 });
  return { call, contact, conversation, id: started.recording_id };
}
/** A contact with another name and company than the ones heard, and the suggestions of one call. */
async function suggested(company: string | null = null) {
  const contact = await person({ name: 'Old Name', company });
  says({ name: 'Asha Zebrano', ...(company ? { company: 'Quokkaworks' } : {}) });
  const r = await called(contact);
  await run(r.id);
  return { ...r, list: await listAiSuggestions(owner, contact) };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('contact details from calls on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Details test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Details A',$2),($3,'Details B',$4)", [A, ownerA, B, ownerB]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')",
      [A, ownerA, agentA, scopedA, viewerA, B, ownerB]);
    await db.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,'Priya Sharma','priya@details.example',$2,'agent')", [agentA, A]);
    number = (await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected') RETURNING id", [A, ownerA, `6${seed}`])).id;
    // scopedA may work on no number at all.
    await db.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
    await db.query("INSERT INTO ai_configs(account_id,provider,model,is_active,created_by) VALUES($1,'gemini','gemini-test',true,$2)", [A, ownerA]);
    const custom = async (account: string, user: string, name: string, type: string, options: string[] | null = null) => (await one(
      'INSERT INTO custom_fields(account_id,user_id,field_name,field_type,field_options) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [account, user, name, type, options && JSON.stringify(options)])).id as string;
    field = await custom(A, ownerA, 'Pets', 'number');
    choice = await custom(A, ownerA, 'Plan', 'choice', ['Silver', 'Gold']);
    fieldB = await custom(B, ownerB, 'Pets', 'number');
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
    store.objects.clear();
    logged = [];
    transcribe.mockReset().mockResolvedValue({ text: SPOKEN, language: 'en', usage: null, seconds: null });
    chat.mockReset();
    says({});
    setAiTransportForTests({ ...createFakeTransport(), transcribe, chat });
    for (const level of ['info', 'log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    await saveRecordingSettings(owner, { mode: 'all', retention_days: 90, consent_confirmed: true, notice_enabled: false, notice_text: null, transcripts_enabled: true });
    await setting({});
  });
  afterEach(async () => {
    setAiTransportForTests(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const table of ['whatsapp_call_recordings', 'whatsapp_call_recording_settings', 'whatsapp_calls', 'contacts', 'audit_logs', 'ai_usage_log', 'usage_events', 'usage_counters', 'ai_workspace_settings', 'workspace_inbox_settings'])
      await db.query(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
    await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
    await db.query('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1', [A]);
  });

  describe('queueing', () => {
    it('queues one job of ids only with a finished text, not again for the same request, and once more for a new one', async () => {
      const r = await called(await person());
      const job = (request: number) => ({ payload: { recordingId: r.id, request }, dedupe_key: `call-details:${r.id}:${request}`, lane_key: 'call-transcribe', max_attempts: 3 });
      expect(await detailJobs()).toEqual([job(1)]);
      await handleCallTranscribeJob(A, { recordingId: r.id, request: 1 }, { attempts: 1, maxAttempts: 3 });
      expect(await detailJobs()).toEqual([job(1)]);
      await db.query("UPDATE whatsapp_call_transcripts SET status='failed', text=NULL, error_code='unavailable' WHERE recording_id=$1", [r.id]);
      expect(await enqueueCallTranscript({ accountId: A, recordingId: r.id, requestedBy: agentA })).toBe('queued');
      await handleCallTranscribeJob(A, { recordingId: r.id, request: 2 }, { attempts: 1, maxAttempts: 3 });
      expect(await detailJobs()).toEqual([job(1), job(2)]);
    });

    it('queues nothing while the setting or the switch is off, no field is chosen, or the call had no words', async () => {
      await setting({ call_details_enabled: false });
      await called(await person());
      await setting({ call_detail_fields: [] });
      await called(await person());
      await setting({});
      vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', '1');
      await called(await person());
      vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', 'true');
      transcribe.mockResolvedValue({ text: '', language: 'en', usage: null, seconds: null });
      await called(await person());
      expect(await detailJobs()).toEqual([]);
    });
  });

  describe('the job', () => {
    it('fills empty fields once, as the AI, and runs twice for one charge', async () => {
      const contact = await person();
      const phone = (await contactOf(contact)).phone;
      says({ name: 'Asha Zebrano', company: 'Quokkaworks', [`custom:${field}`]: 3, [`custom:${fieldB}`]: 9, phone: '+919876501234' });
      const r = await called(contact);
      await run(r.id);
      const filled = { name: 'Asha Zebrano', email: 'asha.zebrano@quokka.example', company: 'Quokkaworks', phone, custom: '3' };
      expect(await contactOf(contact)).toEqual(filled);
      const rows = await activity(contact);
      expect(rows).toHaveLength(4);
      for (const row of rows) expect(row).toMatchObject({ actor_id: null, detail: { by: 'ai' } });
      expect(rows.map((row) => row.detail.field ?? row.detail.field_id).sort()).toEqual(['company', 'email', field, 'name'].sort());
      expect(await charges()).toBe(1);
      const usage = () => all("SELECT metric, value FROM usage_counters WHERE account_id=$1 AND metric LIKE 'ai_%' ORDER BY metric", [A]);
      const before = await usage();
      await run(r.id, 1, 2);
      expect(await contactOf(contact)).toEqual(filled);
      expect(await activity(contact)).toHaveLength(4);
      expect(await suggestions(contact)).toEqual([]);
      expect([await charges(), await usage()]).toEqual([1, before]);
      expect((await one('SELECT count(*)::int AS n FROM contact_custom_values WHERE custom_field_id=$1', [fieldB])).n).toBe(0);
    });

    it('sends the model no email address or number, and asks it for neither', async () => {
      await run((await called(await person())).id);
      const sent = JSON.stringify(chat.mock.calls[0][0]);
      expect(sent).toContain('Quokkaworks');
      for (const secret of ['asha.zebrano@quokka.example', '9876501234']) expect(sent).not.toContain(secret);
      expect(chat.mock.calls[0][0].systemPrompt).not.toMatch(/email:/);
    });

    it('never changes a filled field: one suggestion, also when it runs twice; the same value and staff names give none', async () => {
      const contact = await person({ name: 'Old Name', company: 'quokkaworks' });
      says({ name: 'Asha Zebrano', company: 'Quokkaworks' });
      const r = await called(contact);
      for (const attempt of [1, 2]) await run(r.id, 1, attempt);
      expect(await contactOf(contact)).toMatchObject({ name: 'Old Name', company: 'quokkaworks' });
      expect(await suggestions(contact)).toEqual([{ field: 'name', value: 'Asha Zebrano', status: 'waiting', decided_by: null }]);
      // The next call says the same: it is not asked twice. Another one hears the member of staff.
      await run((await called(contact)).id);
      says({ name: 'Priya' });
      await run((await called(contact)).id);
      expect(await suggestions(contact)).toHaveLength(1);
      // Their address is not the customer's either.
      transcribe.mockResolvedValue({ text: 'write to me at priya@details.example', language: 'en', usage: null, seconds: null });
      const quiet = await person();
      await run((await called(quiet)).id);
      expect(await contactOf(quiet)).toMatchObject({ name: null, email: null });
    });

    it('leaves a value alone that a member saves at the same moment', async () => {
      const contact = await person();
      await setting({ call_detail_fields: [`custom:${field}`] });
      await db.query("INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,'')", [A, contact, field]);
      says({ [`custom:${field}`]: 3 });
      const r = await called(contact);
      await db.query('BEGIN');
      try {
        await db.query("UPDATE contact_custom_values SET value='7' WHERE contact_id=$1", [contact]);
        const job = run(r.id);
        const pid = (await one('SELECT pg_backend_pid() AS pid')).pid;
        await vi.waitFor(async () => expect(await all('SELECT 1 FROM pg_locks l WHERE NOT l.granted AND $1 = ANY(pg_blocking_pids(l.pid))', [pid])).not.toEqual([]), { timeout: 15_000, interval: 50 });
        await db.query('COMMIT');
        await job;
      } finally {
        await db.query('ROLLBACK');
      }
      expect((await contactOf(contact)).custom).toBe('7');
      expect(await suggestions(contact)).toMatchObject([{ field: `custom:${field}`, value: '3', status: 'waiting' }]);
    });

    it('keeps the values out of jobs, logs, activity and send records', async () => {
      const contact = await person({ name: 'Old Name' });
      says({ name: 'Asha Zebrano', company: 'Quokkaworks' });
      const r = await called(contact);
      await run(r.id);
      expect(await suggestions(contact)).toHaveLength(1);
      const kept = JSON.stringify([logged, await all('SELECT to_jsonb(j) AS j FROM jobs j WHERE tenant_id=$1', [A]), await activity(contact),
        await all('SELECT to_jsonb(o) AS o FROM outbound_intents o WHERE account_id=$1', [A]), await all('SELECT to_jsonb(l) AS l FROM ai_usage_log l WHERE account_id=$1', [A])]);
      for (const value of ['Zebrano', 'zebrano', 'Quokkaworks']) expect(kept).not.toContain(value);
      expect(logged.length).toBeGreaterThan(0);
    });

    it('does nothing when the setting or switch went off, for an older request, a broken payload or another workspace', async () => {
      const contact = await person();
      const r = await called(contact);
      says({ name: 'Asha Zebrano' });
      await setting({ call_details_enabled: false });
      await run(r.id);
      await setting({});
      vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', '');
      await run(r.id);
      vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', 'true');
      await run(r.id, 2);
      await handleCallDetailsJob(A, { recordingId: r.id, request: 'x' }, { attempts: 1, maxAttempts: 3 });
      await handleCallDetailsJob(B, { recordingId: r.id, request: 1 }, { attempts: 1, maxAttempts: 3 });
      expect(chat).not.toHaveBeenCalled();
      expect(await contactOf(contact)).toMatchObject({ name: null, email: null });
    });

    it('asks no model over the AI budget; what code finds is still kept', async () => {
      const contact = await person();
      const r = await called(contact);
      await setting({ monthly_token_cap: 1000 });
      await run(r.id);
      expect(chat).not.toHaveBeenCalled();
      expect(await charges()).toBe(0);
      expect(await contactOf(contact)).toMatchObject({ name: null, company: null, email: 'asha.zebrano@quokka.example' });
    });

    it('tries again after a provider error, ends quietly the last time, and drops an answer that is no JSON', async () => {
      const contact = await person();
      const r = await called(contact);
      chat.mockRejectedValue(new AiError('down for Asha Zebrano', { code: 'provider_error', status: 502 }));
      for (const attempt of [1, 2]) await expect(run(r.id, 1, attempt)).rejects.toThrow(/^Call details not read: provider_error$/);
      expect(await contactOf(contact)).toMatchObject({ email: null });
      says({ name: 'Asha Zebrano' });
      await run(r.id, 1, 3);
      expect(await contactOf(contact)).toMatchObject({ name: 'Asha Zebrano', email: 'asha.zebrano@quokka.example' });
      const last = await person();
      const s = await called(last);
      chat.mockResolvedValue({ text: 'I heard Asha', usage: null });
      await run(s.id);
      expect(await contactOf(last)).toMatchObject({ name: null, email: 'asha.zebrano@quokka.example' });
    });
  });

  describe('staff', () => {
    it('shows the current and the heard value with the call; "use" pressed twice at once writes once', async () => {
      const s = await suggested();
      expect(s.list).toEqual([{ id: expect.any(String), field: 'name', field_name: null, current: 'Old Name', value: 'Asha Zebrano', call_id: s.call,
        call_started_at: expect.stringMatching(/Z$/), created_at: expect.stringMatching(/Z$/) }]);
      const before = (await activity(s.contact)).length;
      expect((await Promise.all([1, 2].map(() => decide(agent, s.contact, s.list[0].id, 'use')))).sort()).toEqual(['decided', 'ok']);
      expect(await contactOf(s.contact)).toMatchObject({ name: 'Asha Zebrano' });
      expect((await activity(s.contact)).slice(before)).toEqual([{ kind: 'field_changed', detail: { field: 'name', by: 'ai' }, actor_id: agentA }]);
      expect(await suggestions(s.contact)).toMatchObject([{ status: 'used', decided_by: agentA }]);
      expect(await decide(agent, s.contact, s.list[0].id, 'dismiss')).toBe('decided');
      expect(await listAiSuggestions(owner, s.contact)).toEqual([]);
    });

    it('"use" writes nothing when the field changed after the card was shown, and works with what it has now', async () => {
      const s = await suggested();
      const id = s.list[0].id;
      await db.query("UPDATE contacts SET name='Asha Typed By Hand' WHERE id=$1", [s.contact]);
      const before = await activity(s.contact);
      expect(await decide(agent, s.contact, id, 'use', 'Old Name')).toBe('changed');
      expect(await decide(agent, s.contact, id, 'use', null)).toBe('changed');
      expect(await contactOf(s.contact)).toMatchObject({ name: 'Asha Typed By Hand' });
      expect(await suggestions(s.contact)).toMatchObject([{ status: 'waiting', decided_by: null }]);
      expect(await activity(s.contact)).toEqual(before);
      expect(await decide(agent, s.contact, id, 'use', 'Asha Typed By Hand')).toBe('ok');
      expect(await contactOf(s.contact)).toMatchObject({ name: 'Asha Zebrano' });
      // A custom field, and one that was emptied meanwhile.
      const contact = await person();
      await setting({ call_detail_fields: [`custom:${field}`] });
      const pets = (value: string) => db.query(`INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)
        ON CONFLICT (contact_id,custom_field_id) DO UPDATE SET value=EXCLUDED.value`, [A, contact, field, value]);
      await pets('2');
      says({ [`custom:${field}`]: 3 });
      await run((await called(contact)).id);
      const [row] = await listAiSuggestions(agent, contact);
      await pets('5');
      expect(await decide(agent, contact, row.id, 'use', '2')).toBe('changed');
      expect((await contactOf(contact)).custom).toBe('5');
      await pets(' ');
      expect(await decide(agent, contact, row.id, 'use', null)).toBe('ok');
      expect((await contactOf(contact)).custom).toBe('3');
    });

    it('dismissed changes nothing and is not suggested again after the next call', async () => {
      const s = await suggested();
      expect(await decide(agent, s.contact, s.list[0].id, 'dismiss')).toBe('ok');
      expect(await contactOf(s.contact)).toMatchObject({ name: 'Old Name' });
      await run((await called(s.contact)).id);
      expect(await suggestions(s.contact)).toMatchObject([{ status: 'dismissed', decided_by: agentA }]);
    });

    it('a value the custom field no longer takes stays waiting', async () => {
      const contact = await person({ name: 'Asha Zebrano' });
      await setting({ call_detail_fields: [`custom:${choice}`] });
      await db.query("INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,'Silver')", [A, contact, choice]);
      says({ [`custom:${choice}`]: 'gold' });
      await run((await called(contact)).id);
      const [row] = await listAiSuggestions(agent, contact);
      expect(row).toMatchObject({ field_name: 'Plan', current: 'Silver', value: 'Gold' });
      await db.query(`UPDATE custom_fields SET field_options='["Silver","Bronze"]' WHERE id=$1`, [choice]);
      expect(await decide(agent, contact, row.id, 'use')).toBe('not_writable');
      expect(await suggestions(contact)).toMatchObject([{ status: 'waiting' }]);
      expect(await decide(agent, contact, row.id, 'dismiss')).toBe('ok');
    });

    it('a member who may not see the call, another workspace and a switched-off feature get nothing', async () => {
      const s = await suggested();
      const id = s.list[0].id;
      for (const who of [scoped, other]) {
        expect(await listAiSuggestions(who, s.contact)).toEqual([]);
        for (const decision of ['use', 'dismiss'] as const) expect(await decide(who, s.contact, id, decision)).toBe('not_found');
      }
      // The suggestion of one contact through the address of another.
      expect(await decide(agent, await person(), id, 'use')).toBe('not_found');
      vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', '');
      expect(await listAiSuggestions(owner, s.contact)).toEqual([]);
      expect(await decide(owner, s.contact, id, 'use')).toBe('not_found');
      expect(await contactOf(s.contact)).toMatchObject({ name: 'Old Name' });
      expect(await suggestions(s.contact)).toMatchObject([{ status: 'waiting' }]);
    });

    it('a member with masked numbers sees no number in a value', async () => {
      const contact = await person({ name: '+919876501111' });
      says({ name: 'Asha Zebrano' });
      const r = await called(contact);
      await run(r.id);
      await db.query("UPDATE ai_contact_suggestions SET value='Asha +91 98765 01234' WHERE contact_id=$1", [contact]);
      await db.query('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, agentA]);
      const [masked] = await listAiSuggestions(agent, contact);
      expect(masked.value).toContain('Asha');
      for (const text of [masked.value, masked.current ?? '']) expect(text.replace(/\D/g, '')).not.toMatch(/98765/);
      expect((await listAiSuggestions(owner, contact))[0]).toMatchObject({ current: '+919876501111', value: 'Asha +91 98765 01234' });
      // They answer with what they were shown; the full value is written.
      expect(await decide(agent, contact, masked.id, 'use', 'Old Name')).toBe('changed');
      expect(await decide(agent, contact, masked.id, 'use', masked.current)).toBe('ok');
      expect(await contactOf(contact)).toMatchObject({ name: 'Asha +91 98765 01234' });
    });

    it('the database itself refuses a viewer, another member\'s name on a decision, other columns and an insert', async () => {
      const s = await suggested();
      const id = s.list[0].id;
      const close = (who: Member, by: string) => withTenant(who, (tx) => tx.$executeRaw`UPDATE ai_contact_suggestions
        SET status='dismissed', decided_by=${by}::uuid, decided_at=now() WHERE id=${id}::uuid`);
      expect(await close(viewer, viewerA)).toBe(0);
      expect(await close(other, ownerB)).toBe(0);
      await expect(close(agent, ownerA)).rejects.toThrow(/row-level security/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`UPDATE ai_contact_suggestions SET value='x' WHERE id=${id}::uuid`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`DELETE FROM ai_contact_suggestions WHERE id=${id}::uuid`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(owner, (tx) => tx.$executeRaw`INSERT INTO ai_contact_suggestions(account_id,contact_id,call_id,recording_id,field,value)
        VALUES(${A}::uuid,${s.contact}::uuid,${s.call}::uuid,${s.id}::uuid,'email','x@example.com')`)).rejects.toThrow(/permission denied/);
      expect(await suggestions(s.contact)).toMatchObject([{ status: 'waiting' }]);
      expect(await close(agent, agentA)).toBe(1);
    });
  });

  describe('what goes with it', () => {
    it('erasing the contact removes its suggestions, and a job that runs later stores nothing', async () => {
      const s = await suggested('Older Co');
      const keep = await suggested();
      expect(s.list).toHaveLength(2);
      expect(await runContactErasure(A, { contactId: s.contact })).not.toBeNull();
      await run(s.id);
      expect(await all('SELECT contact_id FROM ai_contact_suggestions WHERE account_id=$1', [A])).toEqual([{ contact_id: keep.contact }]);
    });

    it('deleting the recording removes them too', async () => {
      const s = await suggested();
      await deleteRecording(owner, s.call);
      expect(await suggestions(s.contact)).toEqual([]);
    });

    it('a merge moves them, also when both contacts have one for the same field, and later ones go to the contact that stays', async () => {
      const keep = await suggested(), gone = await suggested();
      // Two contacts with different numbers are never merged.
      await db.query("UPDATE contacts SET phone='' WHERE id=$1", [gone.contact]);
      await mergeContacts(owner, keep.contact, gone.contact);
      expect(await suggestions(gone.contact)).toEqual([]);
      expect(await suggestions(keep.contact)).toHaveLength(2);
      const list = await listAiSuggestions(agent, keep.contact);
      expect(await decide(agent, keep.contact, list[0].id, 'use')).toBe('ok');
      // The other one now says what the contact has.
      expect(await listAiSuggestions(agent, keep.contact)).toEqual([]);
    });
  });
});
