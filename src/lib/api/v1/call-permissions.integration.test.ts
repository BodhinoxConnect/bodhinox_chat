// v2.0-g: asking for call permission through the public API, on PostgreSQL with a fake Meta client. One Idempotency-Key
// asks the customer at most once, whatever the outcome.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/v1/calls/permissions/request/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import type { PermissionMetaClient } from '@/lib/whatsapp/calling/permissions';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { requestCallPermissionViaApi } from './call-permissions';

const all = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const fetchSpy = vi.fn(async () => { throw new Error('network disabled in tests'); });
let pair: TenantPair, a: TenantFixture, b: TenantFixture;
let seq = 0;

const meta = (send: PermissionMetaClient['sendCallPermissionRequest'] = async () => ({ messageId: `wamid.api.${randomUUID()}` })) => ({
  sendCallPermissionRequest: vi.fn(send), sendCallPermissionTemplate: vi.fn(), getCallPermission: vi.fn(),
}) as unknown as PermissionMetaClient & { sendCallPermissionRequest: ReturnType<typeof vi.fn> };

/** A chat the customer wrote in an hour ago. */
async function chat(contact = ''): Promise<{ contact: string; conversation: string }> {
  const phone = `9198${String(Date.now()).slice(-6)}${String(++seq).padStart(2, '0')}`;
  const [c] = await all('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id::text AS id', [a.accountId, a.users.owner.userId, phone]);
  if (contact) await all(`UPDATE contacts SET ${contact} WHERE id=$1`, [c.id]);
  const [v] = await all('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
    [a.accountId, a.users.owner.userId, c.id, a.whatsappConfigId]);
  await all(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status,created_at)
    VALUES($1,$2,'customer','text','hi',$3,'read',now() - interval '1 hour')`, [a.accountId, v.id, `wamid.in.${randomUUID()}`]);
  return { contact: c.id, conversation: v.id };
}
const ask = (conversationId: string, client: PermissionMetaClient, idempotencyKey: string = randomUUID(), body?: string) =>
  requestCallPermissionViaApi({ accountId: a.accountId, keyId: a.apiKeyId, conversationId, body, idempotencyKey }, client);
const requests = (contact: string) => all('SELECT id::text AS id, source, actor_user_id, outcome FROM whatsapp_call_permission_events WHERE contact_id=$1', [contact]);
const unclear = async () => (await all("SELECT idempotency_key AS k FROM outbound_intents WHERE account_id=$1 AND status IN ('unknown','dispatching') ORDER BY created_at", [a.accountId])).map((r) => r.k as string);
const calling = (on: boolean) => all('UPDATE whatsapp_call_settings SET calling_enabled=$2 WHERE account_id=$1', [a.accountId, on]);

describe.skipIf(!fixtureDatabaseUrls())('call permission through the public API', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    pair = await createTenantPair({ label: 'call-ask' });
    ({ a, b } = pair);
    await all("UPDATE whatsapp_config SET status='connected' WHERE id=$1", [a.whatsappConfigId]);
    await all(`INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')
      ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET calling_enabled=true`, [a.accountId, a.whatsappConfigId]);
    vi.stubGlobal('fetch', fetchSpy);
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
  });

  it('asks once for a repeated key and answers the same', async () => {
    const c = await chat(), client = meta(), key = randomUUID();
    const first = await ask(c.conversation, client, key, 'May we call you?');
    expect(first).toMatchObject({ ok: true, sent: { conversation_id: c.conversation, via: 'freeform', message_id: expect.any(String) } });
    expect(await ask(c.conversation, client, key, 'May we call you?')).toEqual(first);
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
    expect(await requests(c.contact)).toEqual([{ id: first.ok && first.sent.event_id, source: 'api', actor_user_id: null, outcome: 'sent' }]);
    expect(await all("SELECT sender_type FROM messages WHERE conversation_id=$1 AND sender_type <> 'customer'", [c.conversation])).toEqual([{ sender_type: 'bot' }]);
    // The same key for another text is refused; the text itself is never in the intent.
    expect(await ask(c.conversation, client, key, 'Other')).toMatchObject({ ok: false, status: 409, code: 'idempotency_mismatch' });
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
    const intents = await all("SELECT result::text AS result FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:api_call_perm:%'", [a.accountId]);
    expect(JSON.stringify(intents)).not.toContain('May we call you?');
    // Asked in the last 24 hours: another key is refused, and that refusal is kept.
    for (let i = 0; i < 2; i++) expect(await ask(c.conversation, client, 'second')).toMatchObject({ ok: false, status: 409, code: 'limit_24h' });
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
  });

  it('never asks again after an unclear outcome', async () => {
    const c = await chat(), key = randomUUID(), client = meta(async () => { throw new Error('socket hang up'); });
    expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, status: 502, code: 'delivery_uncertain' });
    expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, status: 409, code: 'delivery_uncertain' });
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
    const [request] = await requests(c.contact);
    expect(request).toMatchObject({ outcome: 'uncertain' });
    // One entry for a person to check: the request's own.
    expect(await unclear()).toEqual([`${a.accountId}:call-permission:${request.id}`]);
  });

  it('a failure before the request is recorded sends nothing, and the same key then asks once', async () => {
    const c = await chat(), client = meta(), key = randomUUID(), before = await unclear();
    // The claim fails inside its own transaction, as a lost connection or a lock timeout would.
    await all(`CREATE FUNCTION test_call_perm_claim_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.contact_id = '${c.contact}' THEN RAISE EXCEPTION 'claim failed'; END IF; RETURN NEW; END $$`);
    await all('CREATE TRIGGER test_call_perm_claim_fails BEFORE INSERT ON whatsapp_call_permission_events FOR EACH ROW EXECUTE FUNCTION test_call_perm_claim_fails()');
    try {
      for (let i = 0; i < 2; i++) expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, status: 503, code: 'not_sent' });
    } finally {
      await all('DROP FUNCTION test_call_perm_claim_fails() CASCADE');
    }
    expect(client.sendCallPermissionRequest).not.toHaveBeenCalled();
    expect(await requests(c.contact)).toEqual([]);
    expect(await unclear()).toEqual(before);
    const sent = await ask(c.conversation, client, key);
    expect(sent).toMatchObject({ ok: true });
    expect(await ask(c.conversation, client, key)).toEqual(sent);
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
  });

  it('stays unclear when our own write fails after Meta accepted the request', async () => {
    const c = await chat(), key = randomUUID(), wamid = `wamid.api.${randomUUID()}`, client = meta(async () => ({ messageId: wamid }));
    await all(`CREATE FUNCTION test_call_perm_message_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.message_id = '${wamid}' THEN RAISE EXCEPTION 'write failed'; END IF; RETURN NEW; END $$`);
    await all('CREATE TRIGGER test_call_perm_message_fails BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION test_call_perm_message_fails()');
    try {
      expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, status: 502, code: 'delivery_uncertain' });
    } finally {
      await all('DROP FUNCTION test_call_perm_message_fails() CASCADE');
    }
    expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, status: 409, code: 'delivery_uncertain' });
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps a definite refusal by Meta as the answer', async () => {
    const c = await chat(), key = randomUUID(), client = meta(async () => { throw new MetaApiError('no', { httpStatus: 400, code: 138006 }); });
    for (let i = 0; i < 2; i++) expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, status: 422, code: 'refused' });
    expect(client.sendCallPermissionRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses a blocked or opted-out contact, a number with calling off and a foreign conversation, before Meta', async () => {
    const client = meta();
    expect(await ask((await chat('blocked_at=now()')).conversation, client)).toMatchObject({ ok: false, code: 'contact_blocked' });
    expect(await ask((await chat('opted_out_at=now()')).conversation, client)).toMatchObject({ ok: false, code: 'contact_opted_out' });
    expect(await ask(b.conversationId, client)).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    const c = await chat(), key = randomUUID();
    await calling(false);
    expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, code: 'calling_off' });
    await calling(true);
    // Stored: the same request keeps its answer, a new one is judged afresh.
    expect(await ask(c.conversation, client, key)).toMatchObject({ ok: false, code: 'calling_off' });
    expect(client.sendCallPermissionRequest).not.toHaveBeenCalled();
    expect(await ask(c.conversation, client)).toMatchObject({ ok: true });
  });

  it('the route refuses a demo and a paused workspace before any intent', async () => {
    const c = await chat();
    const intents = async () => (await all('SELECT count(*)::int AS n FROM outbound_intents WHERE account_id=$1', [a.accountId]))[0].n;
    const before = await intents();
    const post = async () => {
      const response = await POST(apiKeyRequest(a.apiKey, 'POST', '/api/v1/calls/permissions/request', { conversation_id: c.conversation }, { 'idempotency-key': randomUUID() }));
      return [response.status, (await response.json()).error?.code];
    };
    await all('UPDATE accounts SET is_demo=true WHERE id=$1', [a.accountId]);
    expect(await post()).toEqual([403, 'demo_workspace']);
    await all('UPDATE accounts SET is_demo=false WHERE id=$1', [a.accountId]);
    await all("INSERT INTO account_lifecycle(account_id,status,block_manual) VALUES($1,'active',true) ON CONFLICT (account_id) DO UPDATE SET block_manual=true", [a.accountId]);
    expect(await post()).toEqual([403, 'workspace_manual_blocked']);
    await all('UPDATE account_lifecycle SET block_manual=false WHERE account_id=$1', [a.accountId]);
    expect(await intents()).toBe(before);
    expect(await requests(c.contact)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
