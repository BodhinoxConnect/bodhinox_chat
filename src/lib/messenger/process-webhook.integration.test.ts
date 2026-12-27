// Receiving Messenger messages (v2.3-f) on a real PostgreSQL: the signed webhook route, its receipt and job, the message with its
// contact and chat, and what the inbound job starts. Meta is a stubbed fetch that knows profile names only.
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/meta/page-webhook/route';
import { linkIdentity } from '@/lib/contacts/identity-link';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { JobHeldError, type Job } from '@/lib/jobs/queue';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';

/** The database refuses this text the first time, as a lost connection would. */
const breaks = vi.hoisted(() => ({ text: '' }));
vi.mock('@/lib/whatsapp/ingest', async (original) => {
  const actual = await original<typeof import('@/lib/whatsapp/ingest')>();
  return { ...actual, ingestInboundMessageTx: async (...args: Parameters<typeof actual.ingestInboundMessageTx>) => {
    if (breaks.text && args[1].contentText === breaks.text) { breaks.text = ''; throw new Error('connection lost'); }
    return actual.ingestInboundMessageTx(...args);
  } };
});

const APP = '1659296118988721', SECRET = 'test-only-secret';
const digits = () => String(randomInt(1e11, 9e11));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const meta = { profile: {} as unknown, status: 200, calls: [] as string[] };

