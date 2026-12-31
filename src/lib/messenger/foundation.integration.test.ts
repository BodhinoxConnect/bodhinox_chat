// v2.3-f piece B on a real PostgreSQL: the Facebook Pages, access per Page, and Messenger identities (link, unlink, merge, erase).
// Nothing here connects a Page, receives a webhook or sends: the rows are written as later pieces will write them.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { dataError } from '@/lib/data/errors';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { findDuplicates } from '@/lib/contacts/duplicates';
import { linkIdentity, listContactIdentities, unlinkIdentity, type IdentityLinkActor } from '@/lib/contacts/identity-link';
import { mergeContacts, previewMerge } from '@/lib/contacts/merge';
import { startFlowById } from '@/lib/flows/engine';
import { withJobScope } from '@/lib/jobs/scope';
import { listMemberChannels, membersWithChannelAccess, setMemberChannels } from '@/lib/inbox/channel-access';
import { assignConversations, resolveConversations } from '@/lib/inbox/conversation-actions';
import { openChatForExport } from '@/lib/inbox/chat-export';
import { countInboxConversations, listInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { createNotification } from '@/lib/inbox/notify';
import { listSavedFilters } from '@/lib/inbox/saved-filters-store';
import { searchInboxMessages } from '@/lib/inbox/search';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { sendApiConversationText } from '@/lib/api/v1/conversation-send';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const admin = randomUUID(), limited = randomUUID(), free = randomUUID(), mate = randomUUID(), ownerB = randomUUID();
const asAdmin: TenantContext & { userId: string } & IdentityLinkActor = { accountId: A, userId: admin, role: 'owner' };
const as = (userId: string): TenantContext => ({ accountId: A, userId, role: 'agent' });
const digits = () => String(Date.now()).slice(-9) + String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
const ON = { MESSENGER_ENABLED: 'true' };
let db: pg.Client;
let number = '', page1 = '', page2 = '', pageB = '';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const one = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id`, args))[0].id;
const code = (work: Promise<unknown>) => work.then(() => null, (error: { code?: string }) => (error.code === 'P2010' ? dataError(error).code : error.code) ?? 'other');
const newPage = (account: string, pageId = digits(), status = 'active') => one(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status)
  VALUES($1,$2,'Shop',CASE WHEN $3='disconnected' THEN NULL ELSE 'enc-token' END,ARRAY['pages_messaging'],$3)`, [account, pageId, status]);
const newContact = (name: string, phone = '', account = A, user = admin) =>
  one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)', [account, user, phone, name]);

/** A Messenger customer as ingest will create it: a contact without a phone, one identity, one chat with a message. */
async function customer(page: string, name = 'Asha', contactId?: string) {
  const contact = contactId ?? await newContact(name);
  const psid = digits();
  const identity = await one(`INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id,display_name)
    VALUES($1,$2,'messenger',$3,$4,$5)`, [A, contact, page, psid, name]);
  const chat = await one(`INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id,last_message_at)
    VALUES($1,$2,$3,'messenger',$4,now())`, [A, admin, contact, page]);
  const message = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hi',$3)",
    [A, chat, `m_${randomUUID()}`]);
  return { contact, identity, chat, message, psid };
}
const contactOf = async (table: 'conversations' | 'contact_channel_identities', id: string) =>
  (await q<{ c: string }>(`SELECT contact_id::text AS c FROM ${table} WHERE id=$1`, [id]))[0]?.c;
const sees = async (userId: string, ids: string[]) => (await listInboxConversations(as(userId), parseListQuery(new URLSearchParams()))).conversations
  .map((row) => row.id).filter((id) => ids.includes(id)).sort();
