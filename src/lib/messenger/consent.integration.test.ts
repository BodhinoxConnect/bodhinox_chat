// v2.3-g piece A on a real PostgreSQL: what the database accepts for Messenger in flows, agents and bindings, and STOP and START
// on Messenger apart from every other channel (order, history, merge, clearing a chat, erasure). Nothing is sent or received here.
import { randomInt, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyConsentAllChannels, applyInstagramConsent, applyMessengerStop, channelConsent, instagramAutomationAllowed, messengerAutomationAllowed, setChannelConsent,
} from '@/lib/contacts/channel-consent';
import { listContactConsentEvents } from '@/lib/contacts/consent-events';
import { noteStop, recordStart, stopOvertaken } from '@/lib/contacts/consent-order';
import { mergeContacts } from '@/lib/contacts/merge';
import { dataError } from '@/lib/data/errors';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { CHAT_DELETE_JOB, requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { recordWaitingStops } from '@/lib/inbox/message-edit';
import { sanitizeRow } from '@/lib/jobs/workspace-export';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';

const digits = () => String(randomInt(1e11, 9e11));
const code = (work: Promise<unknown>) => work.then(() => null, (error: { code?: string }) => (error.code === 'P2010' ? dataError(error).code : error.code) ?? 'other');
/** Seconds ago, to the millisecond. */
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

describe.skipIf(!fixtureDatabaseUrls())('Messenger automation foundation on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  let page: string, page2: string, pageB: string, agent: string, agentB: string;
  const q = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) => (await fixtureOwnerPool().query(text, args)).rows as T[];
  const one = async (text: string, args: unknown[]) => (await q<{ id: string }>(`${text} RETURNING id::text AS id`, args))[0].id;
  const newPage = (t: TenantFixture) => one(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes) VALUES($1,$2,'Shop','enc-token',ARRAY['pages_messaging'])`, [t.accountId, digits()]);
  const newAgent = (t: TenantFixture, channels = ['whatsapp']) => one('INSERT INTO ai_agents(account_id,name,channels) VALUES($1,$2,$3)', [t.accountId, `Agent ${digits()}`, channels]);
  const newContact = (t = a) => one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha')", [t.accountId, t.users.admin.userId]);
  const newChat = (contact: string, on = page) => one(`INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id,last_message_at) VALUES($1,$2,$3,'messenger',$4,now())`,
    [a.accountId, a.users.admin.userId, contact, on]);
  const write = (chat: string, words: string, at = ago(30)) => one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text',$3,$4,$5)",
    [a.accountId, chat, words, `m_${randomUUID()}`, at]);
  /** Opted out on [WhatsApp, Instagram, Messenger]. */
  const out = async (contact: string) => (await q<{ o: boolean[] }>('SELECT ARRAY[opted_out_at IS NOT NULL, instagram_opted_out_at IS NOT NULL, messenger_opted_out_at IS NOT NULL] AS o FROM contacts WHERE id=$1', [contact]))[0].o;
  const history = async (contact: string) => (await listContactConsentEvents(a.context, contact))!.map((e) => `${e.channel} ${e.kind} ${e.state} ${e.source}`).reverse();
  const asWorker = <T>(fn: (tx: TenantTransaction) => Promise<T>, t = a) => withTenant({ accountId: t.accountId, role: 'owner' }, fn, getWorkerPrisma());
  const start = (contact: string, message: string, all = false) => recordStart({ accountId: a.accountId, contactId: contact, messageId: message, interactiveReplyId: null }, 'messenger', all);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'messenger-bots' });
    ({ a, b } = pair);
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    [page, page2, pageB, agent, agentB] = [await newPage(a), await newPage(a), await newPage(b), await newAgent(a), await newAgent(b)];
  }, 120_000);
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('nothing here may reach the network'); }));
    for (const level of ['info', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('what the tables accept', () => {
    it('flows, their versions and agents take Messenger, everything they took before, and nothing else', async () => {
      const user = a.users.admin.userId;
      const flow = (scope: string) => one("INSERT INTO flows(account_id,user_id,name,trigger_type,channel_scope) VALUES($1,$2,'F','keyword',$3)", [a.accountId, user, scope]);
      const version = async (scope: string) => one(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,'keyword','{}','start','{}',$3,'[]',$4)`, [a.accountId, await flow('whatsapp'), scope, user]);
      for (const make of [flow, version]) {
        for (const scope of ['whatsapp', 'instagram', 'any', 'webchat', 'messenger']) expect(await code(make(scope)), scope).toBeNull();
        expect(await code(make('facebook'))).toBe('23514');
      }
      for (const channels of [['whatsapp'], ['messenger'], ['whatsapp', 'instagram', 'webchat'], ['whatsapp', 'instagram', 'webchat', 'messenger']])
        expect(await code(newAgent(a, channels)), channels.join()).toBeNull();
      for (const channels of [[], ['facebook'], ['whatsapp', 'instagram', 'webchat', 'messenger', 'messenger']]) expect(await code(newAgent(a, channels)), channels.join()).toBe('23514');
    });

    it('no workspace answers on Messenger by itself: the AI switch starts off, and only an admin turns it on', async () => {
      const on = async () => (await q<{ on: boolean }>('SELECT messenger_auto_reply_enabled AS on FROM ai_configs WHERE account_id=$1', [a.accountId]))[0].on;
      const turnOn = (who: TenantContext) => withTenant(who, (tx) => tx.$executeRaw`UPDATE ai_configs SET messenger_auto_reply_enabled=true WHERE account_id=${a.accountId}::uuid`);
      expect(await on()).toBe(false);
      expect([await turnOn(a.users.agent.context), await turnOn(b.users.admin.context), await on()]).toEqual([0, 0, false]);
      expect([await turnOn(a.users.admin.context), await on()]).toEqual([1, true]);
    });
  });

  describe('which agent answers on a Page', () => {
    const bind = (who: TenantContext, at: string, to: string, account = who.accountId) => code(withTenant(who, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id,agent_id,channel,messenger_page_id,enabled)
      VALUES(${account}::uuid,${to}::uuid,'messenger',${at}::uuid,true)`));
    const rows = () => q('SELECT id FROM ai_agent_account_bindings WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);

    it('refuses the Page or the agent of another workspace, a member and the worker', async () => {
      expect(await bind(a.users.admin.context, pageB, agent)).toBe('23503');
      expect(await bind(a.users.admin.context, page, agentB)).toBe('23503');
      expect(await bind(b.users.admin.context, page, agent, a.accountId)).toBe('42501');
      expect(await bind(a.users.agent.context, page, agent)).toBe('42501');
      expect(await code(asWorker((tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id,agent_id,channel,messenger_page_id,enabled)
        VALUES(${a.accountId}::uuid,${agent}::uuid,'messenger',${page}::uuid,true)`))).toBe('42501');
      expect(await rows()).toEqual([]);
    });

    it('takes one row per agent and Page, whose target is a Page and nothing else; the row goes with the Page', async () => {
      expect(await bind(a.users.admin.context, page, agent)).toBeNull();
      expect(await bind(a.users.admin.context, page2, agent)).toBeNull();
      expect(await bind(a.users.admin.context, page, agent)).toBe('23505');
      // The order of the index columns does not matter to an upsert.
      expect(await withTenant(a.users.admin.context, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id,agent_id,channel,messenger_page_id,enabled)
        VALUES(${a.accountId}::uuid,${agent}::uuid,'messenger',${page}::uuid,false)
        ON CONFLICT(account_id,agent_id,messenger_page_id) WHERE messenger_page_id IS NOT NULL DO UPDATE SET enabled=EXCLUDED.enabled`)).toBe(1);
      const number = await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'enc','connected')", [a.accountId, a.users.admin.userId, digits()]);
      const raw = (channel: string, wa: string | null, at: string | null) => code(q('INSERT INTO ai_agent_account_bindings(account_id,agent_id,channel,whatsapp_config_id,messenger_page_id,enabled) VALUES($1,$2,$3,$4,$5,true)', [a.accountId, agent, channel, wa, at]));
      expect([await raw('messenger', null, null), await raw('messenger', number, null), await raw('messenger', number, page), await raw('whatsapp', number, page), await raw('whatsapp', null, page), await raw('sms', null, page)])
        .toEqual(Array(6).fill('23514'));
      expect(await raw('whatsapp', number, null)).toBeNull();
      expect(await withTenant(b.context, (tx) => tx.$queryRaw`SELECT id FROM ai_agent_account_bindings`)).toEqual([]);
      const gone = await newPage(a);
      expect(await bind(a.users.admin.context, gone, agent)).toBeNull();
      expect(await rows()).toHaveLength(4);
      await q('DELETE FROM messenger_pages WHERE id=$1', [gone]);
      expect(await rows()).toHaveLength(3);
    });
  });

  describe('STOP and START', () => {
    it('a STOP on Messenger counts there only, once, and START lifts it; the history says so', async () => {
      const contact = await newContact(), chat = await newChat(contact);
      expect(await messengerAutomationAllowed(a.accountId, contact)).toBe(true);
      expect(await applyMessengerStop(a.accountId, contact)).toBe(true);
      expect(await applyMessengerStop(a.accountId, contact)).toBe(false);
      expect(await out(contact)).toEqual([false, false, true]);
      expect([await messengerAutomationAllowed(a.accountId, contact), await instagramAutomationAllowed(a.accountId, contact)]).toEqual([false, true]);
      const row = async () => (await q<Parameters<typeof channelConsent>[0] & object>('SELECT * FROM contacts WHERE id=$1', [contact]))[0];
      expect([channelConsent(await row(), 'messenger'), channelConsent(await row(), 'instagram')]).toEqual(['opted_out', null]);
      expect(await start(contact, await write(chat, 'START', new Date()))).toBe(true);
      expect([await out(contact), channelConsent(await row(), 'messenger')]).toEqual([[false, false, false], 'opted_in']);
      expect(await history(contact)).toEqual(['messenger marketing opted_out keyword', 'messenger marketing opted_in keyword']);
      // The customer's own act names no member.
      expect(await q('SELECT DISTINCT actor_user_id FROM contact_consent_events WHERE contact_id=$1', [contact])).toEqual([{ actor_user_id: null }]);
      // Both times are in the workspace export: a whole row, without credentials.
      expect(Object.keys(sanitizeRow(await row() as Record<string, unknown>))).toEqual(expect.arrayContaining(['messenger_opted_out_at', 'messenger_opted_in_at']));
    });

    it('a STOP elsewhere, also on every channel, changes nothing on Messenger; nor does a Messenger START there', async () => {
      const contact = await newContact(), chat = await newChat(contact);
      await applyInstagramConsent(a.accountId, contact, 'opted_out');
      await applyConsentAllChannels(a.accountId, contact, 'opted_out', 'whatsapp');
      expect(await out(contact)).toEqual([true, true, false]);
      expect(await messengerAutomationAllowed(a.accountId, contact)).toBe(true);
      await applyMessengerStop(a.accountId, contact);
      // Asked for every channel, a Messenger START still stands alone.
      expect(await start(contact, await write(chat, 'START', new Date()), true)).toBe(true);
      expect(await out(contact)).toEqual([true, true, false]);
      await applyMessengerStop(a.accountId, contact);
      await applyConsentAllChannels(a.accountId, contact, 'opted_in', 'instagram');
      expect(await out(contact)).toEqual([false, false, true]);
    });

    it("never touches another workspace's contact", async () => {
      const contact = await newContact(b);
      expect([await applyMessengerStop(a.accountId, contact), await messengerAutomationAllowed(a.accountId, contact)]).toEqual([false, false]);
      expect(await out(contact)).toEqual([false, false, false]);
    });

    it("ends the contact's Messenger flow runs and leaves the others", async () => {
      const contact = await newContact(), chat = await newChat(contact), user = a.users.admin.userId;
      const run = async (scope: string, conversation: string | null) => one(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key)
        VALUES($1,$2,$3,$4,$5,'active','start')`, [a.accountId, await one("INSERT INTO flows(account_id,user_id,name,trigger_type,channel_scope) VALUES($1,$2,'R','manual',$3)", [a.accountId, user, scope]), user, contact, conversation]);
      const mine = await run('messenger', chat), other = await run('whatsapp', null);
      await applyMessengerStop(a.accountId, contact);
      const state = async (id: string) => (await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [id]))[0];
      expect([await state(mine), await state(other)]).toEqual([{ status: 'cancelled', end_reason: 'contact_opted_out' }, { status: 'active', end_reason: null }]);
    });

    it('counts in the order they were sent: a START handled after a later STOP changes nothing, and the other way round', async () => {
      const contact = await newContact(), chat = await newChat(contact);
      const [first, stop, last] = [await write(chat, 'START', ago(60)), await write(chat, 'STOP', ago(30)), await write(chat, 'START', ago(10))];
      const overtaken = (all = false) => stopOvertaken({ accountId: a.accountId, contactId: contact, messageId: stop }, 'messenger', all);
      await noteStop(a.accountId, stop);
      expect(await overtaken()).toBe(false);
      await applyMessengerStop(a.accountId, contact);
      expect([await start(contact, first), (await out(contact))[2]]).toEqual([false, true]);
      expect([await start(contact, last), (await out(contact))[2]]).toEqual([true, false]);
      expect([await overtaken(), await overtaken(true)]).toEqual([true, true]);
      // It opted nobody in on Instagram, so a STOP there would still count.
      expect(await stopOvertaken({ accountId: a.accountId, contactId: contact, messageId: stop }, 'instagram', false)).toBe(false);
      // Somebody opted them out after it: the team, or a flow.
      const other = await newContact(), late = await write(await newChat(other), 'START', ago(10));
      await withTenant(a.context, (tx) => setChannelConsent(tx, a.accountId, other, 'messenger', 'opted_out', 'agent'));
      expect([await start(other, late), (await out(other))[2]]).toEqual([false, true]);
    });

    it('a STOP that still waits is recorded before its chat is cleared, and its time is kept for a START that comes late', async () => {
      const contact = await newContact(), chat = await newChat(contact);
      const [early, stop] = [await write(chat, 'START', ago(60)), await write(chat, 'Stop!', ago(30))];
      const second = await write(await newChat(contact, page2), 'START', ago(45));
      // The job names a contact that was linked away meanwhile; the chat knows its own.
      await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) VALUES('inbound.actions',$1,$2,$3,'failed')", [a.accountId,
        { kind: 'message', channel: 'messenger', contactId: randomUUID(), conversationId: chat, messageId: stop, contentType: 'text', contentText: 'Stop!', interactiveReplyId: null }, `inbound:${stop}`]);
      await requestChatDelete({ accountId: a.accountId, userId: a.users.admin.userId, role: 'owner' }, chat, 'clear');
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>('SELECT id::text AS id, payload FROM jobs WHERE tenant_id=$1 AND type=$2', [a.accountId, CHAT_DELETE_JOB]);
      expect(await runChatDelete(a.accountId, job.payload, job.id)).toBe('cleared');
      expect(await q('SELECT 1 FROM messages WHERE id=ANY($1::uuid[])', [[early, stop]])).toEqual([]);
      expect(await out(contact)).toEqual([false, false, true]);
      expect((await history(contact)).sort()).toEqual(['messenger marketing opted_out keyword', 'messenger marketing opted_out system']);
      expect([await start(contact, second), (await out(contact))[2]]).toEqual([false, true]);
    });

    it('takes only a typed built-in word for a waiting STOP', async () => {
      const contact = await newContact(), chat = await newChat(contact);
      for (const more of [{ contentText: 'please stop' }, { contentText: 'STOP', contentType: 'image' }, { contentText: 'STOP', interactiveReplyId: 'x' }]) {
        const message = await write(chat, more.contentText);
        await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) VALUES('inbound.actions',$1,$2,$3,'failed')", [a.accountId,
          { kind: 'message', channel: 'messenger', contactId: contact, conversationId: chat, messageId: message, contentType: 'text', interactiveReplyId: null, ...more }, `inbound:${message}`]);
        expect(await recordWaitingStops(a.accountId, Prisma.sql`j.payload->>'messageId'=${message}`)).toHaveLength(1);
      }
      expect(await out(contact)).toEqual([false, false, false]);
    });
  });

  describe('one contact after a merge, none after an erasure', () => {
    it.each(['kept', 'merged'])('an opt-out on the %s contact wins, and its time stays', async (side) => {
      const [keep, merged] = [await newContact(), await newContact()], [stopped, started] = side === 'kept' ? [keep, merged] : [merged, keep];
      await q("UPDATE contacts SET messenger_opted_out_at='2027-01-02T00:00:00Z' WHERE id=$1", [stopped]);
      await q("UPDATE contacts SET messenger_opted_in_at='2027-01-03T00:00:00Z' WHERE id=$1", [started]);
      await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'owner' }, keep, merged);
      const [row] = await q('SELECT messenger_opted_out_at AS o, messenger_opted_in_at AS i, opted_out_at AS wa, instagram_opted_out_at AS ig FROM contacts WHERE id=$1', [keep]);
      expect(row).toEqual({ o: new Date('2027-01-02T00:00:00Z'), i: new Date('2027-01-03T00:00:00Z'), wa: null, ig: null });
      expect(await messengerAutomationAllowed(a.accountId, keep)).toBe(false);
      expect(await q('SELECT 1 FROM contacts WHERE id=$1', [merged])).toEqual([]);
      expect(await history(keep)).toContain('messenger marketing opted_out system');
    });

    it('a merge of two contacts without a Messenger choice writes no history', async () => {
      const [keep, merged] = [await newContact(), await newContact()];
      await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'owner' }, keep, merged);
      expect([await out(keep), await history(keep)]).toEqual([[false, false, false], []]);
    });

    it('erasing the contact removes the consent, its history and when the STOP was sent', async () => {
      const contact = await newContact(), stop = await write(await newChat(contact), 'STOP');
      await noteStop(a.accountId, stop);
      await applyMessengerStop(a.accountId, contact);
      expect(await runContactErasure(a.accountId, { contactId: contact, requestedBy: a.users.admin.userId })).toMatchObject({ consentEvents: 1 });
      expect(await q(`SELECT 1 FROM contacts WHERE id=$1 UNION ALL SELECT 1 FROM contact_consent_events WHERE contact_id=$1
        UNION ALL SELECT 1 FROM inbound_action_steps WHERE message_id=$2`, [contact, stop])).toEqual([]);
    });
  });
});
