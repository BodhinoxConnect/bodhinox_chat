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
import { mergeContacts } from '@/lib/contacts/merge';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { mediaObjectUrl } from '@/lib/storage/client';
import { applyCustomerRevoke } from '@/lib/whatsapp/message-revoke';
import {
  cleanupTenants, closeFixture, createTenantPair, FIXTURE_ORIGIN as ORIGIN, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { requestChatDelete, runChatDelete } from './chat-delete-job';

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
  /** The member's numbers are masked while `run` runs. */
  const masked = async (who: FixtureUser, run: () => Promise<void>) => {
    const set = (on: boolean) => q('UPDATE account_memberships SET mask_phone_numbers=$3 WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, who.userId, on]);
    await set(true);
    try { await run(); } finally { await set(false); }
  };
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

    it('pages through hits of one millisecond without skipping or repeating one', async () => {
      const c = await chat();
      const ids: string[] = [];
      for (let i = 0; i < 9; i++) ids.unshift(await message(c, { content_text: `invoice ${i}` }));
      // Microseconds 0 to 8 of the same millisecond.
      await q("UPDATE messages SET created_at='2026-01-01T00:00:00.123Z'::timestamptz + substring(content_text from '[0-9]')::int * interval '1 microsecond' WHERE conversation_id=$1", [c]);
      const found: string[] = [];
      let cursor = '';
      do {
        const { body } = await get(user('agent'), `/api/inbox/search?conversation_id=${c}&q=invoice&limit=2${cursor && `&cursor=${cursor}`}`);
        found.push(...body.results.map((r: { message_id: string }) => r.message_id));
        cursor = body.next_cursor ?? '';
      } while (cursor);
      expect(found).toEqual(ids);
    });

    it('shows a contact without a name by a masked number to a masked member, and to nobody else', async () => {
      const c = await chat();
      await message(c, { content_text: 'invoice' });
      const [{ phone: number }] = await q("UPDATE contacts ct SET name='' FROM conversations c WHERE c.contact_id=ct.id AND c.id=$1 RETURNING ct.phone", [c]);
      const name = async (who: FixtureUser) => (await get(who, `/api/inbox/search?conversation_id=${c}&q=invoice`)).body.results[0].contact_name;
      await masked(user('agent'), async () => {
        expect(await name(user('agent'))).toMatch(/^\+91 98•+\d{3}$/);
        expect(await name(user('viewer'))).toBe(number);
      });
      expect(await name(user('agent'))).toBe(number);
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

    it('masks numbers in the names and captions for a masked member, and for nobody else', async () => {
      const c = await chat();
      await message(c, { content_type: 'image', content_text: 'call +91 98765 43210', media_url: '/api/whatsapp/media/1', ago: 1000 });
      await message(c, { content_type: 'document', content_text: 'Bill 919876543210.pdf', media_url: '/api/whatsapp/media/2' });
      const shown = async (who: FixtureUser) => (await get(who, `/api/conversations/${c}/files`)).body.files.map((f: { name: string | null; caption: string | null }) => [f.name, f.caption]);
      const plain = [['Bill 919876543210.pdf', null], [null, 'call +91 98765 43210']];
      await masked(user('agent'), async () => {
        expect(await shown(user('agent'))).toEqual([['Bill +91 98•••••210.pdf', null], [null, 'call +91 98•••••210']]);
        expect(await shown(user('viewer'))).toEqual(plain);
      });
      expect(await shown(user('agent'))).toEqual(plain);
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

    it('counts the waiting from the reopening when a chat was resolved in between, and only for chats in the Waiting view', async () => {
      const DAY = 24 * HOUR;
      // "ok thanks" 60 days ago, resolved without a reply; the message that reopened it is a little older than reopened_at.
      const back = await chat({ last: HOUR, created: 90 * DAY, reopened: HOUR - 20_000 });
      await message(back, { ago: 60 * DAY }); await message(back, { ago: HOUR }); await message(back, { ago: HOUR / 2 });
      // Reopened by a member, or by a message that came hours late: nothing after the reopening.
      const byMember = await chat({ last: 60 * DAY, created: 90 * DAY, reopened: 2 * HOUR });
      await message(byMember, { ago: 60 * DAY });
      // A reply after the reopening: from the first message after the reply.
      const replied = await chat({ last: 3 * HOUR, created: 90 * DAY, reopened: 5 * HOUR });
      await message(replied, { ago: 5 * HOUR }); await message(replied, { sender_type: 'agent', ago: 4 * HOUR }); await message(replied, { ago: 3 * HOUR });
      const never = await chat({ last: 7 * HOUR, created: 90 * DAY });
      await message(never, { ago: 7 * HOUR });
      // Not waiting: answered after the reopening, reopened with no message ever, and resolved.
      const done = await chat({ last: HOUR, created: 90 * DAY, reopened: 5 * HOUR });
      await message(done, { ago: 5 * HOUR }); await message(done, { sender_type: 'agent', ago: HOUR });
      await chat({ last: null, reopened: HOUR });
      const closed = await chat({ last: HOUR, status: 'closed' });
      await message(closed, { ago: HOUR });

      const rows = await walk('waiting', 2);
      const waiting = rows.filter((r) => r.sort_at);
      expect(rows).toHaveLength(7);
      expect(waiting.map((r) => r.id)).toEqual([never, replied, byMember, back]);
      for (const [i, ago] of [7 * HOUR, 3 * HOUR, 2 * HOUR, HOUR].entries())
        expect(Math.abs(Date.now() - ago - Date.parse(waiting[i].sort_at!)), String(i)).toBeLessThan(30_000);
      const view = (await page(user('owner'), 'filter=waiting&limit=50')).body.conversations as { id: string }[];
      expect(view.map((r) => r.id).sort()).toEqual(waiting.map((r) => r.id).sort());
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

    /** "Clear messages" or "Delete chat" (225); `run` does the queued work. */
    const remove = async (c: string, action: 'clear' | 'delete') => {
      const admin = { accountId: pair.a.accountId, userId: user('admin').userId, role: 'admin' as const };
      expect(await requestChatDelete(admin, c, action)).toBe(true);
      const [job] = await q("SELECT id::text, payload FROM jobs WHERE tenant_id=$1 AND type='inbox.chat_delete' AND status='pending' AND payload->>'conversationId'=$2", [pair.a.accountId, c]);
      return async () => {
        const result = await runChatDelete(pair.a.accountId, job.payload, job.id);
        await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
        return result;
      };
    };

    it('refuses a message that a clear of its chat is about to remove, not a newer one', async () => {
      const from = await open(), to = await open();
      const url = await stored('soon-gone.jpg', 'image/jpeg');
      const old = await message(from, { content_type: 'image', content_text: null, media_url: url });
      const run = await remove(from, 'clear');
      const answer = await forward(user('agent'), { conversation_id: to, forward_message_id: old });
      expect([answer.status, answer.body.code]).toEqual([404, 'not_found']);
      expect(meta.sent).toEqual([]);
      const newer = await message(from, { content_text: 'after the request' });
      expect((await forward(user('agent'), { conversation_id: to, forward_message_id: newer })).status).toBe(200);
      vi.stubEnv('S3_BUCKET', '');
      expect(await run()).toBe('cleared');
      expect((await sent(to)).map((m) => m.content_text)).toEqual(['after the request']);
    });

    describe('and erasing a customer', () => {
      const [B, C] = [0, 1];
      const contactOf = async (c: string) => (await q('SELECT contact_id::text AS id FROM conversations WHERE id=$1', [c]))[0].id as string;
      /** Without storage settings the file is its media_objects row. */
      const erase = async (c: string) => {
        vi.stubEnv('S3_BUCKET', '');
        const counts = await runContactErasure(pair.a.accountId, { contactId: await contactOf(c) });
        vi.stubEnv('S3_BUCKET', 'test');
        return counts;
      };
      const kept = async (url: string) => (await q('SELECT object_key FROM media_objects WHERE account_id=$1', [pair.a.accountId]))
        .some((row) => mediaObjectUrl('chat-media', row.object_key) === url);
      /** The customer's photo in chat `from`, forwarded to two other chats. */
      async function forwarded() {
        const from = await open();
        const url = await stored(`inbound/${randomUUID()}.jpg`, 'image/jpeg'), wamid = `wamid.${randomUUID()}`;
        const photo = await message(from, { content_type: 'image', content_text: null, media_url: url, media_type: 'image/jpeg', message_id: wamid });
        const to = [await open(), await open()];
        for (const c of to) expect((await forward(user('agent'), { conversation_id: c, forward_message_id: photo })).body).toMatchObject({ success: true });
        const copy = async (c: string) => (await q("SELECT id::text, media_url FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [c]))[0];
        const revoke = async () => {
          const [{ phone: number, config }] = await q(`UPDATE conversations c SET whatsapp_config_id=(SELECT id FROM whatsapp_config WHERE account_id=c.account_id LIMIT 1)
            FROM contacts ct WHERE c.id=$1 AND ct.id=c.contact_id RETURNING ct.phone, c.whatsapp_config_id::text AS config`, [from]);
          expect(await applyCustomerRevoke({ accountId: pair.a.accountId, whatsappConfigId: config, originalMessageId: wamid,
            identity: { phone: number, waUserId: null } as Parameters<typeof applyCustomerRevoke>[0]['identity'], at: new Date() })).toBe('tombstoned');
        };
        return { from, photo, url, to, copy, revoke };
      }

      it('keeps the sender’s file when somebody who only got a copy is erased', async () => {
        const f = await forwarded();
        expect(await erase(f.to[B])).toMatchObject({ contacts: 1, mediaFiles: 0, forwardedCopies: 0 });
        expect(await kept(f.url)).toBe(true);
        expect((await q('SELECT media_url FROM messages WHERE id=$1', [f.photo]))[0].media_url).toBe(f.url);
        expect((await f.copy(f.to[C])).media_url).toBe(f.url);
      });

      it.each([['and leaves their message', false], ['and had deleted their message first', true]])('removes the file from every chat when its sender is erased %s', async (_, deleted) => {
        const f = await forwarded();
        // The same link in another workspace, and another file in the same chat, are not touched.
        const elsewhere = await message(await chat({ side: 'b' }), { side: 'b', sender_type: 'agent', content_type: 'image', media_url: f.url });
        const own = await stored(`1790000000000-${randomUUID()}.jpg`, 'image/jpeg');
        const other = await message(f.to[B], { sender_type: 'bot', content_type: 'image', media_url: own });
        if (deleted) {
          await f.revoke();
          expect(await kept(f.url)).toBe(true);
          expect((await f.copy(f.to[B])).media_url).toBe(f.url);
        }
        expect(await erase(f.from)).toMatchObject({ contacts: 1, mediaFiles: 1, forwardedCopies: 2 });
        expect(await kept(f.url)).toBe(false);
        for (const c of f.to) expect((await f.copy(c)).media_url).toBeNull();
        // No longer available: not in the files list, and not forwardable.
        expect((await get(user('agent'), `/api/conversations/${f.to[C]}/files`)).body.files).toEqual([]);
        const again = await forward(user('agent'), { conversation_id: f.to[B], forward_message_id: (await f.copy(f.to[C])).id });
        expect([again.status, again.body.code]).toEqual([409, 'file_not_stored']);
        expect((await q('SELECT media_url FROM messages WHERE id=ANY($1::uuid[]) ORDER BY media_url', [[elsewhere, other]])).map((r) => r.media_url).sort()).toEqual([f.url, own].sort());
        expect(await kept(own)).toBe(true);
      });

      it('removes a file its sender deleted with the last chat that has a copy', async () => {
        const f = await forwarded();
        await f.revoke();
        expect(await erase(f.to[B])).toMatchObject({ mediaFiles: 0 });
        expect((await f.copy(f.to[C])).media_url).toBe(f.url);
        expect(await erase(f.to[C])).toMatchObject({ mediaFiles: 1 });
        expect(await kept(f.url)).toBe(false);
      });

      it.each([['cleared', false, false], ['deleted', false, false], ['deleted', true, false], ['deleted', false, true]] as const)(
        'a chat %s keeps the file for its copies, until its sender is erased (message deleted first: %s, contact merged: %s)', async (how, revoked, merged) => {
          const f = await forwarded(), sender = await contactOf(f.from);
          if (revoked) await f.revoke();
          const run = await remove(f.from, how === 'cleared' ? 'clear' : 'delete');
          vi.stubEnv('S3_BUCKET', '');
          expect(await run()).toBe(how);
          expect(await kept(f.url)).toBe(true);
          for (const c of f.to) expect((await f.copy(c)).media_url).toBe(f.url);
          // A copy's chat that is cleared leaves the file to the other copy, and names nobody as its sender.
          await (await remove(f.to[B], 'clear'))();
          expect((await q('SELECT object_key, contact_id::text AS id FROM media_objects WHERE account_id=$1', [pair.a.accountId]))
            .find((r) => mediaObjectUrl('chat-media', r.object_key) === f.url)?.id).toBe(sender);
          let person = sender;
          if (merged) {
            [{ id: person }] = await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Same person') RETURNING id::text", [pair.a.accountId, user('owner').userId]);
            await mergeContacts({ accountId: pair.a.accountId, userId: user('admin').userId, role: 'admin' }, person, sender);
          }
          expect(await runContactErasure(pair.a.accountId, { contactId: person })).toMatchObject({ contacts: 1, mediaFiles: 1, forwardedCopies: 1 });
          expect(await kept(f.url)).toBe(false);
          expect((await f.copy(f.to[C])).media_url).toBeNull();
        });

      it('the last chat with a copy takes the file with it', async () => {
        const f = await forwarded();
        vi.stubEnv('S3_BUCKET', '');
        for (const c of [f.from, f.to[B]]) await (await remove(c, 'delete'))();
        expect(await kept(f.url)).toBe(true);
        await (await remove(f.to[C], 'clear'))();
        expect(await kept(f.url)).toBe(false);
      });

      it('does not forward a file that is about to be removed', async () => {
        const f = await forwarded();
        await q('UPDATE media_objects SET deleted_at=now() WHERE account_id=$1', [pair.a.accountId]);
        const again = await forward(user('agent'), { conversation_id: f.to[B], forward_message_id: f.photo });
        expect([again.status, again.body.code]).toEqual([409, 'file_not_stored']);
      });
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
