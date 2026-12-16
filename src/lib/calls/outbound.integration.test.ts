// v2.0-c calling the customer on PostgreSQL with a fake Meta client: the row is recorded before Meta is asked, the three
// outcomes, never dialled twice, one live call per member and per contact, every refusal, and who may read the SDP answer.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import type { CallMember } from '@/lib/whatsapp/calling/permissions';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { ORPHAN_CALL_JOB, runOrphanTerminate } from '@/lib/whatsapp/calling/orphan-call';
import { hangupCall, listActiveCalls } from './call-actions';
import { CallError } from './errors';
import { listCalls, missedConversationIds, parseCallFilter } from './call-list';
import { getOutboundSession, placeCall, type OutboundMetaClient } from './outbound';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), maskedA = randomUUID(), scopedA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, maskedA, scopedA, ownerB];
const seed = String(Date.now()).slice(-9);
const cfg = { main: '', other: '', b: '' };
let owner: pg.Client;
let seq = 0;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => (error instanceof CallError ? error.code : (error as Error).name));
const member = (userId: string, role: CallMember['role'] = 'agent', accountId = A): CallMember => ({ accountId, userId, role });
const asOwner = member(ownerA, 'owner'), asAgent = member(agentA), asMasked = member(maskedA), asScoped = member(scopedA), asB = member(ownerB, 'owner', B);
const metaError = (code: number) => new MetaApiError('Meta API error: 400', { httpStatus: 400, code });

