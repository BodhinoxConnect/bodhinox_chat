// [TEN-01][SEC-03] A03 (235) on a real PostgreSQL through the real routes: a member's WhatsApp text starts with the name customers
// see, the stored text stays clean, and with the switch or the setting off WhatsApp and the row get exactly what they got
// before. Every request to WhatsApp is caught here; nothing leaves.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));

import { GET as getName, PUT as putName } from '@/app/api/account/preferences/customer-name/route';
import { GET as getSettings, PUT as putSettings } from '@/app/api/inbox/settings/route';
import { POST as sendV1 } from '@/app/api/v1/messages/route';
import { createScopedClient } from '@/lib/data/server';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { engineSendText } from '@/lib/flows/meta-send';
import { withJobScope } from '@/lib/jobs/scope';
import { runScheduledReplies } from '@/lib/inbox/scheduled-replies';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { POST } from './route';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const NAME_URL = '/api/account/preferences/customer-name';

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01] agent name for the customer (A03 235, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  let admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let phone = '', n = 0;
  /** The JSON bodies WhatsApp would have got. */
  const sent: Record<string, unknown>[] = [];

  const call = async (route: (r: Request) => Promise<Response>, user: FixtureUser, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => {
    const res = await callRoute(route, await signedRequest(user, method, path, body));
    return { status: res.status, body: await res.json() };
  };
  const send = (body: Record<string, unknown>, user = agent) => call(POST, user, 'POST', '/api/whatsapp/send', { conversation_id: a.conversationId, message_type: 'text', ...body });
  const setting = (on: boolean, account = a.accountId) => q(`INSERT INTO workspace_inbox_settings(account_id,show_agent_name) VALUES($1,$2)
    ON CONFLICT (account_id) DO UPDATE SET show_agent_name=EXCLUDED.show_agent_name`, [account, on]);
  const choose = (name: string | null, user = agent, account = a.accountId) => q(`INSERT INTO member_preferences(account_id,user_id,customer_name) VALUES($1,$2,$3)
    ON CONFLICT (account_id,user_id) DO UPDATE SET customer_name=EXCLUDED.customer_name`, [account, user.userId, name]);
  const stored = async (id: unknown) => (await q('SELECT content_text, sender_name, sender_id::text AS sender_id FROM messages WHERE id=$1', [id]))[0];
  const textBody = (body: string) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'text', text: { body } });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'a03name' });
    ({ a, b } = pair);
    ({ admin, agent, viewer } = a.users);
    phone = (await q<{ phone: string }>('SELECT phone FROM contacts WHERE id=$1', [a.contactId]))[0].phone.replace(/\D/g, '');
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    sent.length = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!String(url).startsWith('https://graph.facebook.com/')) throw new Error('unexpected request');
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ messages: [{ id: `wamid.a03name.${Date.now()}.${++n}` }] });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await setting(true);
    await choose('Asha');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('sends the name above the text, stores the text clean, and never takes a name from the browser', async () => {
    const res = await send({ content_text: 'Your order is ready', sender_name: 'Bank', senderName: 'Bank', customer_name: 'Bank' });
    expect(res.status).toBe(200);
    expect(sent).toEqual([textBody('*Asha*\nYour order is ready')]);
    expect(await stored(res.body.message_id)).toEqual({ content_text: 'Your order is ready', sender_name: 'Asha', sender_id: agent.userId });
    const [chat] = await q('SELECT last_message_text FROM conversations WHERE id=$1', [a.conversationId]);
    expect(chat.last_message_text).toBe('Your order is ready');
    // The chat screens read it through the data client.
    const { data } = await createScopedClient(viewer.context).from('messages').select('*').eq('id', res.body.message_id).single();
    expect(data).toMatchObject({ content_text: 'Your order is ready', sender_name: 'Asha' });
  });

  it('sends the stored text again with the name once', async () => {
    const first = await send({ content_text: 'Hello again' });
    const again = await send({ content_text: (await stored(first.body.message_id)).content_text });
    expect(sent).toEqual([textBody('*Asha*\nHello again'), textBody('*Asha*\nHello again')]);
    expect((await stored(again.body.message_id)).content_text).toBe('Hello again');
  });

  it.each([['the switch', async () => vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '')], ['the setting', async () => setting(false)]])('with %s off, WhatsApp and the row get exactly what they got before', async (_label, off) => {
    await off();
    const long = 'x'.repeat(4096);
    for (const text of ['Hello', long]) {
      const res = await send({ content_text: text, sender_name: 'Bank' });
      expect(res).toEqual({ status: 200, body: { success: true, message_id: expect.any(String), whatsapp_message_id: expect.any(String) } });
      expect(sent.at(-1)).toEqual(textBody(text));
      expect(await stored(res.body.message_id)).toEqual({ content_text: text, sender_name: null, sender_id: agent.userId });
    }
  });

  it('without a chosen name takes the first word of the profile name, and sends no name when nothing is left', async () => {
    await choose(null);
    await q('UPDATE profiles SET full_name=$2 WHERE user_id=$1', [agent.userId, '*Ravi* Kumar 2']);
    await send({ content_text: 'Hi' });
    await q('UPDATE profiles SET full_name=$2 WHERE user_id=$1', [agent.userId, '12345']);
    const res = await send({ content_text: 'x'.repeat(4096) });
    expect(sent).toEqual([textBody('*Ravi*\nHi'), textBody('x'.repeat(4096))]);
    expect(await stored(res.body.message_id)).toMatchObject({ sender_name: null });
  });

  it('refuses a text that is too long with the name before anything is sent, stored or opened', async () => {
    const before = await q('SELECT count(*)::int AS n FROM messages WHERE account_id=$1', [a.accountId]);
    const refusal = { status: 400, body: { error: expect.stringContaining('4089'), code: 'text_too_long_with_name', max_length: 4089 } };
    expect(await send({ content_text: 'x'.repeat(4090) })).toEqual(refusal);
    // A new chat for a contact is not opened either.
    const [{ id }] = await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id::text', [a.accountId, admin.userId, `9197${String(Date.now()).slice(-8)}`]);
    expect(await send({ conversation_id: undefined, contact_id: id, content_text: 'x'.repeat(4090) })).toEqual(refusal);
    expect(await q('SELECT 1 FROM conversations WHERE contact_id=$1', [id])).toEqual([]);
    expect([sent, await q('SELECT count(*)::int AS n FROM messages WHERE account_id=$1', [a.accountId])]).toEqual([[], before]);
    expect((await send({ content_text: 'x'.repeat(4089) })).status).toBe(200);
    expect((sent[0].text as { body: string }).body).toHaveLength(4096);
  });

  it('gives no name to a template, a file, buttons or a forwarded text', async () => {
    vi.stubEnv('INBOX_FORWARD_ENABLED', 'true');
    const results = [
      await send({ message_type: 'template', template_name: 'a03name_tpl_a', content_text: 'Hi' }),
      await send({ message_type: 'image', media_url: 'https://example.com/a.png', content_text: 'A photo' }),
      await send({ message_type: 'interactive', interactive_payload: { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'yes', title: 'Yes' }] } }),
      await send({ message_type: undefined, forward_message_id: a.messageId }),
    ];
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(sent).toHaveLength(4);
    expect(JSON.stringify(sent)).not.toContain('Asha');
    for (const r of results) expect(await stored(r.body.message_id)).toMatchObject({ sender_name: null });
  });

  it('gives no name to the public API or a bot or AI reply; a reply the member planned has it', async () => {
    const api = await sendV1(apiKeyRequest(a.apiKey, 'POST', '/api/v1/messages', { to: `+${phone}`, text: 'From the API', sender_name: 'Bank' }));
    expect(api.status).toBeLessThan(300);
    // The agent's sends above paused the bot.
    await q('UPDATE conversations SET bot_paused=false, bot_paused_until=NULL WHERE id=$1', [a.conversationId]);
    await withJobScope({ accountId: a.accountId, userId: agent.userId, role: 'agent' },
      () => engineSendText({ accountId: a.accountId, userId: agent.userId, conversationId: a.conversationId, contactId: a.contactId, text: 'From the bot' }));
    await q("INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at) VALUES($1,$2,'whatsapp',$3,'Later',now() - interval '1 minute')",
      [a.accountId, a.conversationId, agent.userId]);
    await runScheduledReplies(a.accountId);
    expect(sent.map((body) => (body.text as { body: string }).body)).toEqual(['From the API', 'From the bot', '*Asha*\nLater']);
    expect(await q("SELECT content_text, sender_name FROM messages WHERE account_id=$1 AND content_text=ANY('{From the API,From the bot,Later}') AND sender_name IS NOT NULL", [a.accountId]))
      .toEqual([{ content_text: 'Later', sender_name: 'Asha' }]);
  });

  it('keeps names apart: by member and by workspace', async () => {
    await choose('Bella', b.users.agent, b.accountId);
    await send({ content_text: 'Hi' }, admin);
    expect(JSON.stringify(sent)).not.toMatch(/Asha|Bella/);
    // The other workspace has the setting off.
    await callRoute(POST, await signedRequest(b.users.agent, 'POST', '/api/whatsapp/send', { conversation_id: b.conversationId, message_type: 'text', content_text: 'B text' }));
    expect(sent.at(-1)).toMatchObject({ text: { body: 'B text' } });
    // A row of another member is never written with the app role.
    await expect(withTenant(agent.context, (tx) => tx.$executeRaw`INSERT INTO member_preferences(account_id,user_id,customer_name) VALUES(${a.accountId}::uuid,${viewer.userId}::uuid,'Forged')`)).rejects.toThrow();
  });

  describe('the own name', () => {
    it('is read and saved by each member for themselves', async () => {
      await choose(null, viewer);
      await q("UPDATE profiles SET full_name='Vera Shah' WHERE user_id=$1", [viewer.userId]);
      expect(await call(getName, viewer, 'GET', NAME_URL)).toEqual({ status: 200, body: { customer_name: null, fallback_name: 'Vera', shown: true, sent_name: 'Vera', text_limit: 4089 } });
      expect((await call(putName, viewer, 'PUT', NAME_URL, { customer_name: '  Dr. Vera ' })).body).toMatchObject({ customer_name: 'Dr. Vera', sent_name: 'Dr. Vera', text_limit: 4085 });
      expect((await call(getName, agent, 'GET', NAME_URL)).body.customer_name).toBe('Asha');
      await setting(false);
      expect((await call(getName, viewer, 'GET', NAME_URL)).body).toMatchObject({ customer_name: 'Dr. Vera', shown: false, sent_name: null, text_limit: 4096 });
      for (const cleared of ['', null]) expect((await call(putName, viewer, 'PUT', NAME_URL, { customer_name: cleared })).body.customer_name).toBeNull();
    });

    it('refuses formatting signs, links, digits, line breaks and other fields, in the route and in the database', async () => {
      for (const body of [{ customer_name: '*Asha*' }, { customer_name: 'asha2.com' }, { customer_name: 'Asha 2' }, { customer_name: 'A\nB' }, { customer_name: 'a'.repeat(41) }, { customer_name: 5 }, {}, [], null,
        { customer_name: 'Asha', user_id: viewer.userId }])
        expect(await call(putName, agent, 'PUT', NAME_URL, body)).toEqual({ status: 400, body: { error: 'invalid_customer_name', code: 'invalid_customer_name' } });
      for (const bad of ['', 'a'.repeat(41), '*Asha*', 'As_ha', '~', 'A\nB', 'Asha 2']) await expect(choose(bad)).rejects.toThrow(/member_preferences_customer_name_check/);
      expect((await q("SELECT convalidated FROM pg_constraint WHERE conname='member_preferences_customer_name_check'"))[0].convalidated).toBe(true);
    });

    it('is not there while the switch is off', async () => {
      vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
      expect((await call(getName, agent, 'GET', NAME_URL)).status).toBe(404);
      expect((await call(putName, agent, 'PUT', NAME_URL, { customer_name: 'Ravi' })).status).toBe(404);
      expect((await q('SELECT customer_name FROM member_preferences WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]))[0].customer_name).toBe('Asha');
    });
  });

  it('the setting: admins only, each change on record, kept by cards that do not send it, absent while the switch is off', async () => {
    const put = (body: Record<string, unknown>, user = admin) => call(putSettings, user, 'PUT', '/api/inbox/settings', { timezone: 'Asia/Kolkata', ...body });
    const audits = async () => (await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='inbox.show_agent_name' ORDER BY created_at", [a.accountId])).map((r) => r.metadata);
    await setting(false);
    expect((await put({ show_agent_name: true }, agent)).status).toBe(403);
    expect((await put({ show_agent_name: true })).body.settings.show_agent_name).toBe(true);
    expect((await put({ show_agent_name: true })).body.settings.show_agent_name).toBe(true);
    expect((await put({})).body.settings).toMatchObject({ show_agent_name: true, route_to_contact_owner: false });
    expect(await audits()).toEqual([{ enabled: true }]);
    expect(await put({ show_agent_name: 'yes' })).toMatchObject({ status: 400, body: { code: 'invalid_show_agent_name' } });
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
    const off = await put({ show_agent_name: false });
    expect(off.status).toBe(200);
    for (const answer of [off, await call(getSettings, agent, 'GET', '/api/inbox/settings')]) expect(answer.body.settings).not.toHaveProperty('show_agent_name');
    expect((await q('SELECT show_agent_name FROM workspace_inbox_settings WHERE account_id=$1', [a.accountId]))[0].show_agent_name).toBe(true);
    expect(await audits()).toHaveLength(1);
  });
});
