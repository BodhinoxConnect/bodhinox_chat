// A01 on PostgreSQL: search and files of one chat, the sorts of the chat list, the member's own unread marks in the Unread
// view, the saved sort, and forwarding through the real send route (Meta is stubbed): tenancy, chats and messages the member
// may not see, switches off, and pages without gaps or repeats.
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ sent: [] as Record<string, unknown>[] }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => {
  const send = async (args: Record<string, unknown>) => { meta.sent.push(args); return { messageId: `wamid.fw.${crypto.randomUUID()}` }; };
  return { ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTextMessage: send, sendMediaMessage: send };
});

import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { mediaObjectUrl } from '@/lib/storage/client';
import {
  cleanupTenants, closeFixture, createTenantPair, FIXTURE_ORIGIN as ORIGIN, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const databases = fixtureDatabaseUrls();
const HOUR = 3_600_000;

describe.skipIf(!databases)('[TEN-01] finding, sorting and forwarding in the inbox', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let phone = 0;
  const seed = String(Date.now()).slice(-7);
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const user = (role: 'owner' | 'admin' | 'agent' | 'viewer') => pair.a.users[role];

  async function chat(over: { side?: 'a' | 'b'; assignee?: string; last?: number | null; created?: number; status?: string; reopened?: number; channel?: string } = {}) {
    const t = pair[over.side ?? 'a'], at = (ago: number | null | undefined) => (ago == null ? null : new Date(Date.now() - ago));
    const by = t.users.owner.userId;
    const [contact] = await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [t.accountId, by, `9198${seed}${String(phone++).padStart(3, '0')}`, `Contact ${phone}`]);
    const [row] = await q(`INSERT INTO conversations(account_id,user_id,contact_id,assigned_agent_id,last_message_at,created_at,status) VALUES($1,$2,$3,$4,$5,$6,'open') RETURNING id::text`,
      [t.accountId, by, contact.id, over.assignee ?? null, at(over.last === undefined ? 0 : over.last), at(over.created ?? 0)]);
    if (over.status && over.status !== 'open') await q('UPDATE conversations SET status=$2 WHERE id=$1', [row.id, over.status]);
    if (over.reopened !== undefined) await q('UPDATE conversations SET reopened_at=$2 WHERE id=$1', [row.id, at(over.reopened)]);
    return row.id as string;
  }
  async function message(conversation: string, over: Record<string, unknown> & { ago?: number; side?: 'a' | 'b' } = {}) {
    const { ago = 0, side = 'a', ...columns } = over;
    const values = { sender_type: 'customer', content_type: 'text', content_text: 'hello', status: 'delivered', ...columns, account_id: pair[side].accountId, conversation_id: conversation, created_at: new Date(Date.now() - ago) };
    const names = Object.keys(values);
    return (await q(`INSERT INTO messages(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text`, Object.values(values)))[0].id as string;
  }
  async function stored(name: string, contentType: string, side: 'a' | 'b' = 'a') {
    const key = `account-${pair[side].accountId}/${name}`;
    await q("INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,'chat-media',$2,$3,10)", [pair[side].accountId, key, contentType]);
    return mediaObjectUrl('chat-media', key);
  }
  const visibility = (value: string) => q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
    ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [pair.a.accountId, value]);

  const get = async (who: FixtureUser, path: string) => {
    const url = `${ORIGIN}${path}`, request = await signedRequest(who, 'GET', url);
    let res: Response;
    const files = /^\/api\/conversations\/([^/]+)\/files/.exec(path);
    if (files) {
      const { GET } = await import('@/app/api/conversations/[id]/files/route');
      res = await callRoute((r: Request) => GET(r, { params: Promise.resolve({ id: files[1] }) }), request);
    } else if (path.startsWith('/api/inbox/search')) res = await callRoute((await import('@/app/api/inbox/search/route')).GET, request);
    else res = await callRoute((await import('@/app/api/inbox/conversations/route')).GET, request);
    return { status: res.status, body: await res.json() };
  };
  const forward = async (who: FixtureUser, body: unknown) => {
    const { POST } = await import('@/app/api/whatsapp/send/route');
    const res = await callRoute(POST, await signedRequest(who, 'POST', `${ORIGIN}/api/whatsapp/send`, body));
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'chat-read' });
    await q("UPDATE whatsapp_config SET access_token=$2, status='connected' WHERE account_id=$1", [pair.a.accountId, encrypt('test-only-token')]);
  }, 60_000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);
  beforeEach(async () => {
    await q('DELETE FROM contacts WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    meta.sent = [];
    for (const [name, value] of Object.entries({ INBOX_CHAT_TOOLS_ENABLED: 'true', INBOX_FORWARD_ENABLED: 'true', S3_ENDPOINT: 'http://storage.invalid',
      S3_BUCKET: 'test', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test' })) vi.stubEnv(name, value);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await visibility('all');
  });

  describe('search in one chat', () => {
    it('gives the total and every hit of that chat only, newest first, page by page', async () => {
      const c = await chat(), other = await chat();
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) ids.unshift(await message(c, { content_text: `invoice number ${i}`, ago: (7 - i) * 1000 }));
      await message(c, { content_text: 'something else' });
      await message(other, { content_text: 'invoice elsewhere' });
      const found: string[] = [];
      let cursor = '';
      do {
        const { status, body } = await get(user('viewer'), `/api/inbox/search?conversation_id=${c}&q=invoice&limit=3${cursor && `&cursor=${cursor}`}`);
        expect(status).toBe(200);
        if (!cursor) expect(body).toMatchObject({ total: 7, total_capped: false });
        else expect(body.total).toBeUndefined();
        found.push(...body.results.map((r: { message_id: string }) => r.message_id));
        cursor = body.next_cursor ?? '';
      } while (cursor);
      expect(found).toEqual(ids);
      const everywhere = await get(user('viewer'), '/api/inbox/search?q=invoice');
      expect(everywhere.body.results).toHaveLength(8);
      expect(everywhere.body.total).toBeUndefined();
    });

    it('does not match the contact’s own number, and never finds hidden messages', async () => {
      const c = await chat();
      await message(c, { content_text: 'hi' });
      const number = (await q('SELECT ct.phone FROM contacts ct JOIN conversations c ON c.contact_id=ct.id WHERE c.id=$1', [c]))[0].phone;
      expect((await get(user('owner'), `/api/inbox/search?conversation_id=${c}&q=${number}`)).body).toMatchObject({ total: 0, results: [] });
      vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
      await message(c, { content_text: 'secret invoice', hidden_at: new Date(), hidden_by: user('admin').userId });
      expect((await get(user('agent'), `/api/inbox/search?conversation_id=${c}&q=invoice`)).body).toMatchObject({ total: 0, results: [] });
    });

    it('is 404 for another workspace’s chat, one the member may not see, and while the switch is off', async () => {
      const theirs = await chat({ side: 'b' }), assigned = await chat({ assignee: pair.a.users.admin.userId });
      await visibility('assigned_or_team');
      expect((await get(user('owner'), `/api/inbox/search?conversation_id=${theirs}&q=invoice`)).status).toBe(404);
      expect((await get(user('agent'), `/api/inbox/search?conversation_id=${assigned}&q=invoice`)).status).toBe(404);
      expect((await get(user('admin'), `/api/inbox/search?conversation_id=${assigned}&q=invoice`)).status).toBe(200);
      expect((await get(user('admin'), '/api/inbox/search?conversation_id=nope&q=invoice')).status).toBe(400);
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'false');
      expect((await get(user('admin'), `/api/inbox/search?conversation_id=${assigned}&q=invoice`)).status).toBe(404);
    });
  });

  describe('files of a chat', () => {
    it('lists each kind, searches by name, and pages without gaps or repeats', async () => {
      const c = await chat();
      const at = 5 * HOUR;
      const doc = await message(c, { content_type: 'document', content_text: 'Price_100%.pdf', media_url: '/api/whatsapp/media/77', ago: at });
      const photo = await message(c, { content_type: 'image', content_text: 'our shop', media_url: await stored('1790000000000-summer_sale.jpg', 'image/jpeg'), ago: at - 1000 });
      const inbound = await message(c, { content_type: 'video', content_text: null, media_url: await stored('inbound/998877.mp4', 'video/mp4'), ago: at - 2000 });
      const voice = await message(c, { content_type: 'audio', content_text: null, media_url: '/api/whatsapp/media/78', ago: at - 3000 });
      await message(c);
      await message(c, { content_type: 'image', content_text: null, media_url: null });
      await message(await chat(), { content_type: 'image', media_url: '/api/whatsapp/media/79' });
      const list = async (query = '') => (await get(user('viewer'), `/api/conversations/${c}/files?${query}`)).body.files as Record<string, unknown>[];
      const ids = async (query: string) => (await list(query)).map((f) => f.message_id);
      const all = await list();
      expect(all.map((f) => [f.message_id, f.kind, f.name, f.caption])).toEqual([
        [voice, 'audio', null, null], [inbound, 'video', null, null], [photo, 'image', 'summer_sale.jpg', 'our shop'], [doc, 'document', 'Price_100%.pdf', null]]);
      expect(await ids('kind=document')).toEqual([doc]);
      expect(await ids('kind=audio')).toEqual([voice]);
      expect(await ids('q=summer%20SALE')).toEqual([photo]);
      expect(await ids('q=100%25')).toEqual([doc]);
      for (const none of ['998877', 'chat-media', 'account', '%25%25', 'sale%25jpg']) expect(await ids(`q=${none}`), none).toEqual([]);
      // Several files at one instant, a microsecond apart from others.
      for (let i = 0; i < 6; i++) await message(c, { content_type: 'image', content_text: null, media_url: `/api/whatsapp/media/${i}` });
      await q("UPDATE messages SET created_at='2026-01-01T00:00:00.123456Z'::timestamptz + (random()*3)::int * interval '1 microsecond' WHERE conversation_id=$1 AND content_type='image'", [c]);
      const paged: unknown[] = [];
      let cursor = '';
      do {
        const { body } = await get(user('agent'), `/api/conversations/${c}/files?limit=2${cursor && `&cursor=${cursor}`}`);
        paged.push(...body.files.map((f: { message_id: string }) => f.message_id));
        cursor = body.next_cursor ?? '';
      } while (cursor);
      expect(new Set(paged).size).toBe(10);
      expect(paged).toEqual(await ids('limit=100'));
    });

    it('leaves out hidden and erased messages, and is 404 for a chat the member may not see and with the switch off', async () => {
      vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
      const c = await chat({ assignee: user('admin').userId }), theirs = await chat({ side: 'b' });
      await message(c, { content_type: 'image', media_url: '/api/whatsapp/media/1', hidden_at: new Date(), hidden_by: user('admin').userId });
      await message(c, { content_type: 'image', media_url: '/api/whatsapp/media/2', sender_type: 'agent', deleted_in_phone_app_at: new Date() });
      expect((await get(user('admin'), `/api/conversations/${c}/files`)).body).toEqual({ files: [], next_cursor: null });
      for (const bad of ['kind=sticker', 'limit=0', 'limit=101', 'cursor=x', `q=${'x'.repeat(101)}`]) expect((await get(user('admin'), `/api/conversations/${c}/files?${bad}`)).status, bad).toBe(400);
      await visibility('assigned_or_team');
      expect((await get(user('agent'), `/api/conversations/${c}/files`)).status).toBe(404);
      expect((await get(user('owner'), `/api/conversations/${theirs}/files`)).status).toBe(404);
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'false');
      expect((await get(user('admin'), `/api/conversations/${c}/files`)).status).toBe(404);
    });
  });

  describe('the chat list', () => {
    const page = (who: FixtureUser, query: string) => get(who, `/api/inbox/conversations?${query}`);
    const walk = async (sort: string, limit: number) => {
      const rows: { id: string; sort_at?: string | null }[] = [];
      let cursor = '';
      do {
        const { status, body } = await page(user('owner'), `sort=${sort}&limit=${limit}${cursor && `&cursor=${cursor}`}`);
        expect(status).toBe(200);
        rows.push(...body.conversations);
        cursor = body.nextCursor ?? '';
      } while (cursor);
      return rows;
    };

    it('sorts by newest, oldest, longest waiting and longest open; no chat is left out, repeated or skipped', async () => {
      // Waiting since the first unanswered message, not the latest one.
      const nudged = await chat({ last: 1 * HOUR, created: 9 * HOUR });
      await message(nudged, { ago: 8 * HOUR }); await message(nudged, { sender_type: 'agent', ago: 7 * HOUR });
      await message(nudged, { ago: 6 * HOUR }); await message(nudged, { ago: 1 * HOUR });
      const waited = await chat({ last: 5 * HOUR, created: 20 * HOUR, reopened: 5 * HOUR });
      await message(waited, { ago: 5 * HOUR });
      const failedReply = await chat({ last: 2 * HOUR, created: 3 * HOUR });
      await message(failedReply, { ago: 3 * HOUR }); await message(failedReply, { sender_type: 'agent', status: 'failed', ago: 2 * HOUR });
      const answered = await chat({ last: 4 * HOUR, created: 30 * HOUR });
      await message(answered, { ago: 5 * HOUR }); await message(answered, { sender_type: 'agent', ago: 4 * HOUR });
      const closed = await chat({ last: 3 * HOUR, created: 40 * HOUR, status: 'closed' });
      await message(closed, { ago: 3 * HOUR });
      const empty = await chat({ last: null, created: 10 * HOUR });
      const expected: Record<string, string[]> = {
        newest: [nudged, failedReply, closed, answered, waited, empty],
        oldest: [waited, answered, closed, failedReply, nudged, empty],
        waiting: [nudged, waited, failedReply, closed, answered, empty],
        open: [answered, empty, nudged, waited, failedReply, closed],
      };
      for (const [sort, ids] of Object.entries(expected))
        for (const limit of [1, 2, 4, 50]) expect((await walk(sort, limit)).map((r) => r.id), `${sort} ${limit}`).toEqual(ids);
      // The browser puts the same rows in the same order.
      const { compareListRows } = await import('./conversations');
      for (const sort of ['oldest', 'waiting', 'open'] as const) {
        const rows = await walk(sort, 50);
        expect([...rows].reverse().sort((a, b) => compareListRows(sort, a as never, b as never)).map((r) => r.id)).toEqual(expected[sort]);
      }
      expect((await walk('waiting', 50)).map((r) => !!r.sort_at)).toEqual([true, true, true, false, false, false]);

      const first = (await page(user('owner'), 'sort=oldest&limit=2')).body;
      expect(first.counts.total).toBe(6);
      for (const sort of ['newest', 'waiting', 'open']) expect((await page(user('owner'), `sort=${sort}&cursor=${first.nextCursor}`)).status).toBe(400);
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'false');
      const off = (await page(user('owner'), 'sort=oldest')).body.conversations;
      expect(off.map((r: { id: string }) => r.id)).toEqual(expected.newest);
      expect(off[0]).not.toHaveProperty('unread_for_me');
    });

    it('pages every sort through ties and chats without a message, for this workspace only', async () => {
      await chat({ side: 'b' });
      const all: string[] = [];
      for (let i = 0; i < 24; i++) {
        const c = await chat({ status: i % 5 === 0 ? 'closed' : 'open' });
        all.push(c);
        if (i % 3) await message(c);
      }
      await q("UPDATE messages SET created_at=now() - ((random()*3)::int * interval '1 microsecond') - interval '1 hour' WHERE account_id=$1", [pair.a.accountId]);
      await q(`UPDATE conversations SET created_at='2026-01-01T00:00:00.000001Z', last_message_at=(SELECT max(m.created_at) FROM messages m WHERE m.conversation_id=conversations.id) WHERE account_id=$1`, [pair.a.accountId]);
      for (const sort of ['newest', 'oldest', 'waiting', 'open'])
        for (const limit of [1, 5]) {
          const ids = (await walk(sort, limit)).map((r) => r.id);
          expect(ids).toHaveLength(24);
          expect([...ids].sort()).toEqual([...all].sort());
          expect(ids).toEqual((await walk(sort, 100)).map((r) => r.id));
        }
    });

    it('keeps the member’s sort for themselves', async () => {
      const { getInboxSort, saveInboxSort } = await import('@/lib/settings/member-preferences');
      const { GET, PUT } = await import('@/app/api/account/preferences/inbox-sort/route');
      const url = `${ORIGIN}/api/account/preferences/inbox-sort`;
      expect(await getInboxSort(user('viewer').context)).toBeNull();
      const res = await callRoute(PUT, await signedRequest(user('viewer'), 'PUT', url, { sort: 'waiting' }));
      expect([res.status, await res.json()]).toEqual([200, { sort: 'waiting' }]);
      expect(await (await callRoute(GET, await signedRequest(user('viewer'), 'GET', url))).json()).toEqual({ sort: 'waiting' });
      expect(await getInboxSort(user('agent').context)).toBeNull();
      expect(await saveInboxSort(pair.b.users.owner.context, 'open')).toBe('open');
      expect(await getInboxSort(user('viewer').context)).toBe('waiting');
      for (const body of [{ sort: 'random' }, {}, { sort: 'open', user_id: user('agent').userId }])
        expect((await callRoute(PUT, await signedRequest(user('viewer'), 'PUT', url, body))).status).toBe(400);
      const { proxy } = await import('@/proxy');
      expect((await proxy(new NextRequest(await signedRequest(user('viewer'), 'PUT', url, { sort: 'open' }, { omitCsrf: true })))).status).toBe(403);
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'false');
      expect((await callRoute(PUT, await signedRequest(user('viewer'), 'PUT', url, { sort: 'open' }))).status).toBe(404);
    });

    it('counts and lists the chats a member marked unread for themselves in their own Unread view', async () => {
      const { setMemberState } = await import('./member-state');
      const { matchesInboxFilter } = await import('./inbox-filters');
      const marked = await chat(), unread = await chat(), read = await chat();
      await q('UPDATE conversations SET unread_count=2 WHERE id=$1', [unread]);
      await setMemberState(user('agent').context, marked, 'unread_marked_at', true);
      const view = async (who: FixtureUser) => {
        const { body } = await page(who, 'filter=unread');
        return { ids: body.conversations.map((r: { id: string }) => r.id).sort(), count: body.counts.views.unread, total: body.counts.total, rows: body.conversations };
      };
      const mine = await view(user('agent'));
      expect(mine).toMatchObject({ ids: [marked, unread].sort(), count: 2, total: 2 });
      expect(mine.rows.every((r: never) => matchesInboxFilter(r, 'unread', Date.now()))).toBe(true);
      expect(await view(user('viewer'))).toMatchObject({ ids: [unread], count: 1, total: 1 });
      expect((await page(user('agent'), `filter=unread&ids=${marked},${read}`)).body).toMatchObject({ conversations: [{ id: marked }], removedIds: [read] });
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'false');
      expect(await view(user('agent'))).toMatchObject({ ids: [unread], count: 1 });
    });
  });

  describe('forwarding', () => {
    const open = async (over = {}) => { const c = await chat(over); await message(c); return c; };
    const sent = (c: string) => q("SELECT content_type, content_text, media_url, sender_id::text FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [c]);

    it('sends the stored text or file, whatever else the browser asks for', async () => {
      const from = await open(), to = await open();
      const url = await stored('1790000000000-list.pdf', 'application/pdf');
      const text = await message(from, { content_text: 'Our address' });
      const doc = await message(from, { content_type: 'document', content_text: 'July prices', media_url: url });
      const voice = await message(from, { content_type: 'audio', content_text: 'x', media_url: await stored('inbound/5.ogg', 'audio/ogg; codecs=opus') });
      const evil = { content_text: 'changed', media_url: 'https://evil.example/x', message_type: 'image', filename: 'x', reply_to_message_id: text, contact_id: randomUUID() };
      for (const id of [text, doc, voice])
        expect((await forward(user('agent'), { ...evil, conversation_id: to, forward_message_id: id })).body).toMatchObject({ success: true });
      expect(meta.sent[0]).toMatchObject({ text: 'Our address' });
      expect(meta.sent[1]).toMatchObject({ kind: 'document', caption: 'July prices', filename: 'list.pdf' });
      expect(String(meta.sent[1].link)).toMatch(/^http:\/\/.*storage\.invalid.*list\.pdf\?.*Signature=/);
      expect(meta.sent[2]).toMatchObject({ kind: 'audio', caption: undefined });
      const rows = await sent(to);
      expect(rows).toHaveLength(3);
      expect(rows).toContainEqual({ content_type: 'document', content_text: 'July prices', media_url: url, sender_id: user('agent').userId });
    });

    it('refuses what the member may not see, and what cannot be forwarded, before anything is sent', async () => {
      vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
      const from = await open(), to = await open();
      const secret = await message(await open({ assignee: user('admin').userId }));
      const theirs = await message(await chat({ side: 'b' }), { side: 'b' });
      const hidden = await message(from, { hidden_at: new Date(), hidden_by: user('admin').userId });
      await visibility('assigned_or_team');
      const answer = async (id: unknown, who = user('agent'), conversation = to) => {
        const { status, body } = await forward(who, { conversation_id: conversation, forward_message_id: id });
        return [status, body.code];
      };
      for (const id of [secret, theirs, hidden, 'nope', null, randomUUID()]) expect(await answer(id)).toEqual([404, 'not_found']);
      expect(await answer(hidden, user('admin'))).toEqual([409, 'message_not_forwardable']);
      for (const over of [
        { deleted_by_customer_at: new Date() }, { sender_type: 'agent', deleted_in_phone_app_at: new Date() }, { content_type: 'template' }, { content_type: 'location' },
        { content_type: 'image', media_url: await stored('inbound/s.webp', 'image/webp') },
      ]) expect(await answer(await message(from, over)), JSON.stringify(over)).toEqual([409, 'message_not_forwardable']);
      for (const media_url of ['/api/whatsapp/media/9', 'https://x.example/a.jpg', mediaObjectUrl('chat-media', `account-${pair.a.accountId}/gone.jpg`), await stored('b.jpg', 'image/jpeg', 'b')])
        expect(await answer(await message(from, { content_type: 'image', media_url }))).toEqual([409, 'file_not_stored']);
      const ok = await message(from);
      expect((await answer(ok, user('viewer')))[0]).toBe(403);
      // The target: visible to the member, and inside its 24-hour window.
      expect((await answer(ok, user('agent'), await open({ assignee: user('admin').userId })))[0]).toBe(404);
      expect((await answer(ok, user('agent'), await chat({ side: 'b' })))[0]).toBe(404);
      expect(await answer(ok, user('agent'), await chat())).toEqual([409, 'window_closed']);
      expect((await forward(user('agent'), { contact_id: randomUUID(), forward_message_id: ok })).status).toBe(400);
      vi.stubEnv('INBOX_FORWARD_ENABLED', 'false');
      expect(await answer(ok)).toEqual([404, 'not_found']);
      expect(meta.sent).toEqual([]);
    });

    it('offers the WhatsApp chats inside their window that the member may see', async () => {
      const inside = await open();
      await chat();
      const late = await chat({ last: 30 * HOUR });
      await message(late, { ago: 30 * HOUR });
      const assigned = await open({ assignee: user('admin').userId });
      await visibility('assigned_or_team');
      const targets = async (who: FixtureUser) => (await get(who, '/api/inbox/conversations?scope=whatsapp&session=current')).body.conversations.map((r: { id: string }) => r.id).sort();
      expect(await targets(user('agent'))).toEqual([inside]);
      expect(await targets(user('admin'))).toEqual([inside, assigned].sort());
    });
  });
});
