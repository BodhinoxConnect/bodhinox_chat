// left-a missed-call message on PostgreSQL with the real sender and Meta's HTTP answers faked: text inside the 24-hour
// window, the utility template outside it, nothing otherwise; at most one message per call whatever happens; every case in
// which nothing may be sent; one job per missed call on all three paths; tenancy.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processWebhook } from '../process-webhook';
import { runHoursReject } from './hours-reject';
import { MISSED_CALL_MESSAGE_JOB, runMissedCallMessage } from './missed-call-message';
import { runCallsSweep } from './sweep';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
const phoneId = `31${seed}`, waba = `32${seed}`;
const TEXT = 'Sorry we missed your call';
let owner: pg.Client, cfg: string, seq = 0;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];

const meta = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const accepted = async () => Response.json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.left-a.${seed}.${++seq}` }] });
/** As the worker runs it: inside the job's tenant scope (handlers.ts). */
const run = (accountId: string, callId: string, send?: Parameters<typeof runMissedCallMessage>[2]) =>
  withJobScope({ accountId, role: 'owner' }, () => runMissedCallMessage(accountId, callId, send));
const refused = async (status: number) => Response.json({ error: { message: 'no', code: status === 400 ? 131047 : 2 } }, { status });
const sent = () => meta.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { type: string; to: string; text?: { body: string }; template?: { name: string; components?: unknown } });

interface Setup { lastCustomerHours?: number | null; conversation?: boolean; endedMinutes?: number; status?: string; linked?: boolean }
/** A contact, their chat with a customer message, and a missed call. */
async function missedCall(options: Setup = {}) {
  const n = String(++seq).padStart(3, '0');
  const contact = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, `+9198${n}${seed.slice(-5)}`, 'Caller'])).id as string;
  let conversation: string | null = null;
  if (options.conversation !== false) {
    conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contact, cfg])).id as string;
    const hours = options.lastCustomerHours === undefined ? 1 : options.lastCustomerHours;
    if (hours !== null) {
      await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','Hi',$3,now() - make_interval(mins => $4))",
        [A, conversation, `wamid.in.${seed}.${n}`, Math.round(hours * 60)]);
    }
  }
  const call = (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,ended_at,last_event_at)
    VALUES($1,$2,$3,'inbound',$4,$5,$6,now() - make_interval(mins => $7),now() - make_interval(mins => $7),now()) RETURNING id`,
  [A, cfg, `wacid.m.${seed}.${n}`, options.status ?? 'missed', contact, options.linked === false ? null : conversation, options.endedMinutes ?? 0])).id as string;
  return { call, contact, conversation };
}
const intent = (callId: string) => one('SELECT status, idempotency_key FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [A, `%:missed-call:${callId}`]);
const botMessages = (conversation: string | null) => all("SELECT content_type, content_text, template_name FROM messages WHERE account_id=$1 AND conversation_id=$2 AND sender_type='bot'", [A, conversation]);
const configure = (fields: Record<string, unknown>) => owner.query(
  `UPDATE whatsapp_call_settings SET ${Object.keys(fields).map((key, i) => `${key}=$${i + 2}`).join(',')} WHERE account_id=$1`, [A, ...Object.values(fields)]);
const templateFields = (name: string | null) => ({ missed_call_template_name: name, missed_call_template_language: name && 'en_US' });
const jobCount = async (callId: string) => (await all("SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'callId'=$3", [A, MISSED_CALL_MESSAGE_JOB, callId]));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('missed-call message on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Missed call test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Missed A',$2),($3,'Missed B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    cfg = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
      VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`, [A, ownerA, phoneId, waba, encrypt('test-only-token'), encrypt('test-only-verify')])).id;
    await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [A, cfg]);
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status,waba_id) VALUES
      ($1,$2,'call_back','Utility','en_US','We missed your call.','APPROVED',$3), ($1,$2,'call_paused','Utility','en_US','We missed your call.','PAUSED',$3),
      ($1,$2,'call_offer','Marketing','en_US','We missed your call.','APPROVED',$3), ($1,$2,'call_name','Utility','en_US','Hi {{1}}','APPROVED',$3)`, [A, ownerA, waba]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', 'true');
    meta.mockReset().mockImplementation(accepted);
    vi.stubGlobal('fetch', meta);
    await configure({ calling_enabled: true, missed_call_message_enabled: true, missed_call_message: TEXT, ...templateFields('call_back') });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('(1) window open: one text, stored in the chat; running the job again sends nothing more', async () => {
    const { call, conversation } = await missedCall();
    expect(await run(A, call)).toBe('sent_text');
    await run(A, call);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ type: 'text', text: { body: TEXT } });
    expect(await botMessages(conversation)).toEqual([{ content_type: 'text', content_text: TEXT, template_name: null }]);
    expect(await intent(call)).toEqual({ status: 'accepted', idempotency_key: `${A}:missed-call:${call}` });
  });

  it('(1b) finds the chat of a call that was not linked to one, and sends the template when there is no text', async () => {
    const unlinked = await missedCall({ linked: false });
    expect(await run(A, unlinked.call)).toBe('sent_text');
    expect(await botMessages(unlinked.conversation)).toHaveLength(1);
    await configure({ missed_call_message: null });
    expect(await run(A, (await missedCall()).call)).toBe('sent_template');
  });

  it('(2) window closed: the utility template once; without a template nothing, and no intent', async () => {
    const { call, conversation } = await missedCall({ lastCustomerHours: 25 });
    expect(await run(A, call)).toBe('sent_template');
    await run(A, call);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ type: 'template', template: { name: 'call_back' } });
    expect(await botMessages(conversation)).toMatchObject([{ content_type: 'template', template_name: 'call_back' }]);

    meta.mockClear();
    await configure(templateFields(null));
    for (const lastCustomerHours of [25, null]) {
      const none = await missedCall({ lastCustomerHours });
      expect(await run(A, none.call)).toBe('skipped');
      expect(await intent(none.call)).toBeUndefined();
    }
    expect(meta).not.toHaveBeenCalled();
  });

  it('(3) a template that is no longer approved, not utility, needs a value or is gone is not sent', async () => {
    for (const name of ['call_paused', 'call_offer', 'call_name', 'call_gone']) {
      await configure(templateFields(name));
      const { call } = await missedCall({ lastCustomerHours: 25 });
      expect(await run(A, call)).toBe('skipped');
      expect(await intent(call)).toBeUndefined();
    }
    expect(meta).not.toHaveBeenCalled();
  });

  it('(4) sends nothing, and claims nothing, whenever a rule forbids it', async () => {
    const skipped = async (setup: Setup, before: (x: Awaited<ReturnType<typeof missedCall>>) => Promise<unknown>, after: () => Promise<unknown> = async () => {}) => {
      const x = await missedCall(setup);
      await before(x);
      try {
        expect(await run(A, x.call)).toBe('skipped');
        expect(await intent(x.call)).toBeUndefined();
      } finally { await after(); }
    };
    const nothing = async () => {};
    const number = (set: string) => () => owner.query(`UPDATE whatsapp_config SET ${set} WHERE id=$1`, [cfg]);
    const token = (await one('SELECT access_token FROM whatsapp_config WHERE id=$1', [cfg])).access_token;
    await skipped({}, (x) => owner.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [x.contact]));
    await skipped({}, (x) => owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [x.contact]));
    await skipped({}, (x) => owner.query('UPDATE conversations SET spam_at=now() WHERE id=$1', [x.conversation]));
    await skipped({ conversation: false }, nothing);
    await skipped({ endedMinutes: 31 }, nothing);
    await skipped({ status: 'rejected' }, nothing);
    await skipped({}, number('coexistence_onboarded_at=now()'), number('coexistence_onboarded_at=NULL'));
    await skipped({}, number("status='disconnected', access_token=''"),
      () => owner.query("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [cfg, token]));
    await skipped({}, () => owner.query("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [A]),
      () => owner.query('DELETE FROM account_lifecycle WHERE account_id=$1', [A]));
    await skipped({}, () => configure({ missed_call_message_enabled: false }), () => configure({ missed_call_message_enabled: true }));
    await skipped({}, () => configure({ calling_enabled: false }), () => configure({ calling_enabled: true }));
    await skipped({}, async () => vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', ''), async () => vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', 'true'));
    expect(meta).not.toHaveBeenCalled();
    // The same setup with nothing in the way does send.
    expect(await run(A, (await missedCall()).call)).toBe('sent_text');
  });

  it('(5) an unclear result waits for review and is never sent again', async () => {
    for (const answer of [() => refused(500), async () => { throw new DOMException('timed out', 'TimeoutError'); }]) {
      meta.mockReset().mockImplementation(answer);
      const { call, conversation } = await missedCall();
      expect(await run(A, call)).toBe('uncertain');
      const calls = meta.mock.calls.length;
      meta.mockImplementation(accepted);
      expect(await run(A, call)).toBe('uncertain');
      expect(meta).toHaveBeenCalledTimes(calls);
      expect((await intent(call)).status).toBe('unknown');
      expect(await botMessages(conversation)).toEqual([]);
    }
  });

  it("(6) Meta's refusal, or our own just before sending, is final", async () => {
    meta.mockImplementation(() => refused(400));
    const { call } = await missedCall();
    expect(await run(A, call)).toBe('refused');
    expect(meta).toHaveBeenCalledTimes(1);
    expect((await intent(call)).status).toBe('failed');

    const { TemplateSendRefusedError } = await import('../template-send-params');
    const late = await missedCall({ lastCustomerHours: 25 });
    const refusing = { engineSendText: vi.fn(), engineSendTemplate: vi.fn(async () => { throw new TemplateSendRefusedError('no'); }) };
    expect(await run(A, late.call, refusing)).toBe('refused');
    expect((await intent(late.call)).status).toBe('failed');
  });

  it('(7) every missed path queues one job per call; a declined call queues none', async () => {
    const T = Math.floor(Date.now() / 1000), customer = `9193${seed}`;
    const deliver = (value: Record<string, unknown>) => processWebhook({
      entry: [{ id: 'WABA', changes: [{ field: 'calls', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneId }, ...value } }] }],
    } as unknown as Parameters<typeof processWebhook>[0]);
    const event = (id: string, name: string) => deliver({
      contacts: [{ profile: { name: 'Caller' }, wa_id: customer }],
      calls: [{ id, from: customer, to: '1555', event: name, timestamp: String(T), direction: 'USER_INITIATED', ...(name === 'connect' ? { session: { sdp_type: 'offer', sdp: 'v=0' } } : { status: 'Failed' }) }],
    });
    const idOf = async (metaId: string) => (await one('SELECT id FROM whatsapp_calls WHERE account_id=$1 AND meta_call_id=$2', [A, metaId])).id as string;

    await event('wacid.p1', 'connect');
    for (let i = 0; i < 2; i++) await event('wacid.p1', 'terminate');
    await event('wacid.p2', 'connect');
    await owner.query("UPDATE whatsapp_calls SET started_at=now() - interval '3 minutes' WHERE account_id=$1 AND meta_call_id='wacid.p2'", [A]);
    for (let i = 0; i < 2; i++) await runCallsSweep(A);
    await event('wacid.p4', 'connect');
    for (let i = 0; i < 2; i++) await deliver({ statuses: [{ id: 'wacid.p4', status: 'REJECTED', type: 'call', timestamp: String(T), recipient_id: customer }] });
    const closedDay = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7];
    await configure({ call_hours_mode: 'custom', call_hours: JSON.stringify({ [closedDay]: [{ start: '09:00', end: '18:00' }] }) });
    for (let i = 0; i < 2; i++) await event('wacid.p3', 'connect');
    await configure({ call_hours_mode: 'always', call_hours: null });

    for (const metaId of ['wacid.p1', 'wacid.p2', 'wacid.p3']) {
      const id = await idOf(metaId);
      expect(await jobCount(id)).toEqual([{ payload: { callId: id } }]);
    }
    expect((await one("SELECT status FROM whatsapp_calls WHERE account_id=$1 AND meta_call_id='wacid.p4'", [A])).status).toBe('rejected');
    expect(await jobCount(await idOf('wacid.p4'))).toEqual([]);
  });

  it("(8) another workspace cannot act on the call", async () => {
    const { call } = await missedCall();
    const callAction = vi.fn(async () => {});
    expect(await run(B, call)).toBe('skipped');
    expect(await runHoursReject(B, call, { callAction })).toBe('skipped');
    expect(meta).not.toHaveBeenCalled();
    expect(callAction).not.toHaveBeenCalled();
    expect(await all('SELECT id FROM outbound_intents WHERE account_id=$1', [B])).toEqual([]);
  });
});
