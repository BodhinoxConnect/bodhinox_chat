// Backlog 290: access levels of API keys, the two-step send and its one-time confirmation, against the real database. Meta is a stub.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateApiKey } from '@/lib/api-keys/keys';
import { API_SCOPES } from '@/lib/api-keys/scopes';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { POST as campaign } from './broadcasts/route';
import { POST as recipients } from './broadcasts/[id]/recipients/route';
import { POST as prepareCampaign } from './broadcasts/prepare/route';
import { GET as listContacts, POST as createContact } from './contacts/route';
import { PATCH as patchContact } from './contacts/[id]/route';
import { POST as addTags } from './contacts/[id]/tags/route';
import { POST as startFlow } from './contacts/[id]/flows/route';
import { maskedPerson } from '@/lib/api/v1/conversation-send';
import { POST as reply } from './conversations/[id]/messages/route';
import { POST as prepareReply } from './conversations/[id]/messages/prepare/route';
import { GET as me } from './me/route';
import { POST as message } from './messages/route';
import { POST as prepareMessage } from './messages/prepare/route';

const q = async (text: string, values: unknown[] = []) => (await fixtureOwnerPool().query(text, values)).rows;
const seed = String(Date.now()).slice(-6);
const phone = (n: number) => `+91980${seed}${n}`;
type Body = Record<string, unknown>;
type Handler = (request: Request) => Promise<Response>;