const assign = (chat: string, userId: string) => withTenant(asAdmin, (tx) => assignConversations(tx, A, [chat], userId));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Messenger foundation on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ n: string }>('SELECT current_database() AS n'))[0].n)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Messenger test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[admin, limited, free, mate, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Messenger A',$2),($3,'Messenger B',$4)", [A, admin, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'agent'),($6,$7,'owner')",
      [A, admin, limited, free, mate, B, ownerB]);
    number = await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,'enc','connected',true)", [A, admin, `pn-${digits()}`]);
    [page1, page2, pageB] = [await newPage(A), await newPage(A), await newPage(B)];
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('nothing here may reach the network'); }));
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[admin, limited, free, mate, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('the Pages', () => {
    it('shows a workspace its own Pages only, never the token, and lets the app role write nothing', async () => {
      const mine = await withTenant(asAdmin, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messenger_pages`);
      expect(mine.map((row) => row.id).sort()).toEqual([page1, page2].sort());
      expect(await code(withTenant(asAdmin, (tx) => tx.$queryRaw`SELECT page_token_enc FROM messenger_pages`))).toBe('42501');
      expect(await code(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE messenger_pages SET page_name='x'`))).toBe('42501');
      expect(await code(withTenant(asAdmin, (tx) => tx.$queryRaw`SELECT * FROM crm_resolve_messenger_page('1')`))).toBe('42501');
      // The worker reads the token, of the workspace it works for only.
      const worker = await withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messenger_pages
        WHERE page_token_enc IS NOT NULL`, getWorkerPrisma());
      expect(worker.map((row) => row.id).sort()).toEqual([page1, page2].sort());
    });

    it('keeps one live workspace per Page and resolves it for the worker; disconnecting frees the Page', async () => {
      const pageId = digits();
      const first = await newPage(A, pageId);
      expect(await code(newPage(B, pageId))).toBe('23505');
      const resolve = () => getWorkerPrisma().$queryRaw<{ a: string; p: string }[]>`SELECT account_id::text AS a, messenger_page_id::text AS p FROM crm_resolve_messenger_page(${pageId})`;
      expect(await resolve()).toEqual([{ a: A, p: first }]);
      // A broken token or permission still resolves, so no message is lost while staff reconnect.
      await q("UPDATE messenger_pages SET status='permission_missing' WHERE id=$1", [first]);
      expect(await resolve()).toEqual([{ a: A, p: first }]);
      const uses = (ending: string | null = null) => getWorkerPrisma().$queryRaw<{ u: string }[]>`SELECT u FROM crm_page_subscription_uses(${pageId}, ${ending}::uuid) u`;
      expect(await uses()).toEqual([{ u: 'messenger' }]);
      expect(await uses(first)).toEqual([]);
      expect(await code(q("UPDATE messenger_pages SET page_token_enc=NULL WHERE id=$1", [first]))).toBe('23514');
      await q("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL, disconnected_at=now() WHERE id=$1", [first]);
      expect(await resolve()).toEqual([]);
      const second = await newPage(B, pageId);
      expect(await resolve()).toEqual([{ a: B, p: second }]);
      await q('DELETE FROM messenger_pages WHERE id = ANY($1::uuid[])', [[first, second]]);
    });

    it("refuses another workspace's Page on a chat, an identity and a grant, and a Messenger row without its Page", async () => {
      const contact = await newContact('Foreign');
      const chat = (page: string | null, channel = 'messenger') => code(q('INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id) VALUES($1,$2,$3,$4,$5)', [A, admin, contact, channel, page]));
      expect(await chat(pageB)).toBe('23503');
      expect(await chat(null)).toBe('23514');
      expect(await chat(page1, 'whatsapp')).toBe('23514');
      const identity = (page: string | null, channel = 'messenger') => code(q('INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id) VALUES($1,$2,$3,$4,$5)', [A, contact, channel, page, digits()]));
      expect(await identity(pageB)).toBe('23503');
      expect(await identity(null)).toBe('23514');
      expect(await identity(page1, 'instagram')).toBe('23514');
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, mate]);
      expect(await code(q('INSERT INTO member_channel_grants(account_id,user_id,messenger_page_id) VALUES($1,$2,$3)', [A, mate, pageB]))).toBe('23503');
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [A, mate]);
      // The same Page-scoped id is one identity per Page, and a contact has one chat per Page.
      const c = await customer(page1);
      expect(await code(q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id) VALUES($1,$2,'messenger',$3,$4)", [A, contact, page1, c.psid]))).toBe('23505');
      expect(await code(q("INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id) VALUES($1,$2,$3,'messenger',$4)", [A, admin, c.contact, page1]))).toBe('23505');
    });
  });

  describe('access per Page', () => {
    it('a limited member sees no Messenger chat until a Page is ticked, then only that Page; the assignment follows', async () => {
      const [first, second] = [await customer(page1), await customer(page2)];
      const ids = [first.chat, second.chat].sort();
      expect(await sees(free, ids)).toEqual(ids);
      await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [] }, ON);
      expect(await sees(limited, ids)).toEqual([]);
      expect(await assign(first.chat, limited)).toEqual([]);

      // Another workspace's Page is dropped.
      expect(await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [], messenger: [page1, pageB] }, ON))
        .toEqual({ whatsapp: [number], instagram: [], messenger: [page1] });
      expect(await sees(limited, ids)).toEqual([first.chat]);
      const may = (page: string) => withTenant(asAdmin, (tx) => membersWithChannelAccess(tx, A, [limited, free], { channel: 'messenger', messenger_page_id: page }));
      expect([...await may(page1)].sort()).toEqual([limited, free].sort());
      expect([...await may(page2)]).toEqual([free]);
      expect(await assign(first.chat, limited)).toEqual([first.chat]);
      expect(await assign(second.chat, limited)).toEqual([]);
      // The trigger refuses it whatever writes the row.
      expect(await code(q('UPDATE conversations SET assigned_agent_id=$1 WHERE id=$2', [limited, second.chat]))).toBe('42501');
      // A write goes through the same rule.
      expect(await withTenant(as(limited), (tx) => resolveConversations(tx, A, [second.chat]))).toEqual([]);
    });

    it('a limited member without the Page does not find the chat in counts, search, export, notifications or a shared view', async () => {
      vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', 'true');
      vi.stubEnv('MESSENGER_ENABLED', 'true');
      const shared = await one("INSERT INTO saved_filters(account_id,user_id,name,filters,shared) VALUES($1,$2,'Messenger chats',$3,true)", [A, admin, { channel: 'messenger' }]);
      const { chat, message } = await customer(page2);
      const word = `zebra${digits()}`;
      await q('UPDATE messages SET content_text=$1 WHERE id=$2', [word, message]);
      const query = parseListQuery(new URLSearchParams(), { messenger: true });
      const look = async (userId: string) => {
        const me = as(userId), inTenant = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant(me, work);
        return {
          listed: (await listInboxConversations(me, query)).conversations.some((row) => row.id === chat),
          counted: (await countInboxConversations(me, query)).channels.messenger! > 0,
          found: (await inTenant((tx) => searchInboxMessages(tx, { accountId: A, userId, role: 'agent' }, { query: word, filters: {}, limit: 5 }))).results.length,
          exported: await code(inTenant((tx) => openChatForExport(tx, me, chat))),
          view: (await listSavedFilters(me)).some((view) => view.id === shared),
        };
      };
      await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [], messenger: [] }, ON);
      expect(await look(limited)).toEqual({ listed: false, counted: false, found: 0, exported: 'not_found', view: false });
      expect(await look(free)).toEqual({ listed: true, counted: true, found: 1, exported: null, view: true });
      expect((await withTenant(asAdmin, (tx) => createNotification(tx, { accountId: A, userIds: [limited, free], event: 'mention', title: 'Mentioned',
        conversationId: chat, dedupeKey: `messenger-page:${chat}` }))).inApp).toEqual([free]);
      // Positive control: with the Page ticked it is all there.
      await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [], messenger: [page2] }, ON);
      expect(await look(limited)).toEqual({ listed: true, counted: true, found: 1, exported: null, view: true });
      vi.unstubAllEnvs();
    });

    it('the switch off, or a body without Pages, neither shows nor loses the stored Pages', async () => {
      const lists = async (env: Record<string, string>) => (await withTenant(asAdmin, (tx) => listMemberChannels(tx, A, env))).get(limited);
      await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [], messenger: [page1] }, ON);
      expect(await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [], instagram: [], messenger: [page2] }, {})).toEqual({ whatsapp: [], instagram: [] });
      expect(await lists({})).toEqual({ whatsapp: [], instagram: [] });
      expect(await lists(ON)).toEqual({ whatsapp: [], instagram: [], messenger: [page1] });
      expect(await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [] }, ON)).toEqual({ whatsapp: [number], instagram: [], messenger: [page1] });
      expect(await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [number], instagram: [], messenger: [] }, ON)).toEqual({ whatsapp: [number], instagram: [], messenger: [] });
    });

    it('combines with "assigned or team", "assigned", team leads and a custom role without chats', async () => {
      const [mates, open, other] = [await customer(page1), await customer(page1), await customer(page2)];
      const ids = [mates.chat, open.chat, other.chat].sort();
      await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [], instagram: [], messenger: [page1] }, ON);
      await q('UPDATE conversations SET assigned_agent_id=$1 WHERE id = ANY($2::uuid[])', [mate, [mates.chat, other.chat]]);
      const visibility = (value: string) => q('INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility', [A, value]);
      const team = await one("INSERT INTO teams(account_id,name) VALUES($1,'Support')", [A]);
      await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$2,$4)', [A, team, limited, mate]);
      await visibility('assigned_or_team');
      expect(await sees(limited, ids)).toEqual([mates.chat, open.chat].sort());
      await visibility('assigned');
      expect(await sees(limited, ids)).toEqual([open.chat]);
      await q('UPDATE team_members SET is_lead=true WHERE team_id=$1 AND user_id=$2', [team, limited]);
      expect(await sees(limited, ids)).toEqual([mates.chat, open.chat].sort());
      await visibility('all');
      const role = await one("INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,'No chats','agent','{\"chats\":\"none\"}'::jsonb)", [A]);
      await q('UPDATE account_memberships SET custom_role_id=$1 WHERE account_id=$2 AND user_id=$3', [role, A, limited]);
      expect(await sees(limited, ids)).toEqual([]);
      expect(await code(q('UPDATE conversations SET assigned_agent_id=$1 WHERE id=$2', [limited, open.chat]))).toBe('42501');
      await q('UPDATE account_memberships SET custom_role_id=NULL WHERE account_id=$1 AND user_id=$2', [A, limited]);
    });

    it('a Page that is deleted takes its grant with it: the member has no Page, not every Page', async () => {
      const gone = await newPage(A);
      await setMemberChannels(asAdmin, limited, { mode: 'selected', whatsapp: [], instagram: [], messenger: [gone] }, ON);
      await q('DELETE FROM messenger_pages WHERE id=$1', [gone]);
      const c = await customer(page1);
      expect(await sees(limited, [c.chat])).toEqual([]);
    });
  });

  describe('identities', () => {
    it('links a Messenger person to another contact with the chat, and back', async () => {
      const c = await customer(page1, 'Ravi');
      const target = await newContact('Ravi K', `9197${digits().slice(0, 8)}`);
      await linkIdentity(asAdmin, { contactId: c.contact, identityId: c.identity, targetContactId: target });
      expect([await contactOf('contact_channel_identities', c.identity), await contactOf('conversations', c.chat)]).toEqual([target, target]);
      expect(await listContactIdentities(asAdmin, target)).toMatchObject([{ id: c.identity, channel: 'messenger', messengerPageId: page1, instagramAccountId: null, canUnlink: true }]);
      expect(await unlinkIdentity(asAdmin, { contactId: target, identityId: c.identity })).toMatchObject({ contactId: c.contact });
      expect([await contactOf('contact_channel_identities', c.identity), await contactOf('conversations', c.chat)]).toEqual([c.contact, c.contact]);
    });

    it('takes no STOP on Instagram along: neither linked nor undone', async () => {
      const stopped = async (id: string) => (await q('SELECT instagram_opted_out_at IS NOT NULL AS stopped FROM contacts WHERE id=$1', [id]))[0].stopped;
      const c = await customer(page1);
      const target = await newContact('Target');
      await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [c.contact]);
      await linkIdentity(asAdmin, { contactId: c.contact, identityId: c.identity, targetContactId: target });
      expect([await stopped(c.contact), await stopped(target)]).toEqual([true, false]);
      await q('UPDATE contacts SET instagram_opted_out_at=CASE WHEN id=$1 THEN now() END WHERE id=ANY($2::uuid[])', [target, [target, c.contact]]);
      await unlinkIdentity(asAdmin, { contactId: target, identityId: c.identity });
      expect([await stopped(c.contact), await stopped(target)]).toEqual([false, true]);
    });

    it('refuses a link to a contact that is already on that Page; another Page is fine and moves only its own chat', async () => {
      const [x, same, other] = [await customer(page1), await customer(page1), await customer(page2)];
      expect(await code(linkIdentity(asAdmin, { contactId: x.contact, identityId: x.identity, targetContactId: same.contact }))).toBe('identity_conflict');
      expect(await contactOf('conversations', x.chat)).toBe(x.contact);
      await linkIdentity(asAdmin, { contactId: x.contact, identityId: x.identity, targetContactId: other.contact });
      expect(await contactOf('conversations', x.chat)).toBe(other.contact);
      // Both Pages on one contact now: moving one leaves the other's chat.
      const next = await newContact('Next');
      await linkIdentity(asAdmin, { contactId: other.contact, identityId: x.identity, targetContactId: next });
      expect([await contactOf('conversations', x.chat), await contactOf('conversations', other.chat)]).toEqual([next, other.contact]);
      expect(await code(linkIdentity({ accountId: B, userId: ownerB, role: 'owner' }, { contactId: next, identityId: x.identity, targetContactId: other.contact }))).toBe('not_found');
    });

    it('refuses to merge two contacts that both have a chat, or an identity, on the same Page; others merge with their chats', async () => {
      const [a, b, c] = [await customer(page1), await customer(page1), await customer(page2)];
      expect(await code(previewMerge(asAdmin, a.contact, b.contact))).toBe('identity_conflict');
      expect(await code(mergeContacts(asAdmin, a.contact, b.contact))).toBe('identity_conflict');
      expect(await contactOf('conversations', b.chat)).toBe(b.contact);
      // Also when one side only has the identity left.
      await q('DELETE FROM conversations WHERE id=$1', [b.chat]);
      expect(await code(mergeContacts(asAdmin, a.contact, b.contact))).toBe('identity_conflict');
      await mergeContacts(asAdmin, a.contact, c.contact);
      expect([await contactOf('conversations', c.chat), await contactOf('contact_channel_identities', c.identity)]).toEqual([a.contact, a.contact]);
      expect(await q('SELECT 1 FROM contacts WHERE id=$1', [c.contact])).toEqual([]);
    });

    it('offers a Messenger person as a possible duplicate by name, without calling them an Instagram contact', async () => {
      const name = `Dup ${digits()}`;
      const c = await customer(page1, name);
      const phone = await newContact(name, `9196${digits().slice(0, 8)}`);
      const pairs = (await findDuplicates(asAdmin, { limit: 50 })).pairs.filter((pair) => pair.contacts.some((row) => row.id === c.contact));
      expect(pairs).toHaveLength(1);
      expect(pairs[0].contacts.map((row) => [row.id, row.instagram]).sort()).toEqual([[c.contact, false], [phone, false]].sort());
    });

    it('erasing the contact removes the identity, the chat and its messages, and keeps the Page', async () => {
      const [c, stays] = [await customer(page1), await customer(page1)];
      expect(await runContactErasure(A, { contactId: c.contact, requestedBy: admin })).not.toBeNull();
      const left = await q(`SELECT 1 FROM contacts WHERE id=$1 UNION ALL SELECT 1 FROM contact_channel_identities WHERE id=$2 OR external_id=$3
        UNION ALL SELECT 1 FROM conversations WHERE id=$4 UNION ALL SELECT 1 FROM messages WHERE id=$5`, [c.contact, c.identity, c.psid, c.chat, c.message]);
      expect(left).toEqual([]);
      expect(await contactOf('conversations', stays.chat)).toBe(stays.contact);
      expect(await q('SELECT 1 FROM messenger_pages WHERE id=$1', [page1])).toHaveLength(1);
    });
  });

  it('the worker role writes an identity and its chat, as ingest will, and only in its own workspace', async () => {
    const contact = await newContact('Worker made');
    const write = (account: string, page: string) => withTenant({ accountId: account, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id)
        VALUES(${A}::uuid,${contact}::uuid,'messenger',${page}::uuid,${digits()})`;
      await tx.$executeRaw`INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id)
        VALUES(${A}::uuid,${admin}::uuid,${contact}::uuid,'messenger',${page}::uuid)`;
    }, getWorkerPrisma());
    expect(await code(write(B, page1))).toBe('42501');
    await write(A, page1);
    expect(await q('SELECT channel, messenger_page_id::text AS page, whatsapp_config_id FROM conversations WHERE contact_id=$1', [contact]))
      .toEqual([{ channel: 'messenger', page: page1, whatsapp_config_id: null }]);
  });

  it('never treats a Messenger chat as WhatsApp: no flow starts, the public API refuses, the inbound job runs nothing', async () => {
    const c = await customer(page1);
    const flow = await one("INSERT INTO flows(account_id,user_id,name,status,trigger_type,entry_node_id,channel_scope) VALUES($1,$2,'Any','active','keyword','start','any')", [A, admin]);
    expect(await withJobScope({ accountId: A, role: 'owner' }, () => startFlowById({ accountId: A, userId: admin, contactId: c.contact,
      conversationId: c.chat, flowId: flow, entryLimit: false, message: { kind: 'text', text: 'hi', meta_message_id: `m_${randomUUID()}` } }))).toEqual({ outcome: 'unavailable' });
    expect(await sendApiConversationText({ db: createAdminClient({ accountId: A, role: 'owner' }), accountId: A, keyId: randomUUID(), conversationId: c.chat, text: 'hi', idempotencyKey: null }))
      .toMatchObject({ ok: false, code: 'channel_not_supported', status: 409 });
    await processInboundActions({ kind: 'message', accountId: A, userId: admin, contactId: c.contact, conversationId: c.chat, messageId: c.message,
      metaMessageId: `m_${randomUUID()}`, contentType: 'text', contentText: 'STOP', interactiveReplyId: null, isFirstInboundMessage: true,
      wasConversationCreated: true, wasContactCreated: true } as unknown as Parameters<typeof processInboundActions>[0]);
    const [state] = await q(`SELECT c.assigned_agent_id, ct.opted_out_at, (SELECT count(*)::int FROM messages m WHERE m.conversation_id=c.id) AS messages,
      (SELECT count(*)::int FROM flow_runs r WHERE r.conversation_id=c.id) AS runs, (SELECT count(*)::int FROM outbound_intents o WHERE o.account_id=c.account_id) AS intents
      FROM conversations c JOIN contacts ct ON ct.id=c.contact_id WHERE c.id=$1`, [c.chat]);
    expect(state).toEqual({ assigned_agent_id: null, opted_out_at: null, messages: 1, runs: 0, intents: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
