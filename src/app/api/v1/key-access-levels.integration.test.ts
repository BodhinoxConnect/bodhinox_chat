// Backlog 290: access levels of API keys, the two-step send and its one-time confirmation, against the real database. Meta is a stub.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateApiKey } from '@/lib/api-keys/keys';
import { API_SCOPES } from '@/lib/api-keys/scopes';
import { disconnectDatabases } from '@/lib/db/prisma';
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
    expect(await post(message, secret, 'messages', { ...hello(7), confirmation: 'confirm_invented' })).toMatchObject({ status: 409, code: 'confirmation_invalid' });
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
    expect(preview).toMatchObject({ conversation_id: a.conversationId, channel: 'whatsapp', text: 'Yes' });
    const first = await post(on(reply, a.conversationId), secret, path, { text: 'Yes', confirmation });
    expect(first.status).toBe(201);
    expect(await post(on(reply, a.conversationId), secret, path, { text: 'Yes', confirmation })).toMatchObject({ status: 201, data: first.data });
    expect(meta).toHaveBeenCalledTimes(1);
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
