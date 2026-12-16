// v2.0-c call permissions on PostgreSQL with a fake Meta client: the request intent and its limits, replies through
// processWebhook (no message, no unread, replays and late replies), Check with WhatsApp, the automatic request, the list,
// number settings, tenancy, number access, masking and RLS.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallError } from '@/lib/calls/errors';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { processWebhook } from '../process-webhook';
import { notifyCall } from './notify-call';
import { runAutoPermissionRequest } from './permission-job';
import {
  getConversationCallState, listCallPermissions, parsePermissionFilter, requestCallPermission, setPermissionSettings, syncCallPermission,
  type CallMember, type PermissionMetaClient,
} from './permissions';
import { runCallsSweep } from './sweep';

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
  cfg.main = await number(A, ownerA, `41${seed}`);
  cfg.other = await number(A, ownerA, `42${seed}`);
  cfg.b = await number(B, ownerB, `43${seed}`);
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

const events = (c: Chat) => all('SELECT * FROM whatsapp_call_permission_events WHERE contact_id=$1 ORDER BY created_at', [c.contact]);
const messagesOf = (c: Chat) => all("SELECT * FROM messages WHERE conversation_id=$1 AND (sender_type <> 'customer' OR content_text <> 'hi')", [c.conversation]);
const age = (c: Chat, hours: number) => owner.query('UPDATE whatsapp_call_permission_events SET occurred_at = occurred_at - make_interval(hours => $2) WHERE contact_id=$1', [c.contact, hours]);
let sent = 0;
function meta(over: Partial<PermissionMetaClient> = {}) {
  const client = {
    sendCallPermissionRequest: vi.fn<PermissionMetaClient['sendCallPermissionRequest']>(over.sendCallPermissionRequest ?? (async () => ({ messageId: `wamid.ask.${seed}.${++sent}` }))),
    sendCallPermissionTemplate: vi.fn<PermissionMetaClient['sendCallPermissionTemplate']>(over.sendCallPermissionTemplate ?? (async () => ({ messageId: `wamid.ask.${seed}.${++sent}` }))),
    getCallPermission: vi.fn<PermissionMetaClient['getCallPermission']>(over.getCallPermission ?? (async () => ({ status: 'no_permission', expiration: null }))),
  };
  return client;
}
const ask = (c: Chat, client: PermissionMetaClient = meta(), who = asAgent, body?: string) =>
  requestCallPermission({ ...who, conversationId: c.conversation, body, source: 'agent' }, client);