describe.skipIf(!fixtureDatabaseUrls())('access levels of API keys (backlog 290)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const meta = vi.fn(async () => Response.json({ messages: [{ id: `wamid.${Math.random()}` }] }));
  const key = async (level: string | null, scopes: readonly string[] = API_SCOPES, t = a) => {
    const made = generateApiKey();
    await q("INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes,access_level) VALUES($1,$2,'b290',$3,$4,$5,$6)",
      [t.accountId, t.users.owner.userId, made.prefix, made.hash, [...scopes], level]);
    return made.plaintext;
  };
  const post = async (handler: Handler, secret: string, path: string, body: Body) => {
    const response = await handler(apiKeyRequest(secret, 'POST', `/api/v1/${path}`, body));
    const json = await response.json();
    return { status: response.status, data: json.data, code: json.error?.code as string | undefined, text: JSON.stringify(json) };
  };
  const on = (handler: (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>, id: string): Handler => (r) => handler(r, { params: Promise.resolve({ id }) });
  const hello = (n: number, over: Body = {}): Body => ({ to: phone(n), type: 'template', template: { name: 'b290', language: 'en_US', params: ['Asha'] }, ...over });
  const promo = (over: Body = {}): Body => ({ name: 'July', template_name: 'b290', template_language: 'en_US',
    recipients: [1, 2].map((n) => ({ to: phone(n), params: [`P${n}`] })), ...over });
  const count = async (table: string, t = a) => Number((await q(`SELECT count(*) AS n FROM ${table} WHERE ${table === 'jobs' ? 'tenant_id' : 'account_id'}=$1`, [t.accountId]))[0].n);
  const totals = async () => Object.fromEntries(await Promise.all(['contacts', 'conversations', 'messages', 'broadcasts', 'jobs'].map(async (table) => [table, await count(table)])));

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'b290' }));
    for (const t of [a, b]) {
      await q("UPDATE whatsapp_config SET access_token=$2, status='connected' WHERE id=$1", [t.whatsappConfigId, encrypt('test-only-token')]);
      await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'b290','en_US','Marketing','APPROVED','Hi {{1}}')", [t.accountId, t.users.owner.userId]);
    }
  }, 60_000);
  beforeEach(() => { meta.mockClear(); vi.stubGlobal('fetch', meta); vi.stubEnv('API_KEY_ACCESS_LEVELS_ENABLED', 'true'); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a key without a level is as before: one step, no mention of a level, and with the switch off no prepare step', async () => {
    vi.stubEnv('API_KEY_ACCESS_LEVELS_ENABLED', '');
    const secret = await key(null);
    // An unknown 'confirmation' field is ignored, as every unknown field was.
    for (const extra of [{}, { confirmation: 'x' }]) {
      expect((await post(message, secret, 'messages', hello(3, extra))).status).toBe(201);
      expect((await post(campaign, secret, 'broadcasts', promo(extra))).status).toBe(202);
    }
    expect((await (await me(apiKeyRequest(secret, 'GET', '/api/v1/me'))).json()).data.key).not.toHaveProperty('access_level');
    for (const [handler, path, body] of [[prepareMessage, 'messages/prepare', hello(3)], [prepareCampaign, 'broadcasts/prepare', promo()]] as const)
      expect((await post(handler, secret, path, body)).status).toBe(404);
    expect(await count('api_send_confirmations')).toBe(0);
  });

  it('every route that is not a GET refuses a read and a prepare key, except lookup, token and the previews', async () => {
    for (const name of ['API_V1_EXTRAS_ENABLED', 'WHATSAPP_CALLING_ENABLED', 'WHATSAPP_CALLING_OUTBOUND_ENABLED', 'API_KEY_EXPIRY_ENABLED']) vi.stubEnv(name, 'true');
    const open = ['/contacts/lookup', '/token', '/messages/prepare', '/conversations/:id/messages/prepare', '/broadcasts/prepare'].map((path) => `/api/v1${path}`);
    const root = join(process.cwd(), 'src/app/api/v1');
    const keys = [await key('read'), await key('prepare')];
    const before = await totals();
    let checked = 0;
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /(^|[\\/])route\.ts$/.test(f))) {
      const source = readFileSync(join(root, file), 'utf8');
      // Every other way to export a handler would escape this test.
      const exported = [...source.matchAll(/^export (?:const|async function|function) (POST|PUT|PATCH|DELETE)\b/gm)].map((m) => m[1]);
      const named = [...source.matchAll(/^export const (POST|PUT|PATCH|DELETE) = withApiLog\('([^']+)'/gm)];
      expect(named.map((m) => m[1]), file).toEqual(exported);
      for (const [, method, route] of named) {
        if (open.includes(route)) continue;
        const handler = (await import(/* @vite-ignore */ join(root, file)))[method] as (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>;
        for (const secret of keys) {
          const response = await handler(apiKeyRequest(secret, method, route.replace(':id', a.contactId), { phone: phone(4) }), { params: Promise.resolve({ id: a.contactId }) });
          expect({ status: response.status, text: await response.text() }, `${method} ${route}`).toEqual({ status: 403, text: expect.stringContaining('access level') });
        }
        checked += 1;
      }
    }
    expect(checked).toBe(17);
    expect(await totals()).toEqual(before);
  });

  it('read only reads; prepare previews but sends and changes nothing; also with the switch off', async () => {
    const read = await key('read'), prepare = await key('prepare');
    const before = await totals();
    for (const flag of ['true', '']) {
      vi.stubEnv('API_KEY_ACCESS_LEVELS_ENABLED', flag);
      expect((await listContacts(apiKeyRequest(read, 'GET', '/api/v1/contacts'))).status).toBe(200);
      for (const secret of [read, prepare]) {
        for (const [handler, path, body] of [
          [message, 'messages', hello(4)], [campaign, 'broadcasts', promo()], [on(reply, a.conversationId), `conversations/${a.conversationId}/messages`, { text: 'x' }],
          [on(recipients, a.contactId), `broadcasts/${a.contactId}/recipients`, { recipients: [{ to: phone(4) }] }],
          [on(addTags, a.contactId), `contacts/${a.contactId}/tags`, { tags: ['VIP'] }], [on(startFlow, a.contactId), `contacts/${a.contactId}/flows`, { flow_id: a.contactId }],
          [createContact, 'contacts', { phone: phone(4) }],
        ] as const) expect(await post(handler, secret, path, body), `${path} ${flag}`).toMatchObject({ status: 403, code: 'forbidden' });
        expect((await patchContact(apiKeyRequest(secret, 'PATCH', `/api/v1/contacts/${a.contactId}`, { name: 'x' }), { params: Promise.resolve({ id: a.contactId }) })).status).toBe(403);
      }
      expect((await post(prepareMessage, read, 'messages/prepare', hello(4))).status).toBe(403);
      expect((await post(prepareMessage, prepare, 'messages/prepare', hello(4))).status).toBe(200);
    }
    expect(await totals()).toEqual(before);
    expect(meta).not.toHaveBeenCalled();
  });

  it('a level never gives more than the scopes', async () => {
    const secret = await key('send', ['contacts:read']);
    for (const [handler, path, body] of [[prepareMessage, 'messages/prepare', hello(1)], [message, 'messages', hello(1)], [prepareCampaign, 'broadcasts/prepare', promo()]] as const)
      expect((await post(handler, secret, path, body)).status).toBe(403);
  });

  it('a message: refused without the confirmation, previewed without writing, sent once, a repeat gets the first answer', async () => {
    const secret = await key('send');
    const before = await totals();
    expect(await post(message, secret, 'messages', hello(5))).toMatchObject({ status: 409, code: 'confirmation_required' });
    const prepared = await post(prepareMessage, secret, 'messages/prepare', hello(5));
    expect(prepared.data.preview).toMatchObject({ to: phone(5), type: 'template', text: 'Hi Asha', template: { name: 'b290', language: 'en_US' } });
    expect(await totals()).toEqual(before);
    const { confirmation } = prepared.data;
    // Another order of the same fields is the same request.
    const first = await post(message, secret, 'messages', { confirmation, ...Object.fromEntries(Object.entries(hello(5)).reverse()) });
    expect(first.status).toBe(201);
    await q("UPDATE message_templates SET body_text='Changed {{1}}' WHERE account_id=$1 AND name='b290'", [a.accountId]);
    const again = await post(message, secret, 'messages', { ...hello(5), confirmation });
    await q("UPDATE message_templates SET body_text='Hi {{1}}' WHERE account_id=$1 AND name='b290'", [a.accountId]);
    expect(again).toMatchObject({ status: 201, data: first.data });
    expect(meta).toHaveBeenCalledTimes(1);
    // Nothing readable is stored.
    const rows = JSON.stringify(await q('SELECT * FROM api_send_confirmations WHERE account_id=$1', [a.accountId]));
    for (const hidden of [confirmation, phone(5).slice(1), 'Asha']) expect(rows).not.toContain(hidden);
  });

  it('two sends at once with one confirmation: one message', async () => {
    const secret = await key('send');
    const { confirmation } = (await post(prepareMessage, secret, 'messages/prepare', hello(6))).data;
    meta.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, 400)); return Response.json({ messages: [{ id: 'wamid.slow' }] }); });
    const both = await Promise.all([1, 2].map(() => post(message, secret, 'messages', { ...hello(6), confirmation })));
    expect(meta).toHaveBeenCalledTimes(1);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)?.code).toBe('delivery_uncertain');
  });

  it('an unclear answer of Meta is never sent again', async () => {
    const secret = await key('send');
    const { confirmation } = (await post(prepareMessage, secret, 'messages/prepare', hello(6))).data;
    meta.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await post(message, secret, 'messages', { ...hello(6), confirmation })).toMatchObject({ status: 502, code: 'delivery_uncertain' });
    expect(await post(message, secret, 'messages', { ...hello(6), confirmation })).toMatchObject({ status: 409, code: 'delivery_uncertain' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('refuses a confirmation for other content, another person, another key, another workspace, another kind, and an expired or invented one', async () => {
    const secret = await key('send'), other = await key('send'), foreign = await key('send', API_SCOPES, b);
    const { confirmation } = (await post(prepareMessage, secret, 'messages/prepare', hello(7))).data;
    const calls: [Handler, string, string, Body][] = [
      [message, secret, 'messages', hello(7, { template: { name: 'b290', language: 'en_US', params: ['Ravi'] } })],
      [message, secret, 'messages', hello(8)], [message, other, 'messages', hello(7)], [message, foreign, 'messages', hello(7)],
      [campaign, secret, 'broadcasts', promo()], [on(reply, a.conversationId), secret, `conversations/${a.conversationId}/messages`, { text: 'x' }],
    ];
    for (const [handler, by, path, body] of calls) expect(await post(handler, by, path, { ...body, confirmation })).toMatchObject({ status: 409, code: 'confirmation_invalid' });
    const invented = await post(message, secret, 'messages', { ...hello(7), confirmation: 'confirm_invented' });
    expect(invented).toMatchObject({ status: 409, code: 'confirmation_invalid' });
    // It may be a used one that was deleted since: never a promise that nothing was sent.
    expect(invented.text).not.toMatch(/nothing was sent/i);
    expect(invented.text).toContain('may have been sent');
    await q("UPDATE api_send_confirmations SET expires_at=now() WHERE account_id=$1 AND used_at IS NULL", [a.accountId]);
    expect(await post(message, secret, 'messages', { ...hello(7), confirmation })).toMatchObject({ status: 409, code: 'confirmation_invalid' });
    expect(meta).not.toHaveBeenCalled();
  });

  it('refuses when the template changed since the preview', async () => {
    const secret = await key('send');
    const one = (await post(prepareMessage, secret, 'messages/prepare', hello(7))).data.confirmation;
    const many = (await post(prepareCampaign, secret, 'broadcasts/prepare', promo())).data.confirmation;
    const before = await count('broadcasts');
    await q("UPDATE message_templates SET body_text='Other {{1}}' WHERE account_id=$1 AND name='b290'", [a.accountId]);
    try {
      expect(await post(message, secret, 'messages', { ...hello(7), confirmation: one })).toMatchObject({ status: 409, code: 'preview_changed' });
      expect(await post(campaign, secret, 'broadcasts', { ...promo(), confirmation: many })).toMatchObject({ status: 409, code: 'preview_changed' });
    } finally {
      await q("UPDATE message_templates SET body_text='Hi {{1}}' WHERE account_id=$1 AND name='b290'", [a.accountId]);
    }
    expect(await count('broadcasts')).toBe(before);
    expect(meta).not.toHaveBeenCalled();
  });

  it('a reply in a chat: two steps, sent once; another workspace’s chat is a 404', async () => {
    const secret = await key('send');
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','hi','delivered')", [a.accountId, a.conversationId]);
    const path = `conversations/${a.conversationId}/messages`;
    expect(await post(on(reply, a.conversationId), secret, path, { text: 'Yes' })).toMatchObject({ status: 409, code: 'confirmation_required' });
    expect((await post(on(prepareReply, b.conversationId), secret, `conversations/${b.conversationId}/messages/prepare`, { text: 'Yes' })).status).toBe(404);
    const { confirmation, preview } = (await post(on(prepareReply, a.conversationId), secret, `${path}/prepare`, { text: 'Yes' })).data;
    const [person] = await q('SELECT id, name, phone_normalized FROM contacts WHERE id=$1', [a.contactId]);
    const [number] = await q('SELECT phone_number_id FROM whatsapp_config WHERE id=$1', [a.whatsappConfigId]);
    expect(preview).toMatchObject({ conversation_id: a.conversationId, channel: 'whatsapp', text: 'Yes',
      to: { contact_id: person.id, name: person.name, phone: `+${person.phone_normalized}` }, from: { phone_number_id: number.phone_number_id } });
    const first = await post(on(reply, a.conversationId), secret, path, { text: 'Yes', confirmation });
    expect(first.status).toBe(201);
    expect(await post(on(reply, a.conversationId), secret, path, { text: 'Yes', confirmation })).toMatchObject({ status: 201, data: first.data });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('the preview of a reply shows the name and full number only to a key that may read contacts', async () => {
    const path = `conversations/${a.conversationId}/messages`;
    const [person] = await q('SELECT id, name, phone_normalized AS phone FROM contacts WHERE id=$1', [a.contactId]);
    const ask = async (scopes: readonly string[]) => {
      const secret = await key('send', scopes);
      return { secret, ...(await post(on(prepareReply, a.conversationId), secret, `${path}/prepare`, { text: 'Yes' })) };
    };
    expect((await ask(['messages:send', 'contacts:read'])).data.preview.to).toEqual({ contact_id: person.id, name: person.name, phone: `+${person.phone}` });
    const masked = await ask(['messages:send', 'contacts:write', 'conversations:read']);
    expect(masked.data.preview.to).toEqual({ contact_id: person.id, name: `${person.name[0]}.`, phone: `…${person.phone.slice(-4)}` });
    expect(masked.text).not.toContain(person.phone);
    expect(masked.text).not.toContain(person.name);
    // The confirmation is bound to the person all the same, and sends once.
    const { confirmation } = masked.data;
    await q('UPDATE contacts SET phone=$2 WHERE id=$1', [a.contactId, `+91983${seed}1`]);
    try {
      expect(await post(on(reply, a.conversationId), masked.secret, path, { text: 'Yes', confirmation })).toMatchObject({ status: 409, code: 'preview_changed' });
    } finally {
      await q('UPDATE contacts SET phone=$2 WHERE id=$1', [a.contactId, `+${person.phone}`]);
    }
    expect((await post(on(reply, a.conversationId), masked.secret, path, { text: 'Yes', confirmation })).status).toBe(201);
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('a masked person without a name or number (Instagram) shows neither', () => {
    const person = { contact_id: 'c', name: null, phone: null };
    expect(maskedPerson(person)).toEqual(person);
    expect(maskedPerson({ ...person, name: '  ' }).name).toBeNull();
    expect(maskedPerson({ ...person, name: 'नीता शर्मा' }).name).toBe('नी.');
  });

  /** While `work` runs, every UPDATE of the table for this workspace that matches fails in the database. */
  const failing = async (table: string, when: string, work: () => Promise<void>) => {
    await q(`CREATE OR REPLACE FUNCTION b290_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'b290 test'; END $$`);
    await q(`CREATE TRIGGER b290_fail BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (NEW.account_id='${a.accountId}' ${when}) EXECUTE FUNCTION b290_fail()`);
    try { await work(); } finally { await q(`DROP TRIGGER b290_fail ON ${table}`); await q('DROP FUNCTION b290_fail()'); }
  };
  const replyPath = () => `conversations/${a.conversationId}/messages`;
  const prepared = async (secret: string, kind: 'message' | 'reply') => (kind === 'message'
    ? (await post(prepareMessage, secret, 'messages/prepare', hello(5))).data.confirmation as string
    : (await post(on(prepareReply, a.conversationId), secret, `${replyPath()}/prepare`, { text: 'Yes' })).data.confirmation as string);
  const confirm = (secret: string, kind: 'message' | 'reply', confirmation: string) => (kind === 'message'
    ? post(message, secret, 'messages', { ...hello(5), confirmation }) : post(on(reply, a.conversationId), secret, replyPath(), { text: 'Yes', confirmation }));

  it('a reply is refused when the person or the sending number changed since the preview, and works for those shown', async () => {
    const secret = await key('send');
    const confirmation = await prepared(secret, 'reply');
    for (const [table, column, id] of [['contacts', 'phone', a.contactId], ['whatsapp_config', 'phone_number_id', a.whatsappConfigId]] as const) {
      const [{ old }] = await q(`SELECT ${column} AS old FROM ${table} WHERE id=$1`, [id]);
      await q(`UPDATE ${table} SET ${column}=$2 WHERE id=$1`, [id, table === 'contacts' ? `+91982${seed}1` : `77${seed}`]);
      expect(await confirm(secret, 'reply', confirmation), table).toMatchObject({ status: 409, code: 'preview_changed' });
      await q(`UPDATE ${table} SET ${column}=$2 WHERE id=$1`, [id, old]);
    }
    expect(meta).not.toHaveBeenCalled();
    expect((await confirm(secret, 'reply', confirmation)).status).toBe(201);
  });

  it.each(['message', 'reply'] as const)('a %s Meta took whose record fails twice is unclear, never an internal error, and never sent again', async (kind) => {
    const secret = await key('send');
    const confirmation = await prepared(secret, kind);
    await failing('outbound_intents', '', async () => {
      expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 502, code: 'delivery_uncertain' });
    });
    expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 409, code: 'delivery_uncertain' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it.each(['message', 'reply'] as const)('a %s stopped by an error before Meta is a refusal, also for a repeat', async (kind) => {
    const secret = await key('send');
    // The chat of the message exists, so that only the pause of the bot, right before Meta, fails.
    expect((await confirm(secret, kind, await prepared(secret, kind))).status).toBe(201);
    meta.mockClear();
    const confirmation = await prepared(secret, kind);
    let first: Awaited<ReturnType<typeof post>> | null = null;
    await failing('conversations', '', async () => { first = await confirm(secret, kind, confirmation); });
    expect(first).toMatchObject({ status: 503, code: 'internal' });
    expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 503, code: 'internal' });
    expect(meta).not.toHaveBeenCalled();
  });

  it.each(['message', 'reply'] as const)('the answer of a %s that was erased, or settled by a person, reads as used', async (kind) => {
    const secret = await key('send');
    for (const result of [null, '{}']) {
      const confirmation = await prepared(secret, kind);
      expect((await confirm(secret, kind, confirmation)).status).toBe(201);
      await q("UPDATE outbound_intents SET result=$2::jsonb WHERE id=(SELECT id FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $3 ORDER BY created_at DESC LIMIT 1)",
        [a.accountId, result, '%:api_confirm:%']);
      expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 409, code: 'confirmation_used' });
    }
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it.each(['message', 'reply'] as const)('an unclear %s an admin marked as sent under Needs review reads as used, and is not sent again', async (kind) => {
    const secret = await key('send');
    const confirmation = await prepared(secret, kind);
    meta.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 502, code: 'delivery_uncertain' });
    const [intent] = await q("SELECT id::text AS id FROM outbound_intents WHERE account_id=$1 AND status='unknown' ORDER BY created_at DESC LIMIT 1", [a.accountId]);
    const admin = { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const };
    expect((await listNeedsReview(admin, {})).items.find(({ id }) => id === intent.id)).toMatchObject({ kind: 'other', can_send_again: false });
    await resolveNeedsReview(admin, intent.id, 'was_sent');
    expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 409, code: 'confirmation_used' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it.each(['message', 'reply'] as const)('an unclear %s an admin marked as not sent keeps its key: staff answer from the chat and a repeat of the call sends nothing', async (kind) => {
    const secret = await key('send');
    const confirmation = await prepared(secret, kind);
    meta.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 502, code: 'delivery_uncertain' });
    const open = "SELECT id::text AS id, idempotency_key, status FROM outbound_intents WHERE account_id=$1";
    const [intent] = await q(`${open} AND status='unknown' ORDER BY created_at DESC LIMIT 1`, [a.accountId]);
    const admin = { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const };
    expect(await resolveNeedsReview(admin, intent.id, 'send_again')).toMatchObject({ requeued: false });
    expect(await q(`${open} AND id=$2`, [a.accountId, intent.id])).toEqual([{ ...intent, status: 'failed' }]);
    for (let i = 0; i < 2; i++) expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 409, code: 'delivery_uncertain' });
    expect(meta).toHaveBeenCalledTimes(1);
    // Later it still sends nothing, and reads as used (docs/public-api.md).
    await q('UPDATE api_send_confirmations SET expires_at=now() WHERE account_id=$1', [a.accountId]);
    expect(await confirm(secret, kind, confirmation)).toMatchObject({ status: 409, code: 'confirmation_used' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('a list whose picture went out before Meta refused the list is unclear, and neither part is sent again', async () => {
    const secret = await key('send');
    expect((await confirm(secret, 'message', await prepared(secret, 'message'))).status).toBe(201);
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      SELECT $1, c.id, 'customer', 'text', 'hi', 'delivered' FROM conversations c JOIN contacts t ON t.id=c.contact_id WHERE c.account_id=$1 AND t.phone_normalized=$2`, [a.accountId, phone(5).slice(1)]);
    const list: Body = { to: phone(5), type: 'interactive', interactive_payload: { kind: 'list', body: 'Pick', button_label: 'Open',
      media: { type: 'image', url: 'https://cdn.example.com/a.jpg' }, sections: [{ rows: [{ id: 'r', title: 'R' }] }] } };
    const made = await post(prepareMessage, secret, 'messages/prepare', list);
    expect(made.status, made.text).toBe(200);
    meta.mockClear();
    meta.mockResolvedValueOnce(Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'not possible', code: 131026 } }, { status: 400 }));
    const send = () => post(message, secret, 'messages', { ...list, confirmation: made.data.confirmation });
    expect(await send()).toMatchObject({ status: 502, code: 'delivery_uncertain' });
    expect(await send()).toMatchObject({ status: 409, code: 'delivery_uncertain' });
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it('a reply to a person erased since reads as used, not as a chat that never was; an unused one is a 404', async () => {
    const secret = await key('send');
    const [contact] = await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Gone') RETURNING id::text AS id", [a.accountId, a.users.owner.userId, `+91984${seed}1`]);
    const [chat] = await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [a.accountId, a.users.owner.userId, contact.id, a.whatsappConfigId]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'customer','text','hi','delivered')", [a.accountId, chat.id]);
    const path = `conversations/${chat.id}/messages`;
    const ask = async () => (await post(on(prepareReply, chat.id), secret, `${path}/prepare`, { text: 'Yes' })).data.confirmation as string;
    const [used, unused] = [await ask(), await ask()];
    expect((await post(on(reply, chat.id), secret, path, { text: 'Yes', confirmation: used })).status).toBe(201);
    await runContactErasure(a.accountId, { contactId: contact.id, requestedBy: a.users.owner.userId });
    expect(await q('SELECT 1 FROM conversations WHERE id=$1', [chat.id])).toEqual([]);
    expect(await post(on(reply, chat.id), secret, path, { text: 'Yes', confirmation: used })).toMatchObject({ status: 409, code: 'confirmation_used' });
    expect(await post(on(reply, chat.id), secret, path, { text: 'Yes', confirmation: unused })).toMatchObject({ status: 404, code: 'not_found' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it.each(['message', 'reply'] as const)('a %s Meta refused for certain is a refusal, also for a repeat; an answer without a code stays unclear', async (kind) => {
    const secret = await key('send');
    const refused = await prepared(secret, kind);
    meta.mockResolvedValueOnce(Response.json({ error: { message: 'not possible', code: 131026 } }, { status: 400 }));
    for (let i = 0; i < 2; i++) expect(await confirm(secret, kind, refused)).toMatchObject({ status: 502, code: 'meta_error' });
    const broken = await prepared(secret, kind);
    meta.mockResolvedValueOnce(new Response('gateway', { status: 500 }));
    expect(await confirm(secret, kind, broken)).toMatchObject({ status: 502, code: 'delivery_uncertain' });
    expect(await confirm(secret, kind, broken)).toMatchObject({ status: 409, code: 'delivery_uncertain' });
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it('a template with a value missing is refused at the preview, as the send would', async () => {
    const before = await totals();
    const rows = await count('api_send_confirmations');
    const body = hello(5, { template: { name: 'b290', language: 'en_US', params: [] } });
    const shown = await post(prepareMessage, await key('send'), 'messages/prepare', body);
    expect(shown).toMatchObject({ status: 400, code: 'bad_request' });
    expect(await totals()).toEqual(before);
    expect(await count('api_send_confirmations')).toBe(rows);
    expect((await post(message, await key(null), 'messages', body)).text).toBe(shown.text);
    expect(meta).not.toHaveBeenCalled();
  });

  it('the preview shows all that is sent: header picture, footer, full links, codes, and the buttons of an interactive message', async () => {
    const secret = await key('send');
    const buttons = [{ type: 'URL', text: 'Track', url: 'https://example.invalid/t/{{1}}' }, { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15550100' }, { type: 'URL', text: 'Shop', url: 'https://example.invalid/shop' }];
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,header_type,header_media_url,footer_text,buttons)
      VALUES($1,$2,'b290full','en_US','Utility','APPROVED','Order {{1}}','image','https://example.invalid/old.jpg','Bye',$3::jsonb)`, [a.accountId, a.users.owner.userId, JSON.stringify(buttons)]);
    const body = hello(5, { name: 'Asha K', template: { name: 'b290full', language: 'en_US', params: { body: ['A1'], headerMediaUrl: 'https://example.invalid/new.jpg', buttonParams: { 0: 'XYZ' } } } });
    const full = await post(prepareMessage, secret, 'messages/prepare', body);
    expect(full.status).toBe(200);
    expect(full.data.preview).toMatchObject({ text: 'Order A1', name: 'Asha K', template: { name: 'b290full', footer: 'Bye',
      header: { type: 'image', media_url: 'https://example.invalid/new.jpg' },
      buttons: [{ type: 'URL', text: 'Track', url: 'https://example.invalid/t/XYZ' }, { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15550100' }, { type: 'URL', text: 'Shop', url: 'https://example.invalid/shop' }] } });
    const interactive = { kind: 'buttons', body: 'Pick', footer: 'F', media: { type: 'image', url: 'https://example.invalid/i.jpg' }, buttons: [{ id: 'b1', title: 'Open', action: { type: 'url', url: 'https://example.invalid/x' } }] };
    const chosen = await post(prepareMessage, secret, 'messages/prepare', { to: phone(5), type: 'interactive', interactive_payload: interactive });
    expect(chosen.status).toBe(200);
    expect(chosen.data.preview).toMatchObject({ text: 'Pick', interactive });
    // A campaign shows the same parts.
    await q("UPDATE message_templates SET buttons=$2::jsonb WHERE account_id=$1 AND name='b290full'", [a.accountId, JSON.stringify(buttons.slice(1))]);
    const many = await post(prepareCampaign, secret, 'broadcasts/prepare', promo({ template_name: 'b290full' }));
    expect(many.data.preview.template).toMatchObject({ header: { media_url: 'https://example.invalid/old.jpg' }, footer: 'Bye', buttons: [{ phone_number: '+15550100' }, { url: 'https://example.invalid/shop' }] });
  });

  it('a campaign that is refused leaves no contact behind; the one that is queued makes them', async () => {
    const secret = await key('send');
    const fresh = [1, 2].map((n) => `+91983${seed}${n}`);
    const body = promo({ recipients: [...fresh, fresh[0]].map((to) => ({ to, params: ['N'] })) });
    const { confirmation } = (await post(prepareCampaign, secret, 'broadcasts/prepare', body)).data;
    const before = await totals();
    await q("UPDATE message_templates SET body_text='Other {{1}}' WHERE account_id=$1 AND name='b290'", [a.accountId]);
    const refused = await post(campaign, secret, 'broadcasts', { ...body, confirmation });
    await q("UPDATE message_templates SET body_text='Hi {{1}}' WHERE account_id=$1 AND name='b290'", [a.accountId]);
    expect(refused).toMatchObject({ status: 409, code: 'preview_changed' });
    expect(await totals()).toEqual(before);
    expect(await post(campaign, secret, 'broadcasts', { ...body, confirmation })).toMatchObject({ status: 202, data: { accepted: 2, rejected: 0 } });
    expect((await q('SELECT phone, name FROM contacts WHERE account_id=$1 AND phone_normalized = ANY($2) ORDER BY phone', [a.accountId, fresh.map((p) => p.slice(1))])))
      .toEqual(fresh.map((p) => ({ phone: p.slice(1), name: p.slice(1) })));
  });

  it('two campaigns at once with the same new people in another order do not deadlock', async () => {
    const secret = await key('send');
    const [x, m, y] = [1, 2, 3].map((n) => `+91985${seed}${n}`);
    const bodies = [[x, m, y], [y, m, x]].map((list) => promo({ recipients: list.map((to) => ({ to, params: ['N'] })) }));
    const confirmations: string[] = [];
    for (const body of bodies) confirmations.push((await post(prepareCampaign, secret, 'broadcasts/prepare', body)).data.confirmation);
    // Someone else is adding the one in the middle: both campaigns stop there, each holding the numbers it already made.
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      await other.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Held')", [a.accountId, a.users.owner.userId, m]);
      const both = Promise.all(bodies.map((body, i) => post(campaign, secret, 'broadcasts', { ...body, confirmation: confirmations[i] })));
      await vi.waitFor(async () => expect(Number((await q("SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%INSERT INTO contacts%'"))[0].n)).toBe(2), { timeout: 10_000, interval: 100 });
      await other.query('ROLLBACK');
      expect((await both).map(({ status, data }) => [status, data?.accepted])).toEqual([[202, 3], [202, 3]]);
    } finally {
      other.release();
    }
  });

  it('a campaign: the preview counts, prices and names who is left out without writing; then one campaign, also for two calls at once', async () => {
    const secret = await key('send');
    await q("INSERT INTO contacts(account_id,user_id,phone,name,opted_out_at) VALUES($1,$2,$3,'Secret name',now())", [a.accountId, a.users.owner.userId, phone(9)]);
    const body = promo({ recipients: [{ to: phone(1), params: ['A'] }, { to: phone(8), params: ['B'] }, { to: phone(1) }, { to: phone(9) }, { to: '12345' }] });
    const made = await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','IN','INR',88) ON CONFLICT DO NOTHING RETURNING id");
    const price = Number((await q("SELECT price_minor FROM rate_cards WHERE category='marketing' AND country_code='IN' AND currency='INR'"))[0].price_minor);
    const before = await totals();
    expect(await post(campaign, secret, 'broadcasts', body)).toMatchObject({ status: 409, code: 'confirmation_required' });
    const prepared = await post(prepareCampaign, secret, 'broadcasts/prepare', body);
    for (const { id } of made) await q('DELETE FROM rate_cards WHERE id=$1', [id]);
    expect(prepared.data.preview).toMatchObject({ people: 2, example_text: 'Hi A', template: { name: 'b290', category: 'Marketing' },
      left_out: { total: 3, invalid_number: 1, duplicate: 1, opted_out_or_blocked: 1,
        listed: [{ to: phone(1), reason: 'duplicate' }, { to: phone(9), reason: 'opted_out_or_blocked' }, { to: '12345', reason: 'invalid_number' }] } });
    expect(prepared.data.preview.estimated_cost).toEqual({ currency: 'INR', amount_minor: 2 * price, people_without_price: 0 });
    expect(prepared.text).not.toContain('Secret name');
    expect(await totals()).toEqual(before);

    const { confirmation } = prepared.data;
    const both = await Promise.all([1, 2].map(() => post(campaign, secret, 'broadcasts', { ...body, confirmation })));
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    expect(both[0].data).toEqual(both[1].data);
    expect(both[0].data).toMatchObject({ status: 'sending', accepted: 2 });
    // Much later still the same campaign, not a new one.
    await q("UPDATE api_send_confirmations SET expires_at=now() WHERE account_id=$1", [a.accountId]);
    expect((await post(campaign, secret, 'broadcasts', { ...body, confirmation })).data).toEqual(both[0].data);
    const after = await totals();
    expect([after.broadcasts - before.broadcasts, Number((await q("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND payload->>'broadcastId'=$2", [a.accountId, both[0].data.broadcast_id]))[0].n)]).toEqual([1, 1]);
  });

  it('the campaign choices of the app (opted in, countries, forms) never change who an API campaign goes to: shown = queued = sent', async () => {
    for (const name of ['CAMPAIGN_AUDIENCE_LIMITS_ENABLED', 'FORM_REPORTS_ENABLED']) vi.stubEnv(name, 'true');
    const secret = await key('send');
    // One who never opted in and completed a form, one from abroad, and one who is new.
    const [{ id: known }] = await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Known') RETURNING id::text", [a.accountId, a.users.owner.userId, `+91970${seed}1`]);
    const [{ id: form }] = await q(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status) VALUES($1,$2,'F','OTHER','{"version":1,"screens":[]}','published') RETURNING id::text`, [a.accountId, a.users.owner.userId]);
    await q(`INSERT INTO whatsapp_form_sessions(account_id,flow_token,form_id,contact_id,created_at,sent_at,expires_at,whatsapp_message_id,completed_at)
      VALUES($1,$2,$3,$4,now(),now(),now()+interval '1 day',$5,now())`, [a.accountId, randomUUID().replaceAll('-', '').repeat(2), form, known, `wamid.${randomUUID()}`]);
    const to = [`+91970${seed}1`, `+97150${seed}2`, `+91970${seed}3`];
    const body = promo({ recipients: to.map((number) => ({ to: number, params: ['A'] })) });
    const { preview, confirmation } = (await post(prepareCampaign, secret, 'broadcasts/prepare', body)).data;
    expect(preview).toMatchObject({ people: 3, left_out: { total: 0 } });
    const made = await post(campaign, secret, 'broadcasts', { ...body, confirmation });
    expect(made).toMatchObject({ status: 202, data: { accepted: 3, rejected: 0 } });
    await handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: a.accountId, payload: { broadcastId: made.data.broadcast_id }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
    expect(await q(`SELECT '+' || c.phone_normalized AS phone, r.status, r.error_message FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY 1`, [made.data.broadcast_id]))
      .toEqual([...to].sort().map((number) => ({ phone: number, status: 'sent', error_message: null })));
    expect(meta).toHaveBeenCalledTimes(3);
  });

  it('a campaign is refused when someone opted out since the preview, and nothing is queued', async () => {
    const secret = await key('send');
    const { confirmation } = (await post(prepareCampaign, secret, 'broadcasts/prepare', promo())).data;
    const before = await totals();
    await q('UPDATE contacts SET opted_out_at=now() WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, phone(2).slice(1)]);
    expect(await post(campaign, secret, 'broadcasts', { ...promo(), confirmation })).toMatchObject({ status: 409, code: 'preview_changed' });
    await q('UPDATE contacts SET opted_out_at=NULL WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, phone(2).slice(1)]);
    expect(await totals()).toEqual(before);
    // The refusal rolled back, so the same confirmation still works for the people that were shown.
    expect((await post(campaign, secret, 'broadcasts', { ...promo(), confirmation })).status).toBe(202);
  });
});
