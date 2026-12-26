// A03, 195 and 207, on PostgreSQL: people, notes and tickets of the inbox search, and the open chats of each member.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import type { CustomRole } from '@/lib/auth/custom-roles';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { searchInboxRecords, type RecordSearchContext } from './record-search';
import { openCounts } from './routing';
import { SNIPPET_END, SNIPPET_START } from './search-snippet';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();

describe.skipIf(!databases)('[TEN-01] record search and open counts (A03) on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let A = '', number2 = '';
  let users: Record<'owner' | 'admin' | 'agent' | 'viewer', FixtureUser>;
  const seed = String(Date.now()).slice(-6);
  const q = async <T>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
  const id = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id`, values))[0].id;

  let phones = 0;
  /** A contact with one chat, given to `assignee`; `account` and its owner default to workspace A. */
  const chat = async (name: string | null, over: { assignee?: string; at?: string; config?: string; email?: string; wa?: string; b?: boolean; contact?: string } = {}) => {
    const [account, user] = over.b ? [pair.b.accountId, pair.b.users.owner.userId] : [A, users.owner.userId];
    const phone = `+9198${seed}${String(phones += 1).padStart(2, '0')}`;
    const contact = over.contact ?? await id('INSERT INTO contacts(account_id,user_id,phone,name,email,wa_username) VALUES($1,$2,$3,$4,$5,$6)',
      [account, user, phone, name, over.email ?? null, over.wa ?? null]);
    const conversation = await id(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,assigned_agent_id,last_message_at)
      VALUES($1,$2,$3,$4,'open',$5,$6)`, [account, user, contact, over.config ?? (over.b ? pair.b : pair.a).whatsappConfigId, over.assignee ?? null, over.at ?? '2026-12-01T10:00:00Z']);
    return { contact, conversation, phone };
  };
  const note = (conversation: string, body: string, deleted = false) => id(
    'INSERT INTO conversation_notes(account_id,conversation_id,author_id,body,deleted_at) SELECT account_id,id,user_id,$2,$3 FROM conversations WHERE id=$1',
    [conversation, body, deleted ? new Date() : null]).catch(() => { throw new Error('note'); });
  const contactNote = (contact: string, text: string) => id(
    'INSERT INTO contact_notes(account_id,contact_id,user_id,note_text) SELECT account_id,id,user_id,$2 FROM contacts WHERE id=$1', [contact, text]);
  let tickets = 100;
  const ticket = async (conversation: string | null, contact: string, subject: string, number = (tickets += 1)) => id(
    'INSERT INTO tickets(account_id,number,subject,contact_id,conversation_id,created_by) SELECT account_id,$2,$3,id,$4,user_id FROM contacts WHERE id=$1',
    [contact, number, subject, conversation]);

  const search = (user: FixtureUser, query: string, customRole?: CustomRole) => {
    const ctx = { ...user.context, customRole } as RecordSearchContext;
    return withTenant(user.context, (tx) => searchInboxRecords(tx, ctx, query));
  };
  const people = async (user: FixtureUser, query: string) => (await search(user, query)).people.map((hit) => hit.contact_id);
  const visibility = (value: 'all' | 'assigned_or_team') => q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
    ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [A, value]);
  const mask = (user: FixtureUser, on: boolean) => q('UPDATE account_memberships SET mask_phone_numbers=$3 WHERE account_id=$1 AND user_id=$2', [A, user.userId, on]);
  const get = async (user: FixtureUser, path: 'search/records' | 'open-counts', query = '') => {
    const { GET } = path === 'open-counts' ? await import('@/app/api/inbox/open-counts/route') : await import('@/app/api/inbox/search/records/route');
    const res = await callRoute(GET as (request: Request) => Promise<Response>, await signedRequest(user, 'GET', `/api/inbox/${path}${query}`));
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'records' });
    A = pair.a.accountId;
    users = pair.a.users;
    number2 = await id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token) VALUES($1,$2,$3,'not-used')", [A, users.owner.userId, `pn-rec-${seed}`]);
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', 'true');
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('finds people by name, email, number and usernames, and opens their newest chat', async () => {
    const asha = await chat('Asha Verma', { email: 'asha@shop.example', wa: 'asha.wa', at: '2026-12-01T10:00:00Z' });
    const newer = await chat(null, { contact: asha.contact, config: number2, at: '2026-12-02T10:00:00Z' });
    const account = await id("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,'shop','not-used',$3)",
      [A, `9${seed}`, users.owner.userId]);
    await id("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id,username) VALUES($1,$2,'instagram',$3,$4,'asha_insta')",
      [A, asha.contact, account, `8${seed}`]);
    expect((await search(users.viewer, 'asha verma')).people).toEqual([{ contact_id: asha.contact, conversation_id: newer.conversation, channel: 'whatsapp',
      contact_name: 'Asha Verma', phone: asha.phone, email: 'asha@shop.example', username: 'asha_insta' }]);
    for (const query of ['ASHA@shop', '@asha_insta', 'asha.wa', asha.phone.slice(3)]) expect(await people(users.agent, query), query).toEqual([asha.contact]);

    // Masked: by name only, and nothing that would name the person elsewhere.
    await mask(users.agent, true);
    for (const query of ['asha@shop', 'asha_insta', 'asha.wa', asha.phone, asha.phone.slice(-4)]) expect(await people(users.agent, query), query).toEqual([]);
    const [hit] = (await search(users.agent, 'asha')).people;
    expect(hit).toMatchObject({ contact_id: asha.contact, email: null, username: null });
    expect(hit.phone).toContain('•');
    // A contact without a name is shown by number: masked too.
    const nameless = await chat(null);
    await note(nameless.conversation, 'mango delivery');
    expect((await search(users.agent, 'mango')).notes[0].contact_name).toContain('•');
    await mask(users.agent, false);
    expect((await search(users.agent, 'mango')).notes[0].contact_name).toBe(nameless.phone);
  });

  it('finds notes of chats and contacts, never a deleted one, at most five', async () => {
    const ravi = await chat('Ravi');
    const own = await note(ravi.conversation, 'Wants the papaya discount');
    await note(ravi.conversation, 'papaya, removed', true);
    const about = await contactNote(ravi.contact, 'Allergic to PAPAYA');
    const { notes } = await search(users.viewer, 'papaya');
    expect(notes.map((hit) => [hit.note_id, hit.kind, hit.conversation_id, hit.contact_name]).sort()).toEqual(
      [[own, 'chat', ravi.conversation, 'Ravi'], [about, 'contact', ravi.conversation, 'Ravi']].sort());
    expect(notes.find((hit) => hit.note_id === about)?.snippet).toBe(`Allergic to ${SNIPPET_START}PAPAYA${SNIPPET_END}`);
    for (let i = 0; i < 4; i += 1) { await note(ravi.conversation, `papaya ${i}`); await contactNote(ravi.contact, `papaya ${i}`); }
    expect((await search(users.viewer, 'papaya')).notes).toHaveLength(5);
    // A contact without any chat opens nothing.
    const alone = await id("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'+15550001','Guava Alone')", [A, users.owner.userId]);
    await contactNote(alone, 'guava');
    expect(await search(users.owner, 'guava')).toEqual({ people: [], notes: [], tickets: [] });
  });

  it('finds tickets by number and subject while customer tickets are on', async () => {
    const tara = await chat('Tara');
    const [byText, byNumber] = [await ticket(tara.conversation, tara.contact, 'Broken kettle 4711'), await ticket(tara.conversation, tara.contact, 'Late', 4711)];
    await ticket(null, tara.contact, 'Kettle of a deleted chat');
    expect((await search(users.viewer, 'kettle')).tickets).toEqual([{ ticket_id: byText, number: expect.any(Number), subject: 'Broken kettle 4711',
      status: 'open', conversation_id: tara.conversation, contact_name: 'Tara' }]);
    expect((await search(users.viewer, '4711')).tickets.map((hit) => hit.ticket_id)).toEqual([byNumber, byText]);
    expect((await search(users.viewer, '#4711')).tickets.map((hit) => hit.ticket_id)).toEqual([byNumber]);
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    expect((await search(users.owner, 'kettle')).tickets).toEqual([]);
  });

  it('treats %, _ and \\ as plain text', async () => {
    const plain = await chat('Percent 50% off_now a\\b');
    await chat('Percent 500 offxnow ab');
    for (const query of ['50% off', 'off_now', 'a\\b']) expect(await people(users.owner, query), query).toEqual([plain.contact]);
    const wanted = await note(plain.conversation, 'code 7_7%');
    await note(plain.conversation, 'code 7x7y');
    expect((await search(users.owner, '7_7%')).notes.map((hit) => hit.note_id)).toEqual([wanted]);
  });

  it('gives a restricted agent only hits of chats they may see', async () => {
    const mine = await chat('Lychee Mine', { assignee: users.agent.userId });
    const theirs = await chat('Lychee Theirs', { assignee: users.admin.userId, at: '2026-12-05T10:00:00Z' });
    // The same contact has a newer chat the agent may not see: the hit opens the one they may.
    await chat(null, { contact: mine.contact, config: number2, assignee: users.admin.userId, at: '2026-12-06T10:00:00Z' });
    for (const each of [mine, theirs]) {
      await note(each.conversation, 'lychee chat');
      await contactNote(each.contact, 'lychee contact');
      await ticket(each.conversation, each.contact, 'lychee ticket');
    }
    const chats = async (user: FixtureUser) => {
      const found = await search(user, 'lychee');
      return [found.people, found.notes, found.tickets].map((hits) => [...new Set(hits.map((hit) => hit.conversation_id))]);
    };
    expect((await search(users.agent, 'lychee')).people).toHaveLength(2);
    await visibility('assigned_or_team');
    try {
      for (const found of await chats(users.agent)) expect(found).toEqual([mine.conversation]);
      for (const found of await chats(users.viewer)) expect(found).toEqual([]);
      expect((await search(users.admin, 'lychee')).people).toHaveLength(2);
    } finally {
      await visibility('all');
    }
  });

  it('gives a member limited to one number only hits of that number', async () => {
    const [first, second] = [await chat('Plum One'), await chat('Plum Two', { config: number2 })];
    for (const each of [first, second]) {
      await note(each.conversation, 'plum chat');
      await contactNote(each.contact, 'plum contact');
      await ticket(each.conversation, each.contact, 'plum ticket');
    }
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, users.agent.userId]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, users.agent.userId, number2]);
    try {
      const found = await search(users.agent, 'plum');
      expect([found.people, found.notes, found.tickets].map((hits) => [hits.length, ...new Set(hits.map((hit) => hit.conversation_id))]))
        .toEqual([[1, second.conversation], [2, second.conversation], [1, second.conversation]]);
    } finally {
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [A, users.agent.userId]);
      await q('DELETE FROM member_channel_grants WHERE account_id=$1 AND user_id=$2', [A, users.agent.userId]);
    }
  });

  it('keeps tickets and contact notes from a custom role without those parts of the app', async () => {
    const kiwi = await chat('Kiwi');
    await note(kiwi.conversation, 'kiwi chat');
    await contactNote(kiwi.contact, 'kiwi contact');
    await ticket(kiwi.conversation, kiwi.contact, 'kiwi ticket');
    const custom = (access: CustomRole['access']): CustomRole => ({ id: randomUUID(), name: 'Desk', baseRole: 'agent', restricted: [], access });
    const kinds = async (access: CustomRole['access']) => {
      const found = await search(users.agent, 'kiwi', custom(access));
      return { notes: found.notes.map((hit) => hit.kind).sort(), tickets: found.tickets.length };
    };
    expect(await kinds({ chats: 'agent', contacts: 'none', tasks: 'none' })).toEqual({ notes: ['chat'], tickets: 0 });
    expect(await kinds({ chats: 'agent', contacts: 'viewer', tasks: 'viewer' })).toEqual({ notes: ['chat', 'contact'], tickets: 1 });
  });

  it('never finds anything of another workspace', async () => {
    const other = await chat('Durian Other', { b: true });
    await note(other.conversation, 'durian');
    await contactNote(other.contact, 'durian');
    await ticket(other.conversation, other.contact, 'durian');
    expect(await search(users.owner, 'durian')).toEqual({ people: [], notes: [], tickets: [] });
    expect((await search(pair.b.users.owner, 'durian')).people).toHaveLength(1);
  });

  it('answers through the route: switch, bad input, time and rate limit, without logging the text', async () => {
    const log = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')].map((spy) => spy.mockImplementation(() => {}));
    const fig = await chat('Fig');
    expect(await get(users.viewer, 'search/records', '?q=fig')).toMatchObject({ status: 200, body: { people: [{ contact_id: fig.contact }], notes: [], tickets: [] } });
    for (const query of ['', '?q=', '?q=%25', `?q=${'x'.repeat(201)}`])
      expect(await get(users.owner, 'search/records', query), query.slice(0, 9)).toEqual({ status: 400, body: { error: 'invalid_request', code: 'invalid_request' } });

    // Something else holds the notes: the search gives up instead of waiting.
    const lock = await fixtureOwnerPool().connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE conversation_notes IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      expect(await get(users.owner, 'search/records', '?q=secretfruit')).toEqual({ status: 503, body: { error: 'timeout', code: 'timeout' } });
      expect(Date.now() - started).toBeLessThan(9_000);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    let last = 200, asked = 0;
    for (; last === 200 && asked < 40; asked += 1) last = (await get(users.admin, 'search/records', '?q=secretfruit')).status;
    expect([last, asked]).toEqual([429, 31]);

    vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', '');
    for (const path of ['search/records', 'open-counts'] as const)
      expect(await get(users.owner, path, '?q=fig')).toEqual({ status: 404, body: { error: 'not_found', code: 'not_found' } });
    expect(JSON.stringify(log.map((spy) => spy.mock.calls))).not.toContain('secretfruit');
    log.forEach((spy) => spy.mockRestore());
  });

  it('counts the open chats of every member as automatic assignment does', async () => {
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    const viewer = users.viewer.userId;
    const [open, pending, closed, spam] = [await chat('C1', { assignee: viewer }), await chat('C2', { assignee: viewer }),
      await chat('C3', { assignee: viewer }), await chat('C4', { assignee: viewer })];
    await q("UPDATE conversations SET status='pending' WHERE id=$1", [pending.conversation]);
    await q("UPDATE conversations SET status='closed' WHERE id=$1", [closed.conversation]);
    await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id=$1", [spam.conversation]);
    await q('UPDATE account_memberships SET max_open_conversations=20 WHERE account_id=$1 AND user_id=$2', [A, viewer]);
    await visibility('assigned_or_team');
    try {
      const { status, body } = await get(users.agent, 'open-counts');
      expect(status).toBe(200);
      const ids = Object.values(users).map((user) => user.userId);
      const counted = await withTenant(users.owner.context, (tx) => openCounts(tx, A, ids));
      expect(body).toEqual({ members: [...ids].sort().map((user_id) => ({ user_id, open: counted.get(user_id), limit: user_id === viewer ? 20 : null })) });
      // Also for a restricted agent, who cannot see these chats.
      expect(body.members.find((member: { user_id: string }) => member.user_id === viewer).open).toBe(2);
      expect(JSON.stringify(body)).not.toContain(open.conversation);
      expect((await get(users.viewer, 'open-counts')).status).toBe(403);
    } finally {
      await visibility('all');
    }
  });
});