const T = Math.floor(Date.now() / 1000);
type Body = Parameters<typeof processWebhook>[0];
const reply = (c: Chat, id: string, fields: Record<string, unknown>, ts = T) => processWebhook({
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: `41${seed}` }, contacts: [{ profile: { name: 'Asha' }, wa_id: c.phone }],
    messages: [{ id, from: c.phone, timestamp: String(ts), type: 'interactive', interactive: { type: 'call_permission_reply', call_permission_reply: fields } }],
  } }] }],
} as unknown as Body);
const accept = { response: 'accept', is_permanent: false, expiration_timestamp: T + 86_400, response_source: 'user_action' };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Call permissions on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(setUp);
  afterAll(tearDown);
  beforeEach(switchOn);
  afterEach(switchOff);

  it('records the request before it is sent and the message after it', async () => {
    const c = await chat();
    let during: unknown[] = [];
    const client = meta({ sendCallPermissionRequest: async () => { during = [(await events(c)).map((e) => [e.kind, e.outcome]), (await messagesOf(c)).length]; return { messageId: `wamid.first.${seed}` }; } });
    const out = await ask(c, client, asAgent, 'May we call?');
    expect(during).toEqual([[['requested', null]], 0]);
    expect(out).toMatchObject({ via: 'freeform' });
    expect(client.sendCallPermissionRequest.mock.calls[0][0]).toMatchObject({ bodyText: 'May we call?', accessToken: 'test-only-token', to: { isPhone: true } });
    expect(await events(c)).toMatchObject([{ kind: 'requested', source: 'agent', via: 'freeform', outcome: 'sent', wamid: `wamid.first.${seed}`, actor_user_id: agentA }]);
    expect(await messagesOf(c)).toMatchObject([{
      id: out!.messageId, sender_type: 'agent', sender_id: agentA, content_type: 'interactive', content_text: 'May we call?', message_id: `wamid.first.${seed}`,
      interactive_payload: { kind: 'call_permission_request', via: 'freeform' }, status: 'sent',
    }]);
    expect(await permission(c)).toMatchObject({ status: 'pending', last_request_by: agentA });
    expect((await one('SELECT last_message_text FROM conversations WHERE id=$1', [c.conversation])).last_message_text).toBe('May we call?');
  });

  it('limits: one in 24 hours and two in 7 days; an unclear one counts, a refused one does not', async () => {
    const c = await chat();
    await expect(ask(c, meta({ sendCallPermissionRequest: async () => { throw metaError(138009); } }))).rejects.toMatchObject({ code: 'refused', status: 422, metaErrorCode: 138009 });
    expect(await events(c)).toMatchObject([{ outcome: 'refused', meta_error_code: 138009, wamid: null }]);
    expect((await permission(c)).status).toBe('none');

    const unclear = meta({ sendCallPermissionRequest: async () => { throw new Error('socket hang up'); } });
    expect(await codeOf(ask(c, unclear))).toBe('UncertainDispatchError');
    expect(unclear.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
    expect((await events(c)).map((e) => e.outcome)).toEqual(['refused', 'uncertain']);
    expect(await messagesOf(c)).toEqual([]);
    const client = meta();
    expect(await codeOf(ask(c, client))).toBe('limit_24h');
    await age(c, 25);
    expect(await codeOf(ask(c, client))).toBe('ok');
    await age(c, 25);
    expect(await codeOf(ask(c, client))).toBe('limit_7d');
    await age(c, 24 * 6);
    expect(await codeOf(ask(c, client))).toBe('ok');
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(2);
  });

  it('two requests at once send one', async () => {
    const c = await chat();
    const client = meta();
    expect((await Promise.all([ask(c, client), ask(c, client, asOwner), ask(c, client, asMasked)].map(codeOf))).sort()).toEqual(['limit_24h', 'limit_24h', 'ok']);
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
  });

  it('with the window closed it uses the number\'s template, or refuses when there is none', async () => {
    const c = await chat({ lastMessage: 30 });
    const client = meta();
    expect(await codeOf(ask(c, client))).toBe('window_closed');
    await setPermissionSettings(asOwner, cfg.main, { autoRequest: false, templateName: 'call_me', templateLanguage: 'en_US' });
    expect(await ask(c, client)).toMatchObject({ via: 'template' });
    expect(client.sendCallPermissionTemplate.mock.calls[0][0]).toMatchObject({ name: 'call_me', language: 'en_US' });
    expect(client.sendCallPermissionRequest).not.toHaveBeenCalled();
    await setPermissionSettings(asOwner, cfg.main, { autoRequest: false, templateName: null, templateLanguage: null });
  });

  it('never asks a blocked or opted-out contact, or one who already allows calls', async () => {
    const client = meta();
    for (const [column, code] of [['blocked_at', 'contact_blocked'], ['opted_out_at', 'contact_opted_out']]) {
      const c = await chat();
      await owner.query(`UPDATE contacts SET ${column}=now() WHERE id=$1`, [c.contact]);
      expect(await codeOf(ask(c, client))).toBe(code);
    }
    const c = await chat();
    await grant(c);
    expect(await codeOf(ask(c, client))).toBe('already_granted');
    expect(client.sendCallPermissionRequest).not.toHaveBeenCalled();
  });

  it('a reply changes the permission once and is not a message: no text, no unread, nothing for AI, flows or rules', async () => {
    const c = await chat();
    const before = await one('SELECT unread_count, last_message_at, last_message_text FROM conversations WHERE id=$1', [c.conversation]);
    // Apart from the event feed's own job, which only sends a webhook for a call event (v2.0-g).
    const jobs = async () => (await one("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type <> 'events.dispatch'", [A])).n;
    const outbox = async () => (await one("SELECT count(*)::int AS n FROM outbox_events WHERE account_id=$1 AND payload::text LIKE '%' || $2 || '%'", [A, c.conversation])).n;
    const [jobsBefore, outboxBefore] = [await jobs(), await outbox()];
    for (let i = 0; i < 3; i++) await reply(c, `wamid.r1.${seed}`, accept);
    expect(await permission(c)).toMatchObject({ status: 'granted', is_permanent: false, response_source: 'user_action' });
    expect((await permission(c)).expires_at.getTime()).toBe((T + 86_400) * 1000);
    expect(await events(c)).toMatchObject([{ kind: 'granted', source: 'user_action', conversation_id: c.conversation }]);
    expect(await messagesOf(c)).toEqual([]);
    expect(await one('SELECT unread_count, last_message_at, last_message_text FROM conversations WHERE id=$1', [c.conversation])).toEqual(before);
    expect(await jobs()).toBe(jobsBefore);
    expect(await all('SELECT type FROM domain_events WHERE account_id=$1 AND contact_id=$2', [A, c.contact])).toEqual([{ type: 'call.permission_updated' }]);
    expect(await outbox()).toBe(outboxBefore);
  });

  it('an older reply that arrives late is logged but does not undo a newer one; a malformed one is dropped', async () => {
    const c = await chat();
    await reply(c, `wamid.r2.${seed}`, { response: 'reject', response_source: 'automatic' }, T);
    await reply(c, `wamid.r3.${seed}`, { ...accept, is_permanent: true }, T - 60);
    expect((await permission(c)).status).toBe('declined');
    expect((await events(c)).map((e) => e.kind).sort()).toEqual(['declined', 'granted']);
    await reply(c, `wamid.r4.${seed}`, { response: 'perhaps' }, T + 5);
    expect(await events(c)).toHaveLength(2);
    expect(await messagesOf(c)).toEqual([]);
    const state = await getConversationCallState(asAgent, c.conversation);
    expect(state.events.map((e) => [e.kind, e.source])).toEqual([['declined', 'automatic'], ['granted', 'user_action']]);
  });

  it('an automatic reply for someone with no chat records the permission and starts no conversation', async () => {
    const phone = `91${String(8_000_000_000 + Number(seed.slice(-6)))}`;
    const started = async () => (await one("SELECT count(*)::int AS n FROM webhook_deliveries WHERE account_id=$1", [A])).n;
    await owner.query(`INSERT INTO webhook_endpoints(account_id,url,secret,events,is_active)
      VALUES($1,'https://example.invalid/hook',$2,ARRAY['conversation.created'],true)`, [A, encrypt('test-only-secret')]);
    const before = await started();
    await reply({ phone } as Chat, `wamid.stranger.${seed}`, { ...accept, response_source: 'automatic' });
    const contact = (await one('SELECT id FROM contacts WHERE account_id=$1 AND phone LIKE $2', [A, `%${phone}`])).id;
    expect(await one('SELECT status, response_source FROM whatsapp_call_permissions WHERE contact_id=$1', [contact])).toEqual({ status: 'granted', response_source: 'automatic' });
    expect(await all('SELECT conversation_id FROM whatsapp_call_permission_events WHERE contact_id=$1', [contact])).toEqual([{ conversation_id: null }]);
    expect(await all('SELECT id FROM conversations WHERE contact_id=$1', [contact])).toEqual([]);
    expect(await started()).toBe(before);
  });

  it('a request Meta later reports as failed is given back; any other failed message changes nothing', async () => {
    const c = await chat();
    const failed = (id: string) => processWebhook({ entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: `41${seed}` },
      statuses: [{ id, status: 'failed', timestamp: String(T + 5), recipient_id: c.phone, errors: [{ code: 131047, title: 'Re-engagement message' }] }],
    } }] }] } as unknown as Body);
    await ask(c, meta({ sendCallPermissionRequest: async () => ({ messageId: `wamid.async.${seed}` }) }));
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status)
      VALUES($1,$2,'agent','text','hi',$3,'sent')`, [A, c.conversation, `wamid.plain.${seed}`]);
    await failed(`wamid.plain.${seed}`);
    expect((await permission(c)).status).toBe('pending');
    for (let i = 0; i < 2; i++) await failed(`wamid.async.${seed}`);
    expect((await permission(c)).status).toBe('none');
    expect(await events(c)).toMatchObject([{ kind: 'requested', outcome: 'refused', meta_error_code: 131047 }]);
    expect(await codeOf(ask(c))).toBe('ok');
  });

  it('with the outbound switch off a reply takes the old path', async () => {
    delete process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED;
    const c = await chat();
    await reply(c, `wamid.off.${seed}`, accept);
    expect(await events(c)).toEqual([]);
    expect(await all("SELECT id FROM messages WHERE conversation_id=$1 AND message_id=$2", [c.conversation, `wamid.off.${seed}`])).toHaveLength(1);
  });

  it('Check with WhatsApp records temporary, permanent and no permission, and keeps a pending request', async () => {
    const c = await chat();
    const check = (status: 'no_permission' | 'temporary' | 'permanent', expiration: Date | null = null) =>
      syncCallPermission(asAgent, c.conversation, meta({ getCallPermission: async () => ({ status, expiration }) }));
    await ask(c);
    expect((await check('no_permission')).status).toBe('pending');
    const until = new Date((T + 3_600) * 1000);
    expect(await check('temporary', until)).toMatchObject({ status: 'granted', is_permanent: false, expires_at: until.toISOString(), can_call: true });
    expect(await check('permanent')).toMatchObject({ status: 'granted', is_permanent: true, expires_at: null });
    expect(await check('no_permission')).toMatchObject({ status: 'none', can_call: false, call_block: 'no_permission' });
    expect((await permission(c)).response_source).toBe('sync');
    expect(await codeOf(syncCallPermission(asAgent, c.conversation, meta({ getCallPermission: async () => { throw new Error('down'); } })))).toBe('check_failed');
    expect(await codeOf(syncCallPermission(asAgent, c.conversation, meta({ getCallPermission: async () => { throw metaError(100); } })))).toBe('refused');
  });

  it('keeps permissions inside the workspace, the member\'s numbers and the app role\'s read access', async () => {
    const c = await chat(), other = await chat({ config: cfg.other });
    await grant(c);
    await grant(other);
    const client = meta();
    for (const who of [asB, asScoped]) {
      expect(await codeOf(getConversationCallState(who, c.conversation))).toBe('conversation_not_found');
      expect(await codeOf(ask(c, client, who))).toBe('conversation_not_found');
      expect(await codeOf(syncCallPermission(who, c.conversation, client))).toBe('conversation_not_found');
    }
    expect(client.getCallPermission).not.toHaveBeenCalled();
    const contacts = async (who: CallMember) => (await listCallPermissions(who, parsePermissionFilter(new URLSearchParams('limit=100')))).permissions.map((p) => p.contact.id);
    expect(await contacts(asB)).toEqual([]);
    expect(await contacts(asScoped)).toEqual([other.contact]);
    expect(await contacts(asAgent)).toEqual(expect.arrayContaining([c.contact, other.contact]));
    await expect(setPermissionSettings(asB, cfg.main, { autoRequest: true, templateName: null, templateLanguage: null })).rejects.toThrow();

    for (const sql of [
      `UPDATE whatsapp_call_permissions SET status='none', expires_at=NULL WHERE account_id='${A}'`,
      `INSERT INTO whatsapp_call_permissions(account_id,whatsapp_config_id,contact_id) VALUES('${A}','${cfg.other}','${c.contact}')`,
      `INSERT INTO whatsapp_call_permission_events(account_id,whatsapp_config_id,contact_id,kind,source,occurred_at) VALUES('${A}','${cfg.main}','${c.contact}','granted','user_action',now())`,
      `DELETE FROM whatsapp_call_permission_events WHERE account_id='${A}'`,
    ]) await expect(withTenant(asOwner, (tx) => tx.$executeRawUnsafe(sql)), sql).rejects.toThrow(/permission denied/);
    const foreign = await withTenant(asB, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM whatsapp_call_permissions WHERE account_id = ${A}::uuid`);
    expect(foreign).toEqual([]);
  });

  it('the list masks phones, filters by status and pages without repeats', async () => {
    const chats = [await chat({ config: cfg.other }), await chat({ config: cfg.other }), await chat({ config: cfg.other })];
    for (const each of chats) await grant(each, "now() - interval '1 hour'");
    const list = (who: CallMember, query: string) => listCallPermissions(who, parsePermissionFilter(new URLSearchParams(query)));
    const expired = await list(asAgent, `status=expired&number_id=${cfg.other}`);
    expect(expired.permissions.map((p) => p.contact.id).sort()).toEqual(chats.map((each) => each.contact).sort());
    expect(expired.permissions.every((p) => p.status === 'expired' && p.conversation_id !== null)).toBe(true);
    expect((await list(asAgent, `status=granted&number_id=${cfg.other}`)).permissions.map((p) => p.contact.id)).not.toContain(chats[0].contact);
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: Awaited<ReturnType<typeof list>> = await list(asAgent, `status=expired&number_id=${cfg.other}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.permissions.map((p) => p.contact.id));
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(expired.permissions.map((p) => p.contact.id));
    expect(JSON.stringify(expired)).toContain(chats[0].phone);
    const masked = JSON.stringify(await list(asMasked, `number_id=${cfg.other}`));
    for (const each of chats) expect(masked).not.toContain(each.phone);
  });

  it('erasing a contact removes its permission and events', async () => {
    const c = await chat();
    await ask(c);
    await owner.query('DELETE FROM contacts WHERE id=$1', [c.contact]);
    expect(await permission(c)).toBeUndefined();
    expect(await events(c)).toEqual([]);
  });

  it('number settings are validated, saved and audited without other values', async () => {
    for (const bad of [['Call me', 'en'], ['call_me', null], [null, 'en'], ['call_me', 'english']] as const) {
      expect(await codeOf(setPermissionSettings(asOwner, cfg.other, { autoRequest: true, templateName: bad[0], templateLanguage: bad[1] }))).toBe('invalid_template');
    }
    const state = await setPermissionSettings(asOwner, cfg.other, { autoRequest: true, templateName: ' call_me ', templateLanguage: 'pt_BR' });
    expect(state).toMatchObject({ enabled: true, auto_permission_request: true, permission_template_name: 'call_me', permission_template_language: 'pt_BR' });
    const audit = await one("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='calls.permission_settings' AND resource_id=$2", [A, cfg.other]);
    expect(audit.metadata).toEqual({ auto_request: true, template: 'call_me' });
    await setPermissionSettings(asOwner, cfg.other, { autoRequest: false, templateName: null, templateLanguage: null });
  });

  describe('automatic request after a missed call', () => {
    const missed = async (c: Chat, status = 'missed', minutes = 1) => (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,
        conversation_id,started_at,last_event_at,ended_at)
      VALUES($1,$2,$3,'inbound',$4,$5,$6,now() - make_interval(mins => $7),now(),CASE WHEN $4='missed' THEN now() - make_interval(mins => $7) END) RETURNING id`,
    [A, c.config, `wacid.auto.${seed}.${randomUUID()}`, status, c.contact, c.conversation, minutes])).id as string;
    const queued = (id: string) => all('SELECT type, payload, run_at > now() AS later FROM jobs WHERE tenant_id=$1 AND dedupe_key=$2', [A, `call-permission-auto:${id}`]);
    const auto = (on: boolean) => owner.query('UPDATE whatsapp_call_settings SET auto_permission_request=$2 WHERE whatsapp_config_id=$1', [cfg.main, on]);
    beforeEach(() => auto(true));
    afterEach(() => auto(false));

    it('is queued once with the missed call, and not at all with the switch off', async () => {
      const c = await chat();
      const id = await missed(c, 'ringing', 5);
      expect(await runCallsSweep(A)).toBe(1);
      expect(await queued(id)).toEqual([{ type: 'whatsapp.call_permission_request', payload: { callId: id }, later: true }]);
      const call = { id, accountId: A, whatsappConfigId: c.config, contactId: c.contact, conversationId: c.conversation };
      const notify = (callId: string, kind: 'missed' | 'incoming') =>
        withTenant({ accountId: A, role: 'owner' }, (tx) => notifyCall(tx, { kind, call: { ...call, id: callId } }), getWorkerPrisma());
      await notify(id, 'missed');
      expect(await queued(id)).toHaveLength(1);
      const second = await missed(c);
      await notify(second, 'incoming');
      delete process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED;
      await notify(second, 'missed');
      expect(await queued(second)).toEqual([]);
      expect(await runAutoPermissionRequest(A, second, meta())).toBe('skipped');
    });

    it('asks once per call, as the bot; a second run sends nothing', async () => {
      const c = await chat();
      const id = await missed(c);
      const client = meta();
      expect(await runAutoPermissionRequest(A, id, client)).toBe('sent');
      expect(await events(c)).toMatchObject([{ source: 'auto_missed', call_id: id, actor_user_id: null, outcome: 'sent' }]);
      expect(await messagesOf(c)).toMatchObject([{ sender_type: 'bot', sender_id: null }]);
      expect(await runAutoPermissionRequest(A, id, client)).toBe('refused');
      await age(c, 25);
      expect(await runAutoPermissionRequest(A, id, client)).toBe('skipped');
      expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
    });

    it('sends nothing while the workspace is suspended or closing, as every automatic send', async () => {
      const c = await chat();
      const id = await missed(c);
      const client = meta();
      for (const status of ['admin_suspended', 'closing']) {
        await owner.query(`INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,deletion_requested_at,purge_after)
          VALUES($1,$2,now(),'Test',now(),now() + interval '30 days')
          ON CONFLICT (account_id) DO UPDATE SET status=EXCLUDED.status`, [A, status]);
        expect(await runAutoPermissionRequest(A, id, client), status).toBe('refused');
      }
      await owner.query('DELETE FROM account_lifecycle WHERE account_id=$1', [A]);
      const plan = (await one('SELECT id FROM plans LIMIT 1')).id;
      await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'suspended')
        ON CONFLICT (account_id) DO UPDATE SET status='suspended'`, [A, plan]);
      expect(await runAutoPermissionRequest(A, id, client), 'billing').toBe('refused');
      await owner.query('DELETE FROM account_subscriptions WHERE account_id=$1', [A]);
      expect(await events(c)).toEqual([]);
      expect(client.sendCallPermissionRequest).not.toHaveBeenCalled();
      expect(client.sendCallPermissionTemplate).not.toHaveBeenCalled();
      expect(await runAutoPermissionRequest(A, id, client)).toBe('sent');
    });

    it('an unclear send finishes the job and is never sent again', async () => {
      const c = await chat();
      const id = await missed(c);
      const client = meta({ sendCallPermissionRequest: async () => { throw new Error('timeout'); } });
      expect(await runAutoPermissionRequest(A, id, client)).toBe('uncertain');
      await age(c, 25);
      expect(await runAutoPermissionRequest(A, id, client)).toBe('skipped');
      expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
    });

    it('is skipped for an old call, with the toggle off, a grant, a blocked contact or another workspace\'s call', async () => {
      const client = meta();
      const c = await chat();
      expect(await runAutoPermissionRequest(A, await missed(c, 'missed', 45), client)).toBe('skipped');
      const id = await missed(c);
      expect(await runAutoPermissionRequest(B, id, client)).toBe('skipped');
      await auto(false);
      expect(await runAutoPermissionRequest(A, id, client)).toBe('skipped');
      await auto(true);
      await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [c.contact]);
      expect(await runAutoPermissionRequest(A, id, client)).toBe('refused');
      const d = await chat();
      await grant(d);
      expect(await runAutoPermissionRequest(A, await missed(d), client)).toBe('refused');
      expect(client.sendCallPermissionRequest).not.toHaveBeenCalled();
    });
  });

  it('"Call back" shows while a missed call is unreturned', async () => {
    const c = await chat();
    expect((await getConversationCallState(asAgent, c.conversation)).call_back).toBe(false);
    await owner.query(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,started_at,last_event_at,ended_at)
      VALUES($1,$2,$3,'inbound','missed',$4,now() - interval '1 hour',now(),now())`, [A, c.config, `wacid.cb.${seed}`, c.contact]);
    const callBack = async () => (await getConversationCallState(asAgent, c.conversation)).call_back;
    expect(await callBack()).toBe(true);
    // A refused or unclear dial never reached the customer; one that rang out did.
    const dialled = (metaId: string | null, status: string, code: number | null, endedBy: string | null) => owner.query(`
      INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,answered_by,error_code,ended_by,started_at,last_event_at,ended_at)
      SELECT x, $1, $2, COALESCE($3, 'pending/' || x::text), 'outbound', $4, $5, $6, $7, $8, now(), now(), now() FROM gen_random_uuid() x`,
    [A, c.config, metaId, status, c.contact, agentA, code, endedBy]);
    await dialled(null, 'failed', 138006, null);
    await dialled(null, 'unknown', null, null);
    expect(await callBack()).toBe(true);
    await dialled(`wacid.cb.out.${seed}`, 'failed', null, 'webhook');
    expect(await callBack()).toBe(false);
  });
});