interface Chat { contact: string; conversation: string; phone: string; config: string; account: string }
/** A contact with a WhatsApp chat; `lastMessage` is the age in hours of the customer's last message (null: none). */
async function chat(options: { account?: string; config?: string; lastMessage?: number | null } = {}): Promise<Chat> {
  const account = options.account ?? A, user = account === A ? ownerA : ownerB, configId = options.config ?? (account === A ? cfg.main : cfg.b);
  const phone = `91${String(9_000_000_000 + ++seq * 1000 + Number(seed.slice(-3)))}`;
  const contact = (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id", [account, user, `+${phone}`])).id;
  const conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [account, user, contact, configId])).id;
  const age = options.lastMessage === undefined ? 1 : options.lastMessage;
  if (age !== null) await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status,created_at)
    VALUES($1,$2,'customer','text','hi',$3,'read',now() - make_interval(hours => $4))`, [account, conversation, `wamid.${seed}.${seq}`, age]);
  return { contact, conversation, phone, config: configId, account };
}
const grant = (c: Chat, expires: string | null = "now() + interval '1 day'") => owner.query(
  `INSERT INTO whatsapp_call_permissions(account_id,whatsapp_config_id,contact_id,status,is_permanent,expires_at)
   VALUES($1,$2,$3,'granted',$4,${expires ?? 'NULL'}) ON CONFLICT (account_id,whatsapp_config_id,contact_id)
   DO UPDATE SET status='granted', is_permanent=EXCLUDED.is_permanent, expires_at=EXCLUDED.expires_at`, [c.account, c.config, c.contact, expires === null]);
const permission = (c: Chat) => one('SELECT * FROM whatsapp_call_permissions WHERE account_id=$1 AND contact_id=$2 AND whatsapp_config_id=$3', [c.account, c.contact, c.config]);

async function setUp() {
  owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
  await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Outbound test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
  await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Outbound A',$2),($3,'Outbound B',$4)", [A, ownerA, B, ownerB]);
  await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
    ($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'agent'),($6,$7,'owner')`, [A, ownerA, agentA, maskedA, scopedA, B, ownerB]);
  await owner.query('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, maskedA]);
  const number = async (account: string, user: string, phoneNumberId: string) => {
    const id = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
      VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`,
    [account, user, phoneNumberId, `9${phoneNumberId}`, encrypt('test-only-token'), encrypt('test-only-verify')])).id as string;
    await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [account, id]);
    return id;
  };
  cfg.main = await number(A, ownerA, `51${seed}`);
  cfg.other = await number(A, ownerA, `52${seed}`);
  cfg.b = await number(B, ownerB, `53${seed}`);
  // The scoped agent may use only the "other" number.
  await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
  await owner.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedA, cfg.other]);
}
async function tearDown() {
  if (owner) {
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
    await owner.end();
  }
  await disconnectDatabases();
}
function switchOn() {
  process.env.WHATSAPP_CALLING_ENABLED = 'true';
  process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED = 'true';
}
function switchOff() {
  delete process.env.WHATSAPP_CALLING_ENABLED;
  delete process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED;
  vi.restoreAllMocks();
}

const OFFER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';
const row = (id: string) => one('SELECT * FROM whatsapp_calls WHERE id=$1', [id]);
function meta(impl?: OutboundMetaClient['initiateCall']) {
  const fn = vi.fn<OutboundMetaClient['initiateCall']>(impl ?? (async (args) => ({ callId: `wacid.${args.opaque}` })));
  return { fn, client: { initiateCall: fn } };
}
const input = (c: Chat, callId: string = randomUUID()) => ({ callId, conversationId: c.conversation, sdpOffer: OFFER });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Calling the customer on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(setUp);
  afterAll(tearDown);
  beforeEach(async () => {
    switchOn();
    await owner.query("UPDATE whatsapp_calls SET status='failed', sdp_answer=NULL, ended_at=now() WHERE account_id=ANY($1::uuid[]) AND status IN ('dialing','accepted')", [[A, B]]);
  });
  afterEach(switchOff);

  it('records the dialing row before Meta is asked, then stores the call id', async () => {
    const c = await chat();
    await grant(c);
    const request = input(c);
    let during: Record<string, unknown> | undefined;
    const { fn, client } = meta(async (args) => { during = await row(args.opaque); return { callId: `wacid.ok.${seed}` }; });
    expect(await placeCall(asAgent, request, client)).toEqual({ id: request.callId, status: 'dialing' });
    expect(during).toMatchObject({
      status: 'dialing', direction: 'outbound', meta_call_id: `pending/${request.callId}`, answered_by: agentA, contact_id: c.contact,
      conversation_id: c.conversation, whatsapp_config_id: cfg.main, sdp_offer: null,
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0]).toMatchObject({ to: { isPhone: true }, sdpOffer: OFFER, opaque: request.callId, accessToken: 'test-only-token' });
    expect(fn.mock.calls[0][0].to.target.replace(/\D/g, '')).toBe(c.phone);
    expect((await row(request.callId)).meta_call_id).toBe(`wacid.ok.${seed}`);
  });

  it('a refusal marks it failed with the code; 138006 also withdraws our stored permission', async () => {
    const c = await chat();
    await grant(c);
    const first = input(c);
    const error = await placeCall(asAgent, first, meta(async () => { throw metaError(138001); }).client).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'refused', status: 422, metaErrorCode: 138001 });
    expect(await row(first.callId)).toMatchObject({ status: 'failed', error_code: 138001, answered_by: agentA });
    expect((await permission(c)).status).toBe('granted');
    const second = input(c);
    expect(await codeOf(placeCall(asAgent, second, meta(async () => { throw metaError(138006); }).client))).toBe('no_permission');
    expect((await row(second.callId)).status).toBe('failed');
    expect(await permission(c)).toMatchObject({ status: 'none', expires_at: null });
  });

  it('calling back clears the missed call\'s "Not returned" mark; a refused or unclear dial does not', async () => {
    const c = await chat();
    await grant(c, null);
    const missed = (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,last_event_at,ended_at)
      VALUES($1,$2,$3,'inbound','missed',$4,$5,now() - interval '1 hour',now(),now()) RETURNING id`, [A, c.config, `wacid.back.${seed}`, c.contact, c.conversation])).id;
    const mark = async () => ({
      list: (await listCalls(asAgent, parseCallFilter(new URLSearchParams(`contact_id=${c.contact}`)))).calls.find((call) => call.id === missed)?.returned,
      chat: (await missedConversationIds(asAgent)).includes(c.conversation),
    });
    expect(await mark()).toEqual({ list: false, chat: true });
    await codeOf(placeCall(asAgent, input(c), meta(async () => { throw metaError(138001); }).client));
    await placeCall(asAgent, input(c), meta(async () => { throw new Error('socket hang up'); }).client);
    expect(await mark()).toEqual({ list: false, chat: true });
    await placeCall(asAgent, input(c), meta().client);
    expect(await mark()).toEqual({ list: true, chat: false });
  });

  it('an unclear dial is unknown, is never dialled again, and may still be settled by a terminate webhook', async () => {
    const c = await chat();
    await grant(c);
    const request = input(c);
    const { fn, client } = meta(async () => { throw new Error('socket hang up'); });
    expect(await placeCall(asAgent, request, client)).toEqual({ id: request.callId, status: 'uncertain' });
    expect(await row(request.callId)).toMatchObject({ status: 'unknown', ended_by: null, meta_call_id: `pending/${request.callId}` });
    expect(await codeOf(placeCall(asAgent, request, client))).toBe('busy');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  const webhook = (value: Record<string, unknown>) => processWebhook({ entry: [{ id: 'WABA', changes: [{ field: 'calls', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: `51${seed}` }, ...value } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
  const now = () => String(Math.floor(Date.now() / 1000));
  const connected = (id: string, metaId: string) => webhook({ calls: [{ id: metaId, from: '1555', to: '1556', event: 'connect', timestamp: now(),
    direction: 'BUSINESS_INITIATED', session: { sdp_type: 'answer', sdp: OFFER }, biz_opaque_callback_data: id }] });
  const orphanJobs = (id: string) => all('SELECT type, payload FROM jobs WHERE tenant_id=$1 AND dedupe_key=$2', [A, `call-orphan-terminate:${id}`]);

  it('a call that turns out to be placed after an unclear dial is ended once, whatever is replayed', async () => {
    const c = await chat();
    await grant(c);
    const request = input(c), metaId = `wacid.ghost.${seed}`;
    await placeCall(asAgent, request, meta(async () => { throw new Error('socket hang up'); }).client);
    const callAction = vi.fn(async () => {});
    // Nothing to name yet.
    expect(await runOrphanTerminate(A, request.callId, { callAction })).toBe('skipped');
    expect(await orphanJobs(request.callId)).toEqual([]);

    await connected(request.callId, metaId);
    await connected(request.callId, metaId);
    await webhook({ statuses: [{ id: metaId, status: 'ACCEPTED', timestamp: now() }] });
    expect(await row(request.callId)).toMatchObject({ status: 'unknown', meta_call_id: metaId, sdp_answer: null });
    expect(await orphanJobs(request.callId)).toEqual([{ type: ORPHAN_CALL_JOB, payload: { callId: request.callId } }]);
    expect(await runOrphanTerminate(B, request.callId, { callAction })).toBe('skipped');
    expect(await runOrphanTerminate(A, request.callId, { callAction })).toBe('ended');
    expect(await runOrphanTerminate(A, request.callId, { callAction })).toBe('ended');
    expect(callAction).toHaveBeenCalledTimes(1);
    expect(callAction.mock.calls[0]).toMatchObject([{ action: 'terminate', callId: metaId, phoneNumberId: `51${seed}`, accessToken: 'test-only-token' }]);

    await webhook({ calls: [{ id: metaId, from: '1555', to: '1556', event: 'terminate', timestamp: now(), direction: 'BUSINESS_INITIATED', status: 'Completed' }] });
    expect(await row(request.callId)).toMatchObject({ status: 'failed', ended_by: 'webhook' });
    expect(await runOrphanTerminate(A, request.callId, { callAction })).toBe('skipped');
  });

  it('an unclear or refused end of such a call is never sent again', async () => {
    for (const [error, outcome, again] of [[new Error('timeout'), 'uncertain', 'uncertain'], [metaError(138000), 'refused', 'uncertain']] as const) {
      const c = await chat();
      await grant(c);
      const request = input(c);
      await placeCall(asAgent, request, meta(async () => { throw new Error('socket hang up'); }).client);
      await connected(request.callId, `wacid.ghost2.${request.callId}`);
      const callAction = vi.fn(async () => { throw error; });
      expect(await runOrphanTerminate(A, request.callId, { callAction })).toBe(outcome);
      expect(await runOrphanTerminate(A, request.callId, { callAction })).toBe(again);
      expect(callAction).toHaveBeenCalledTimes(1);
    }
  });

  it('when the webhook proves the call was placed before our unclear result, the call goes on', async () => {
    const c = await chat();
    await grant(c);
    const request = input(c), metaId = `wacid.early.${seed}`;
    const { client } = meta(async () => { await connected(request.callId, metaId); throw new Error('socket hang up'); });
    expect(await placeCall(asAgent, request, client)).toEqual({ id: request.callId, status: 'dialing' });
    expect(await getOutboundSession(asAgent, request.callId)).toEqual({ status: 'dialing', sdp_answer: OFFER });
    expect(await orphanJobs(request.callId)).toEqual([]);
  });

  it('the same id, a second call of the same member, and a second caller of the same contact are refused', async () => {
    const c = await chat(), d = await chat();
    await grant(c);
    await grant(d);
    const { fn, client } = meta();
    const request = input(c);
    await placeCall(asAgent, request, client);
    expect(await codeOf(placeCall(asAgent, request, client))).toBe('busy');
    expect(await codeOf(placeCall(asAgent, input(d), client))).toBe('busy');
    expect(await codeOf(placeCall(asOwner, input(c), client))).toBe('busy');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('two members calling one contact at once, or one member in two tabs: exactly one call', async () => {
    const c = await chat(), d = await chat(), e = await chat();
    for (const each of [c, d, e]) await grant(each);
    const { fn, client } = meta();
    const codes = await Promise.all([placeCall(asAgent, input(c), client), placeCall(asOwner, input(c), client)].map(codeOf));
    expect(codes.sort()).toEqual(['busy', 'ok']);
    expect((await Promise.all([placeCall(asMasked, input(d), client), placeCall(asMasked, input(e), client)].map(codeOf))).sort()).toEqual(['busy', 'ok']);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('refuses without a valid grant, for blocked or opted-out contacts, with calling off, and for a chat the member cannot see', async () => {
    const { fn, client } = meta();
    const refusal = (who: CallMember, c: Chat) => codeOf(placeCall(who, input(c), client));
    const none = await chat();
    expect(await refusal(asAgent, none)).toBe('no_permission');
    const expired = await chat();
    await grant(expired, "now() - interval '1 minute'");
    expect(await refusal(asAgent, expired)).toBe('no_permission');
    const ok = await chat();
    await grant(ok, null);
    expect(await refusal(asScoped, ok)).toBe('conversation_not_found');
    expect(await refusal(asB, ok)).toBe('conversation_not_found');
    expect(await codeOf(placeCall(member(agentA, 'viewer'), input(ok), client))).toBe('not_found');
    await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [ok.contact]);
    expect(await refusal(asAgent, ok)).toBe('contact_blocked');
    await owner.query('UPDATE contacts SET blocked_at=NULL, opted_out_at=now() WHERE id=$1', [ok.contact]);
    expect(await refusal(asAgent, ok)).toBe('contact_opted_out');
    await owner.query('UPDATE contacts SET opted_out_at=NULL WHERE id=$1', [ok.contact]);
    await owner.query('UPDATE whatsapp_call_settings SET calling_enabled=false WHERE whatsapp_config_id=$1', [cfg.main]);
    expect(await refusal(asAgent, ok)).toBe('calling_off');
    await owner.query('UPDATE whatsapp_call_settings SET calling_enabled=true WHERE whatsapp_config_id=$1', [cfg.main]);
    expect(await codeOf(placeCall(asAgent, { ...input(ok), sdpOffer: 'v=0' }, client))).toBe('invalid');
    expect(fn).not.toHaveBeenCalled();
    expect(await all("SELECT id FROM whatsapp_calls WHERE contact_id=$1", [ok.contact])).toEqual([]);
  });

  it('only the caller reads the SDP answer, only while the call is open, and only the caller hangs up', async () => {
    const c = await chat();
    await grant(c);
    const request = input(c);
    await placeCall(asAgent, request, meta().client);
    expect(await getOutboundSession(asAgent, request.callId)).toEqual({ status: 'dialing', sdp_answer: null });
    await owner.query("UPDATE whatsapp_calls SET sdp_answer='v=0 answer' WHERE id=$1", [request.callId]);
    expect(await getOutboundSession(asAgent, request.callId)).toEqual({ status: 'dialing', sdp_answer: 'v=0 answer' });
    for (const other of [asOwner, asB]) expect(await codeOf(getOutboundSession(other, request.callId))).toBe('not_found');

    const active = await listActiveCalls(asAgent);
    expect(active).toMatchObject({ enabled: true, ringing: [], mine: [{ id: request.callId, status: 'connecting', direction: 'outbound' }] });
    expect(JSON.stringify(active)).not.toContain('v=0');
    expect(await listActiveCalls(asOwner)).toMatchObject({ ringing: [], mine: [] });

    const callAction = vi.fn(async () => {});
    expect(await codeOf(hangupCall(asOwner, request.callId, { callAction }))).toBe('not_found');
    expect(await hangupCall(asAgent, request.callId, { callAction })).toEqual({ status: 'ending' });
    expect(callAction).toHaveBeenCalledTimes(1);
    expect(callAction.mock.calls[0]).toMatchObject([{ action: 'terminate', callId: `wacid.${request.callId}` }]);
  });

  it('hanging up before Meta gave the call an id asks Meta nothing', async () => {
    const c = await chat();
    const id = randomUUID();
    await owner.query(`INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,answered_by,started_at,last_event_at)
      VALUES($1::uuid,$2,$3,'pending/' || $1::uuid::text,'outbound','dialing',$4,$5,now(),now())`, [id, A, cfg.main, c.contact, agentA]);
    const callAction = vi.fn(async () => {});
    expect(await hangupCall(asAgent, id, { callAction })).toEqual({ status: 'uncertain' });
    expect(callAction).not.toHaveBeenCalled();
  });
});