describe.skipIf(!fixtureDatabaseUrls())('receiving Messenger messages on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture;
  /** Facebook's Page id and our row of it, new for each test, and a sender. */
  let page: string, row: string, psid: string;
  let logs: ReturnType<typeof vi.spyOn>[];
  const receipts: string[] = [];
  const sql = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) => (await fixtureOwnerPool().query(text, args)).rows as T[];
  const newPage = async (t: TenantFixture, pageId = digits(), status = 'active') => (await sql<{ id: string }>(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status,connected_by_user_id)
    VALUES($1,$2,'Shop',$3,ARRAY['pages_messaging'],$4,$5) RETURNING id::text AS id`, [t.accountId, pageId, encrypt('EAAG-test-only'), status, t.users.admin.userId]))[0].id;
  const text = (words: string, more: Record<string, unknown> = {}) => ({ mid: `m_${randomUUID()}`, text: words, ...more });
  const from = (message: Record<string, unknown>, sender = psid) => ({ sender: { id: sender }, recipient: { id: page }, timestamp: Date.now() - 1000, message });
  const echo = (message: Record<string, unknown>, to = psid) => ({ sender: { id: page }, recipient: { id: to }, timestamp: Date.now(), message: { is_echo: true, ...message } });

  /** Meta's delivery through the real route; returns the receipts made for it. */
  const deliver = async (...messaging: unknown[]) => {
    const raw = JSON.stringify({ object: 'page', entry: [{ id: page, time: 1_800_000_000_000, messaging }] });
    const before = new Set((await waiting()).map((r) => r.id));
    const response = await POST(new Request('http://localhost/api/meta/page-webhook', { method: 'POST', body: raw,
      headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` } }));
    expect(response.status).toBe(200);
    const made = (await waiting()).map((r) => r.id).filter((id) => !before.has(id));
    receipts.push(...made);
    return made;
  };
  const waiting = () => sql<{ id: string }>("SELECT id::text AS id FROM webhook_receipts WHERE provider='meta_messenger' AND dedupe_key LIKE $1", [`%:${page}`]);
  const work = (type: string, payload: Record<string, unknown>, tenant: string | null = null) =>
    handleJob({ id: randomUUID(), type, tenant_id: tenant, payload, attempts: 1, max_attempts: 8, lease_token: randomUUID() } as Job);
  const process = (receiptId: string) => work('messenger.webhook', { receiptId });
  const receive = async (...messaging: unknown[]) => { for (const id of await deliver(...messaging)) await process(id); };
  /** The jobs of this type that a message queued, run as the worker does. */
  const queued = (type: string, tenant = a) => sql<{ id: string; payload: Record<string, unknown>; dedupe_key: string }>('SELECT id::text AS id, payload, dedupe_key FROM jobs WHERE type=$1 AND tenant_id=$2 ORDER BY created_at, id', [type, tenant.accountId]);
  const runActions = async () => { for (const job of await queued('inbound.actions')) await work('inbound.actions', job.payload, a.accountId); };
  const receipt = async (id: string) => (await sql<{ status: string; payload: Record<string, unknown> }>('SELECT status, payload FROM webhook_receipts WHERE id=$1', [id]))[0];
  const people = (sender = psid) => sql<{ id: string; contact_id: string; account: string; name: string | null; phone: string; display_name: string | null }>(
    `SELECT i.id::text AS id, i.contact_id::text AS contact_id, i.account_id::text AS account, c.name, c.phone, i.display_name
     FROM contact_channel_identities i JOIN contacts c ON c.id=i.contact_id WHERE i.channel='messenger' AND i.external_id=$1`, [sender]);
  const chats = (contactId: string) => sql<{ id: string; status: string; unread_count: number; last_message_text: string; assigned_agent_id: string | null }>(
    "SELECT id::text AS id, status, unread_count, last_message_text, assigned_agent_id::text AS assigned_agent_id FROM conversations WHERE contact_id=$1 AND channel='messenger' AND messenger_page_id=$2", [contactId, row]);
  const messages = (chatId: string) => sql<{ id: string; message_id: string; sender_type: string; content_type: string; content_text: string | null; media_url: string | null; reply_to_message_id: string | null; interactive_payload: unknown }>(
    'SELECT * FROM messages WHERE conversation_id=$1 ORDER BY arrival_sequence', [chatId]);
  const only = async (sender = psid) => {
    const [person] = await people(sender);
    return { person, chat: (await chats(person.contact_id))[0] };
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'messenger-receive' });
    a = pair.a;
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
  }, 120_000);
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', META_APP_ID: APP, META_APP_SECRET_PRIMARY: SECRET, META_APP_SECRET: SECRET, META_ADS_ENABLED: '' })) vi.stubEnv(key, value);
    Object.assign(meta, { profile: {}, status: 200, calls: [] });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => { meta.calls.push(new URL(String(input)).pathname); return json(meta.status === 200 ? meta.profile : { error: { code: 100, message: `about ${psid}` } }, meta.status); }));
    logs = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    await sql('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    [page, psid] = [digits(), digits()];
    row = await newPage(a, page);
  });
  afterEach(() => {
    // Whatever a test did: no customer text, name, id or token in a log line.
    const written = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    for (const log of logs) log.mockRestore();
    expect(written).not.toMatch(new RegExp(`${psid}|${page}|EAAG|private words|Asha`));
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    if (pair) {
      await sql('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await sql("DELETE FROM jobs WHERE type='messenger.webhook' AND payload->>'receiptId'=ANY($1::text[])", [receipts]);
      await sql('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a first message makes one contact without phone or name, one chat and one message; the receipt is emptied', async () => {
    const first = text('private words');
    const [id] = await deliver(from(first));
    expect(await receipt(id)).toMatchObject({ status: 'pending', payload: { messengerPageId: row, pageId: page } });
    await process(id);
    const { person, chat } = await only();
    expect(person).toMatchObject({ account: a.accountId, name: null, phone: '', display_name: null });
    expect(chat).toMatchObject({ status: 'open', unread_count: 1, last_message_text: 'private words' });
    expect(await messages(chat.id)).toMatchObject([{ message_id: first.mid, sender_type: 'customer', content_type: 'text', content_text: 'private words', interactive_payload: null }]);
    expect(await receipt(id)).toEqual({ status: 'processed', payload: {} });
    expect((await sql<{ ok: boolean }>("SELECT last_webhook_at > now() - interval '1 minute' AS ok FROM messenger_pages WHERE id=$1", [row]))[0].ok).toBe(true);
    expect((await queued('messenger.profile_fetch')).map((job) => job.payload)).toEqual([{ accountId: a.accountId, identityId: person.id }]);
    expect((await queued('inbound.actions')).map((job) => job.payload)).toMatchObject([{ channel: 'messenger', wasContactCreated: true, wasConversationCreated: true, isFirstInboundMessage: true }]);
  });

  it('a repeated delivery, a repeated job and the same message in another delivery store nothing twice', async () => {
    const first = text('one');
    const event = from(first);
    const [id] = await deliver(event);
    expect(await deliver(event)).toEqual([]); // The same bytes: the same receipt.
    await process(id);
    await process(id);
    // As after a crash between the message and the end of the job.
    await sql("UPDATE webhook_receipts SET status='pending', payload=$2 WHERE id=$1", [id, JSON.stringify({ messengerPageId: row, pageId: page, events: [event] })]);
    await process(id);
    await receive(from(first), from(text('two')));
    const { chat } = await only();
    expect([await people(), await chats((await people())[0].contact_id)].map((r) => r.length)).toEqual([1, 1]);
    expect((await messages(chat.id)).map((m) => m.content_text)).toEqual(['one', 'two']);
    expect(chat.unread_count).toBe(2);
    expect(await queued('inbound.actions')).toHaveLength(2);
  });

  it('two deliveries of a new person at once make one contact and one chat', async () => {
    const [x, y] = [await deliver(from(text('x'))), await deliver(from(text('y')))];
    await Promise.all([process(x[0]), process(y[0])]);
    expect(await people()).toHaveLength(1);
    const { chat } = await only();
    expect((await messages(chat.id)).map((m) => m.content_text).sort()).toEqual(['x', 'y']);
    expect((await queued('inbound.actions')).filter((job) => job.payload.wasConversationCreated)).toHaveLength(1);
  });

  it('stores photos, a sticker, a shared link, a tap and the message that is answered', async () => {
    const first = text('hello');
    await receive(from(first));
    const media = (type: string, more = {}) => ({ type, payload: { url: `https://cdn.example.test/${type}`, ...more } });
    await receive(from({ mid: 'm_photos', text: 'two photos', attachments: [media('image'), media('sticker', { sticker_id: 3 })], reply_to: { mid: first.mid } }),
      from({ mid: 'm_reel', attachments: [media('reel')] }), from({ mid: 'm_other', attachments: [media('template')] }),
      { sender: { id: psid }, recipient: { id: page }, timestamp: Date.now(), postback: { mid: 'm_tap', title: 'Get started', payload: 'START' } });
    const { chat } = await only();
    const [own, ...rest] = await messages(chat.id);
    expect(rest.map((m) => [m.message_id, m.content_type, m.content_text, m.media_url, m.reply_to_message_id, m.interactive_payload])).toEqual([
      ['m_photos', 'image', 'two photos', 'https://cdn.example.test/image', own.id, null],
      ['m_photos#1', 'image', null, 'https://cdn.example.test/sticker', null, { messenger: { sticker: true } }],
      ['m_reel', 'share', null, null, null, { messenger: { url: 'https://cdn.example.test/reel' } }],
      ['m_other', 'unsupported', null, null, null, { messenger: { type: 'template' } }],
      ['m_tap', 'interactive', 'Get started', null, null, { messenger: { postback: true } }]]);
  });

  it('an echo is an agent message once, makes nobody and is no customer message; our own echo is skipped', async () => {
    await receive(echo(text('to a stranger')));
    expect(await people()).toEqual([]);
    const first = text('hi');
    await receive(from(first));
    const theirs = echo({ ...text('from the Page inbox', { reply_to: { mid: first.mid } }), app_id: 263902037430900 });
    await receive(theirs);
    await receive(theirs, echo({ ...text('sent by us'), app_id: Number(APP) }));
    const { chat } = await only();
    const [own, ...rest] = await messages(chat.id);
    expect(rest.map((m) => [m.sender_type, m.content_text, m.reply_to_message_id, m.interactive_payload])).toEqual([['agent', 'from the Page inbox', own.id, { messenger: { external_echo: true } }]]);
    expect(chat).toMatchObject({ last_message_text: 'from the Page inbox' });
    expect(await queued('inbound.actions')).toHaveLength(1);
    // The window counts from the customer's last message.
    expect((await sql<{ mid: string }>("SELECT message_id AS mid FROM messages WHERE conversation_id=$1 AND sender_type='customer' ORDER BY created_at DESC LIMIT 1", [chat.id]))[0].mid).toBe(first.mid);
  });

  it('drops what waits when the Page was disconnected, or connected by another workspace, before the job ran; a broken token still receives', async () => {
    const [gone] = await deliver(from(text('private words')));
    await sql("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL WHERE id=$1", [row]);
    await process(gone);
    expect(await receipt(gone)).toEqual({ status: 'processed', payload: {} });
    // Meta still sends for a Page whose disconnect could not reach it: nothing is stored.
    expect(await deliver(from(text('late')))).toEqual([]);
    await sql("UPDATE messenger_pages SET status='token_invalid', page_token_enc='x' WHERE id=$1", [row]);
    const [moved] = await deliver(from(text('private words')));
    await sql("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL WHERE id=$1", [row]);
    const theirs = await newPage(pair.b, page);
    await process(moved);
    expect([await people(), (await receipt(moved)).payload]).toEqual([[], {}]);
    // The next one is the other workspace's.
    await receive(from(text('new home')));
    expect(await people()).toMatchObject([{ account: pair.b.accountId }]);
    await sql("UPDATE messenger_pages SET status='disconnected', page_token_enc=NULL WHERE id=$1", [theirs]);
    await sql("UPDATE messenger_pages SET status='permission_missing', page_token_enc='x' WHERE id=$1", [row]);
    psid = digits();
    await receive(from(text('still read')));
    expect(await people()).toMatchObject([{ account: a.accountId }]);
  });

  it('a worker without the switch keeps the message waiting and stores it once it is on; after a week it is emptied', async () => {
    const [id] = await deliver(from(text('private words'))), [old] = await deliver(from(text('private words too')));
    vi.stubEnv('MESSENGER_ENABLED', '');
    const held = await process(id).catch((error) => error);
    expect(held).toBeInstanceOf(JobHeldError); // No attempt is spent.
    expect(held.until.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
    expect([await people(), (await receipt(id)).status]).toEqual([[], 'pending']);
    await sql("UPDATE webhook_receipts SET created_at=now()-interval '8 days' WHERE id=$1", [old]);
    await process(old);
    expect([await people(), await receipt(old)]).toEqual([[], { status: 'processed', payload: {} }]);
    expect(await deliver(from(text('x')))).toEqual([]);
    vi.stubEnv('MESSENGER_ENABLED', 'true');
    await process(id);
    const { chat } = await only();
    expect((await messages(chat.id)).map((m) => m.content_text)).toEqual(['private words']);
  });

  it('an answer from the Page inbox whose job runs first waits for the message, and ends when that will not come', async () => {
    const [message] = await deliver(from(text('hello'))), [answer] = await deliver(echo(text('from the Page inbox')));
    await expect(process(answer)).rejects.toThrow('waits');
    expect((await receipt(answer)).status).toBe('pending');
    await process(message);
    await process(answer);
    expect((await messages((await only()).chat.id)).map((m) => [m.sender_type, m.content_text])).toEqual([['customer', 'hello'], ['agent', 'from the Page inbox']]);
    // Another person, whose message is dropped.
    psid = digits();
    const [lost] = await deliver(from(text('hello'))), [late] = await deliver(echo(text('late')));
    await expect(process(late)).rejects.toThrow('waits');
    await sql("UPDATE webhook_receipts SET status='processed', payload='{}' WHERE id=$1", [lost]);
    await process(late);
    expect([await people(), await receipt(late)]).toEqual([[], { status: 'processed', payload: {} }]);
  });

  it('both jobs at once never lose the answer', async () => {
    for (let round = 0; round < 12; round++) {
      psid = digits();
      const [message] = await deliver(from(text('hello'))), [answer] = await deliver(echo(text('answer')));
      const [, first] = await Promise.allSettled([process(message), process(answer)]);
      if (first.status === 'rejected') { expect(String(first.reason)).toContain('waits'); await process(answer); }
      expect((await messages((await only()).chat.id)).map((m) => m.content_text).sort()).toEqual(['answer', 'hello']);
    }
  });

  it('one delivery: an answer before the message is stored after it, and an event that fails holds back no other', async () => {
    const other = digits();
    breaks.text = 'breaks once';
    const [id] = await deliver(echo(text('answer')), from(text('one')), from(text('breaks once')), from(text('somebody else'), other));
    await expect(process(id)).rejects.toThrow('connection lost');
    expect((await receipt(id)).status).toBe('pending');
    const { chat } = await only();
    expect((await messages(chat.id)).map((m) => m.content_text)).toEqual(['one', 'answer']);
    expect(await people(other)).toHaveLength(1);
    await process(id);
    expect((await messages(chat.id)).map((m) => m.content_text)).toEqual(['one', 'answer', 'breaks once']);
    expect([(await receipt(id)).status, (await only()).chat.unread_count]).toEqual(['processed', 2]);
  });

  it('answers from the Page inbox beside a merge or an erasure: no deadlock, no lost answer, nobody is made again', async () => {
    const admin = { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const };
    for (let round = 0; round < 8; round++) {
      psid = digits();
      await receive(from(text('one')));
      const { person, chat } = await only();
      await sql('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      const answers = [await deliver(echo(text('x'))), await deliver(echo(text('y')))].flat();
      if (round % 2) {
        const [{ id: target }] = await sql<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id::text AS id", [a.accountId, a.users.owner.userId, `9196${digits().slice(0, 8)}`]);
        await Promise.all([mergeContacts(admin, target, person.contact_id), ...answers.map(process)]);
        expect((await people()).map((p) => p.contact_id)).toEqual([target]);
        expect((await messages(chat.id)).map((m) => m.content_text).sort()).toEqual(['one', 'x', 'y']);
      } else {
        await Promise.all([runContactErasure(a.accountId, { contactId: person.contact_id }), ...answers.map(process)]);
        expect([await people(), await messages(chat.id)]).toEqual([[], []]);
      }
    }
  });

  it('the name job beside an erasure or a merge: it waits for the contact before it changes anything', async () => {
    meta.profile = { first_name: 'Asha', last_name: 'Rao' };
    // Held on purpose: the erasure has the contact's row and has not yet reached the identity.
    await receive(from(text('one')));
    const { person: held } = await only(), erasing = await fixtureOwnerPool().connect();
    try {
      await erasing.query('BEGIN');
      const [{ pid }] = (await erasing.query('SELECT pg_backend_pid() AS pid')).rows;
      await erasing.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [held.contact_id]);
      const named = work('messenger.profile_fetch', { accountId: a.accountId, identityId: held.id }, a.accountId).then(() => 'done', (error: unknown) => String(error));
      await vi.waitFor(async () => expect(await sql('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).toHaveLength(1), { timeout: 20_000, interval: 20 });
      await erasing.query("SET LOCAL lock_timeout='300ms'");
      await erasing.query('DELETE FROM contacts WHERE id=$1', [held.contact_id]);
      await erasing.query('COMMIT');
      expect(await named).toBe('done');
    } finally {
      await erasing.query('ROLLBACK');
      erasing.release();
    }
    expect(await people()).toEqual([]);
    // The real ones, as they fall.
    const admin = { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const };
    for (let round = 0; round < 12; round++) {
      psid = digits();
      await receive(from(text('one')));
      const { person } = await only();
      await sql('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      const name = work('messenger.profile_fetch', { accountId: a.accountId, identityId: person.id }, a.accountId);
      if (round % 2) {
        const [{ id: target }] = await sql<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Typed') RETURNING id::text AS id", [a.accountId, a.users.owner.userId, `9196${digits().slice(0, 8)}`]);
        await Promise.all([mergeContacts(admin, target, person.contact_id), name]);
        expect(await people()).toMatchObject([{ contact_id: target, name: 'Typed', display_name: 'Asha Rao' }]);
      } else {
        await Promise.all([runContactErasure(a.accountId, { contactId: person.contact_id }), name]);
        expect(await people()).toEqual([]);
      }
    }
  });

  it('follows a merge and a link that happened before the next message', async () => {
    await receive(from(text('one')));
    const { person, chat } = await only();
    const target = (await sql<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id::text AS id", [a.accountId, a.users.owner.userId, `9196${digits().slice(0, 8)}`]))[0].id;
    const merge = () => mergeContacts({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, target, person.contact_id).then(() => 'merged', (error: { code?: string }) => error.code);
    // A merge is refused while a job of the contact waits; without one it comes before the message or after it.
    expect(await merge()).toBe('contact_busy');
    await sql('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    const [id] = await deliver(from(text('two')));
    const [, outcome] = await Promise.all([process(id), merge()]);
    await sql('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    const [waits] = await deliver(from(text('three')));
    if (outcome === 'contact_busy') expect(await merge()).toBe('merged');
    else expect(outcome).toBe('merged');
    await process(waits);
    expect((await people()).map((p) => p.contact_id)).toEqual([target]);
    expect((await messages(chat.id)).map((m) => m.content_text)).toEqual(['one', 'two', 'three']);
    const other = (await sql<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Other') RETURNING id::text AS id", [a.accountId, a.users.owner.userId]))[0].id;
    await sql('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await linkIdentity({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, { contactId: target, identityId: person.id, targetContactId: other });
    await receive(from(text('four')));
    expect(await messages((await chats(other))[0].id)).toHaveLength(4);
    await runActions(); // Every job acts for the contact that has the chat now.
  });

  it('erasing the contact takes its events out of waiting deliveries, so their job does not bring the person back', async () => {
    const other = digits();
    await receive(from(text('one')));
    const { person } = await only();
    const [id] = await deliver(from(text('private words')), echo(text('private words too')), from(text('from somebody else'), other));
    // Another workspace's receipt that names the same Page-scoped id is not touched.
    const [foreign] = await sql<{ id: string }>("INSERT INTO webhook_receipts(provider,dedupe_key,payload) VALUES('meta_messenger',$1,$2) RETURNING id::text AS id",
      [`meta_messenger:test:${randomUUID()}`, JSON.stringify({ messengerPageId: randomUUID(), pageId: page, events: [from(text('theirs'))] })]);
    receipts.push(foreign.id);
    expect(await runContactErasure(a.accountId, { contactId: person.contact_id })).toMatchObject({ contacts: 1, webhookReceipts: 1 });
    expect(JSON.stringify((await receipt(id)).payload)).not.toMatch(new RegExp(`private words|${psid}`));
    expect((await receipt(foreign.id)).payload.events).toHaveLength(1);
    await process(id);
    expect(await people()).toEqual([]);
    expect(await people(other)).toHaveLength(1);
    // A new message is a new person.
    await receive(from(text('hello again')));
    expect((await people())[0].contact_id).not.toBe(person.contact_id);
  });

  it('an erasure while the job runs: the message in its hands does not make the person again', async () => {
    await receive(from(text('one')));
    const { person } = await only();
    const [id] = await deliver(from(text('two')));
    // The erasure holds the contact while the job, which has read its receipt, waits for it.
    const erasing = await fixtureOwnerPool().connect();
    try {
      await erasing.query('BEGIN');
      await erasing.query('DELETE FROM contacts WHERE id=$1', [person.contact_id]);
      const job = process(id);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await sql("UPDATE webhook_receipts SET payload=jsonb_set(payload,'{events}','[]') WHERE id=$1", [id]);
      await erasing.query('COMMIT');
      await job;
    } finally { erasing.release(); }
    expect(await people()).toEqual([]);
  });

  describe('what a message starts', () => {
    const endpoint = async (channels: string[]) => (await sql<{ id: string }>(`INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels)
      VALUES($1,$2,$3,$4,ARRAY['message.received','conversation.created'],$5) RETURNING id::text AS id`, [a.accountId, a.users.owner.userId, `https://hooks.example.com/${randomUUID()}`, encrypt('whsec_x'), channels]))[0].id;
    const hooks = async () => (await queued('webhook.delivery')).map((job) => ({ endpoint: job.payload.endpointId, ...(JSON.parse(job.payload.payload as string) as { event: string; channel?: string; data: Record<string, unknown> }) }));
    const route = () => sql("INSERT INTO routing_rules(account_id,name,conditions,assign_to) VALUES($1,'Messenger','{}',$2)", [a.accountId, JSON.stringify({ mode: 'member', user_id: a.users.agent.userId })]);
    let opted: string;
    beforeAll(async () => { opted = await endpoint(['messenger']); await endpoint(['whatsapp', 'instagram']); });

    it('webhooks for endpoints that opted in, routing to a member, and no automatic answer, also to STOP', async () => {
      await sql(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,'Any','active','keyword','{"keywords":["stop"]}','start','any')`, [a.accountId, a.users.owner.userId]);
      const stop = text('STOP');
      await receive(from(stop));
      await runActions();
      const { person, chat } = await only();
      const about = { conversation_id: chat.id, contact_id: person.contact_id, channel: 'messenger' };
      expect((await hooks()).map(({ endpoint: to, event, channel, data }) => [to, event, channel, data])).toEqual([
        [opted, 'conversation.created', 'messenger', about],
        [opted, 'message.received', 'messenger', { ...about, messenger_message_id: stop.mid, content_type: 'text', content_text: 'STOP' }]]);
      await runActions(); // Again: each webhook once.
      expect(await hooks()).toHaveLength(2);
      const [state] = await sql(`SELECT (SELECT count(*)::int FROM messages WHERE conversation_id=$1) AS messages, (SELECT count(*)::int FROM flow_runs WHERE conversation_id=$1) AS runs,
        (SELECT count(*)::int FROM outbound_intents WHERE conversation_id=$1 OR contact_id=$2) AS intents, (SELECT opted_out_at FROM contacts WHERE id=$2) AS opted_out`, [chat.id, person.contact_id]);
      expect([state, meta.calls]).toEqual([{ messages: 1, runs: 0, intents: 0, opted_out: null }, []]);
    });

    it('gives the chat to a member who may see the Page', async () => {
      await route();
      await receive(from(text('hello')));
      await runActions();
      expect((await only()).chat.assigned_agent_id).toBe(a.users.agent.userId);
      await sql('DELETE FROM routing_rules WHERE account_id=$1', [a.accountId]);
    });

    it('a blocked contact: the message is stored and sent to webhooks, nobody is asked to answer', async () => {
      await receive(from(text('one')));
      const { person } = await only();
      await sql('UPDATE contacts SET blocked_at=now() WHERE id=$1', [person.contact_id]);
      await sql('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      await route();
      await receive(from(text('two')));
      await runActions();
      const { chat } = await only();
      expect([(await messages(chat.id)).length, chat.assigned_agent_id, (await hooks()).map((h) => h.event)]).toEqual([2, null, ['message.received']]);
      await sql('DELETE FROM routing_rules WHERE account_id=$1', [a.accountId]);
    });

    it('a job whose chat is gone runs nothing and never takes the WhatsApp path', async () => {
      const everything = await endpoint(['whatsapp', 'instagram', 'webchat', 'messenger']);
      await receive(from(text('hello')));
      const { chat } = await only();
      await sql('DELETE FROM conversations WHERE id=$1', [chat.id]);
      await runActions();
      expect([await hooks(), await sql('SELECT 1 FROM outbound_intents WHERE conversation_id=$1', [chat.id]), meta.calls]).toEqual([[], [], []]);
      expect(logs[0].mock.calls).toContainEqual(['[inbound-actions] messenger_conversation_missing', expect.anything()]);
      await sql('DELETE FROM webhook_endpoints WHERE id=$1', [everything]);
    });
  });

  describe('the name of a new contact', () => {
    const fetchName = async () => { for (const job of await queued('messenger.profile_fetch')) await work('messenger.profile_fetch', job.payload, a.accountId); };

    it('is read once from Meta and never replaces one that staff typed', async () => {
      meta.profile = { first_name: 'Asha', last_name: 'Rao', profile_pic: 'https://cdn.example.test/p' };
      await receive(from(text('hi')));
      await fetchName();
      expect(await people()).toMatchObject([{ name: 'Asha Rao', display_name: 'Asha Rao' }]);
      await fetchName();
      expect(meta.calls).toEqual([expect.stringMatching(new RegExp(`/${psid}$`))]);
      psid = digits();
      await receive(from(text('hi')));
      await sql('UPDATE contacts SET name=$2 WHERE id=$1', [(await people())[0].contact_id, 'Typed by staff']);
      await fetchName();
      expect(await people()).toMatchObject([{ name: 'Typed by staff', display_name: 'Asha Rao' }]);
    });

    it('stays empty when Meta gives none or refuses, asks again once on a later message, and retries an outage', async () => {
      await receive(from(text('hi')));
      await fetchName();
      meta.status = 400;
      await fetchName();
      expect(await people()).toMatchObject([{ name: null, display_name: null }]);
      await receive(from(text('again')));
      await receive(from(text('and again')));
      expect(await queued('messenger.profile_fetch')).toHaveLength(2);
      meta.status = 500;
      await expect(fetchName()).rejects.toThrow();
      // Another workspace's job, a Page without a working token and the switch off ask nothing.
      const [job] = await queued('messenger.profile_fetch');
      meta.calls = [];
      await expect(work('messenger.profile_fetch', job.payload, pair.b.accountId)).rejects.toThrow('tenant mismatch');
      await work('messenger.profile_fetch', { ...job.payload, accountId: pair.b.accountId }, pair.b.accountId);
      await sql("UPDATE messenger_pages SET status='token_invalid' WHERE id=$1", [row]);
      await fetchName();
      vi.stubEnv('MESSENGER_ENABLED', '');
      await fetchName();
      expect(meta.calls).toEqual([]);
    });
  });
});
