// Tracked chat links on PostgreSQL with the constrained roles: the click through the definer lookup, one attribution per
// message, the segment condition, counts and retention, and that nothing crosses workspaces.
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as CLICK } from '@/app/c/[code]/route';
import { GET as LIST, POST as CREATE } from '@/app/api/chat-links/route';
import { GET as DETAILS, PATCH } from '@/app/api/chat-links/[id]/route';
import { assertFilterReferences, AudienceFilterError, compileAudienceFilter, parseAudienceFilter } from '@/lib/audience/filter';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { GET as EXPORT } from '@/app/api/chat-links/export/route';
import { GET as PRINT } from '@/app/api/chat-links/print/route';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { RATE_LIMITS, rateLimitStorageKey } from '@/lib/rate-limit';
import { disconnectNumber } from '@/lib/whatsapp/number-admin';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { callRoute } from '@/test/tenancy/request-scope';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { attributeChatLink, conversationChatSource } from './attribute';
import { recordClickAndTarget, resolveChatLink } from './click';
import { UNCOUNTED_HEADER } from './config';
import { assigneeReport, bulkCreateLinks, listLinks, myLinks, TOTAL_LIMIT, updateLink } from './store';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const BASE = 'https://crm.tenancy.test/api/chat-links';
const PHONE_A = '919876543210', PHONE_B = '919876543211';
type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
let a: TenantFixture, b: TenantFixture;

async function api(user: FixtureUser, handler: Handler, method: string, id = '', body?: unknown) {
  return callRoute<{ id: string }>(handler, await signedRequest(user, method, id ? `${BASE}/${id}` : BASE, body), { id });
}
async function makeLink(t: TenantFixture, over: Record<string, unknown> = {}) {
  const res = await api(t.users.admin, CREATE, 'POST', '', { name: 'Poster', whatsappConfigId: t.whatsappConfigId, prefill: 'Hi', ...over });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.link as { id: string; code: string; url: string };
}
const asApp = <T>(t: TenantFixture, role: 'admin' | 'agent', fn: (tx: TenantTransaction) => Promise<T>) => withTenant(t.users[role].context, fn);
const asWorker = <T>(t: TenantFixture, fn: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: t.accountId, role: 'owner' }, fn, getWorkerPrisma());
const attribute = (t: TenantFixture, code: string, messageId = randomUUID(), conversationId = t.conversationId) =>
  attributeChatLink({ accountId: t.accountId, conversationId, messageId, text: `Hi (ref ${code})` });
const click = (code: string, headers: Record<string, string> = {}) => CLICK(new Request(`https://crm.tenancy.test/c/${code}`, { headers: { 'user-agent': 'iPhone Mobile', ...headers } }), { params: Promise.resolve({ code }) });

describe.skipIf(!fixtureDatabaseUrls())('tracked chat links on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
    vi.stubEnv('APP_URL', 'https://crm.tenancy.test');
    ({ a, b } = await createTenantPair({ label: 'chatlink' }));
    for (const [t, phone] of [[a, PHONE_A], [b, PHONE_B]] as const)
      await q('UPDATE whatsapp_config SET display_phone_number=$2 WHERE id=$1', [t.whatsappConfigId, phone]);
  }, 120_000);
  // Together these tests make more changes a minute than one admin may.
  beforeEach(async () => {
    await q('DELETE FROM auth_rate_limits WHERE key=ANY($1::text[])', [[a, b].map((t) => rateLimitStorageKey(`admin:chatLink:${t.users.admin.userId}`, RATE_LIMITS.adminAction.windowMs))]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('opens the workspace\'s own number and counts the click, without anything about the visitor', async () => {
    const link = await makeLink(a);
    expect(link.url).toBe(`https://crm.tenancy.test/c/${link.code}`);
    const res = await click(link.code.toLowerCase(), { referer: 'https://shop.test/menu?email=x@y.z', 'user-agent': 'iPhone Mobile', 'x-forwarded-for': '203.0.113.9' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`https://wa.me/919876543210?text=Hi%20%28ref%20${link.code}%29`);
    const rows = await q('SELECT to_jsonb(c) AS row FROM chat_link_clicks c WHERE link_id=$1', [link.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].row).toMatchObject({ account_id: a.accountId, host: 'shop.test', path: '/menu', device: 'mobile' });
    expect(JSON.stringify(rows)).not.toMatch(/203\.0\.113\.9|x@y\.z|iPhone/);
  });

  it('[TEN-01] resolves only a live code, for the worker role only', async () => {
    const link = await makeLink(a);
    expect(await resolveChatLink(link.code)).toEqual({ linkId: link.id, accountId: a.accountId });
    expect(await resolveChatLink('ZZZZZZZ')).toBeNull();
    await expect(getPrisma().$queryRaw`SELECT * FROM resolve_chat_link(${link.code})`).rejects.toThrow(/permission denied/i);
    expect((await api(a.users.admin, PATCH, 'PATCH', link.id, { archived: true })).status).toBe(200);
    expect(await resolveChatLink(link.code)).toBeNull();
    expect((await click(link.code)).status).toBe(404);
    expect((await api(a.users.admin, PATCH, 'PATCH', link.id, { archived: false })).status).toBe(200);
    expect((await click(link.code)).status).toBe(302);
  });

  it('is 404 and counts nothing once the number is gone', async () => {
    const [{ id: spare }] = await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_phone_number)
      VALUES($1,$2,$3,'1','x','connected','919000000001') RETURNING id`, [a.accountId, a.users.owner.userId, `99${Date.now()}`]);
    const link = await makeLink(a, { whatsappConfigId: spare });
    await q('DELETE FROM whatsapp_config WHERE id=$1', [spare]);
    expect(await recordClickAndTarget({ linkId: link.id, accountId: a.accountId, record: true, host: null, path: null, device: 'other' })).toBeNull();
    expect(await q('SELECT 1 FROM chat_link_clicks WHERE link_id=$1', [link.id])).toEqual([]);
    // The settings list says so, and the link can be given another number.
    const listed = (await (await api(a.users.admin, LIST, 'GET')).json()).links.find((l: { id: string }) => l.id === link.id);
    expect(listed).toMatchObject({ number: null, whatsapp_config_id: null });
    expect((await api(a.users.admin, PATCH, 'PATCH', link.id, { whatsappConfigId: a.whatsappConfigId })).status).toBe(200);
  });

  it('a number removed in Settings is gone too: no redirect, no click, not listed, not accepted', async () => {
    const [{ id: spare }] = await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_phone_number)
      VALUES($1,$2,$3,'1','x','connected','919000000002') RETURNING id`, [a.accountId, a.users.owner.userId, `98${Date.now()}`]);
    const link = await makeLink(a, { whatsappConfigId: spare });
    expect((await click(link.code)).status).toBe(302);
    await withTenant(a.users.owner.context, (tx) => disconnectNumber(tx, a.accountId, spare, a.users.owner.userId));
    expect(await q('SELECT status, access_token, display_phone_number FROM whatsapp_config WHERE id=$1', [spare]))
      .toEqual([{ status: 'disconnected', access_token: '', display_phone_number: '919000000002' }]);
    expect((await click(link.code)).status).toBe(404);
    expect(await q('SELECT 1 FROM chat_link_clicks WHERE link_id=$1', [link.id])).toHaveLength(1);
    const listed = (await (await api(a.users.admin, LIST, 'GET')).json()).links.find((l: { id: string }) => l.id === link.id);
    expect(listed.number).toBeNull();
    expect((await api(a.users.admin, CREATE, 'POST', '', { name: 'x', whatsappConfigId: spare })).status).toBe(422);
    expect((await api(a.users.admin, PATCH, 'PATCH', link.id, { whatsappConfigId: a.whatsappConfigId })).status).toBe(200);
    expect((await click(link.code)).status).toBe(302);
  });

  it('[TEN-01] gives every member the link names of their own workspace and nothing else', async () => {
    const mine = await makeLink(a), theirs = await makeLink(b);
    const res = await callRoute(LIST as Handler, await signedRequest(a.users.viewer, 'GET', `${BASE}?names=1`), { id: '' });
    const { links } = await res.json();
    expect(links).toContainEqual({ id: mine.id, name: 'Poster', archived: false });
    expect(links.map((l: { id: string }) => l.id)).not.toContain(theirs.id);
    expect((await api(a.users.viewer, LIST, 'GET')).status).toBe(403);
  });

  it('[TEN-01] keeps another workspace\'s links, numbers and tags out of the settings routes', async () => {
    const theirs = await makeLink(b);
    expect((await api(a.users.admin, PATCH, 'PATCH', theirs.id, { name: 'mine' })).status).toBe(404);
    expect((await api(a.users.admin, DETAILS, 'GET', theirs.id)).status).toBe(404);
    expect((await (await api(a.users.admin, LIST, 'GET')).json()).links.map((l: { id: string }) => l.id)).not.toContain(theirs.id);
    for (const [over, code] of [[{ whatsappConfigId: b.whatsappConfigId }, 'number_not_found'], [{ tagId: b.ids.tags }, 'tag_not_found']] as const) {
      const res = await api(a.users.admin, CREATE, 'POST', '', { name: 'x', whatsappConfigId: a.whatsappConfigId, ...over });
      expect([res.status, (await res.json()).code]).toEqual([422, code]);
    }
    for (const body of [null, {}, { name: ' ', whatsappConfigId: a.whatsappConfigId }, { name: 'x', whatsappConfigId: a.whatsappConfigId, code: 'ABC2345' },
      { name: 'x', whatsappConfigId: a.whatsappConfigId, prefill: 'y'.repeat(901) }, { name: 'x', whatsappConfigId: a.whatsappConfigId, prefill: '(ref ABC2345)' }])
      expect((await api(a.users.admin, CREATE, 'POST', '', body)).status, JSON.stringify(body)?.slice(0, 60)).toBe(400);
    expect((await api(a.users.agent, CREATE, 'POST', '', { name: 'x', whatsappConfigId: a.whatsappConfigId })).status).toBe(403);
  });

  it('[TEN-01] RLS and grants: no other workspace, no agent, no delete, no app-written clicks or attributions', async () => {
    const mine = await makeLink(a), theirs = await makeLink(b);
    await recordClickAndTarget({ linkId: theirs.id, accountId: b.accountId, record: true, host: null, path: null, device: 'mobile' });
    await attribute(b, theirs.code);
    for (const run of [(fn: (tx: TenantTransaction) => Promise<unknown>) => asApp(a, 'admin', fn), (fn: (tx: TenantTransaction) => Promise<unknown>) => asWorker(a, fn)]) {
      expect(await run((tx) => tx.$queryRaw`SELECT 1 FROM chat_links WHERE id=${theirs.id}::uuid`)).toEqual([]);
      expect(await run((tx) => tx.$queryRaw`SELECT 1 FROM chat_link_clicks WHERE link_id=${theirs.id}::uuid`)).toEqual([]);
      expect(await run((tx) => tx.$queryRaw`SELECT 1 FROM chat_link_attributions WHERE link_id=${theirs.id}::uuid`)).toEqual([]);
    }
    expect(await asApp(a, 'admin', (tx) => tx.$executeRaw`UPDATE chat_links SET name='x' WHERE id=${theirs.id}::uuid`)).toBe(0);
    const insertLink = (tx: TenantTransaction, accountId: string, code: string, tagId: string | null = null) =>
      tx.$executeRaw`INSERT INTO chat_links(account_id,code,name,tag_id) VALUES(${accountId}::uuid,${code},'x',${tagId}::uuid)`;
    await expect(asApp(a, 'admin', (tx) => insertLink(tx, b.accountId, 'AAAAAAA'))).rejects.toThrow(/row-level security/i);
    await expect(asApp(a, 'agent', (tx) => insertLink(tx, a.accountId, 'AAAAAAA'))).rejects.toThrow(/row-level security/i);
    expect(await asApp(a, 'agent', (tx) => tx.$executeRaw`UPDATE chat_links SET name='x' WHERE id=${mine.id}::uuid`)).toBe(0);
    // The key refuses another workspace's tag even without the route's own check.
    await expect(asApp(a, 'admin', (tx) => insertLink(tx, a.accountId, 'AAAAAAA', b.ids.tags))).rejects.toThrow(/foreign key/i);
    await expect(asApp(a, 'admin', (tx) => tx.$executeRaw`UPDATE chat_links SET code='AAAAAAA' WHERE id=${mine.id}::uuid`)).rejects.toThrow(/permission denied/i);
    await expect(asApp(a, 'admin', (tx) => tx.$executeRaw`DELETE FROM chat_links WHERE id=${mine.id}::uuid`)).rejects.toThrow(/permission denied/i);

    await recordClickAndTarget({ linkId: mine.id, accountId: a.accountId, record: true, host: null, path: null, device: 'mobile' });
    expect(await asApp(a, 'agent', (tx) => tx.$queryRaw`SELECT 1 FROM chat_link_clicks`)).toEqual([]);
    await expect(asApp(a, 'admin', (tx) => tx.$executeRaw`INSERT INTO chat_link_clicks(account_id,link_id,device) VALUES(${a.accountId}::uuid,${mine.id}::uuid,'other')`)).rejects.toThrow(/permission denied/i);
    await expect(asApp(a, 'admin', (tx) => tx.$executeRaw`INSERT INTO chat_link_attributions(account_id,link_id,contact_id,conversation_id,message_id)
      VALUES(${a.accountId}::uuid,${mine.id}::uuid,${a.contactId}::uuid,${a.conversationId}::uuid,${randomUUID()}::uuid)`)).rejects.toThrow(/permission denied/i);
    await expect(asWorker(a, (tx) => tx.$executeRaw`INSERT INTO chat_link_clicks(account_id,link_id,device) VALUES(${b.accountId}::uuid,${theirs.id}::uuid,'other')`)).rejects.toThrow(/row-level security/i);
  });

  it('attributes a message once, also after a redelivery, and an archived link still counts', async () => {
    const link = await makeLink(a, { tagId: a.ids.tags });
    const messageId = randomUUID();
    const match = { linkId: link.id, tagId: a.ids.tags, contactId: a.contactId };
    expect(await attribute(a, link.code, messageId)).toEqual(match);
    expect(await attribute(a, link.code, messageId)).toEqual(match);
    await api(a.users.admin, PATCH, 'PATCH', link.id, { archived: true });
    expect(await attribute(a, link.code)).toEqual(match);
    expect(await q('SELECT contact_id, conversation_id FROM chat_link_attributions WHERE link_id=$1', [link.id]))
      .toEqual(Array(2).fill({ contact_id: a.contactId, conversation_id: a.conversationId }));
    expect(await conversationChatSource(a.users.viewer.context, a.conversationId)).toMatchObject({ name: 'Poster' });
    await expect(conversationChatSource(b.users.owner.context, a.conversationId)).rejects.toThrow();
  });

  it('[TEN-01] never attributes another workspace\'s code', async () => {
    const theirs = await makeLink(b);
    expect(await attribute(a, theirs.code)).toBeNull();
    // Nor this workspace's code on another workspace's conversation.
    const mine = await makeLink(a);
    await attribute(a, mine.code, randomUUID(), b.conversationId);
    expect(await q('SELECT 1 FROM chat_link_attributions WHERE link_id=ANY($1::uuid[])', [[theirs.id, mine.id]])).toEqual([]);
  });

  it('the inbound job stores the link and adds its tag once', async () => {
    const [{ id: tagId }] = await q<{ id: string }>("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,'From poster') RETURNING id", [a.accountId, a.users.owner.userId]);
    const link = await makeLink(a, { tagId });
    const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
      VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [a.accountId, a.conversationId, `Hi (ref ${link.code})`, `wamid.${randomUUID()}`]);
    const payload = { kind: 'message' as const, accountId: a.accountId, userId: a.users.owner.userId, conversationId: a.conversationId, contactId: a.contactId, messageId,
      metaMessageId: `wamid.${messageId}`, contentType: 'text', contentText: `Hi (ref ${link.code})`, interactiveReplyId: null,
      wasConversationCreated: false, wasContactCreated: false, isFirstInboundMessage: false };
    await processInboundActions(payload);
    await processInboundActions(payload);
    expect(await q('SELECT message_id FROM chat_link_attributions WHERE link_id=$1', [link.id])).toEqual([{ message_id: messageId }]);
    expect(await q('SELECT 1 FROM contact_tags WHERE contact_id=$1 AND tag_id=$2', [a.contactId, tagId])).toHaveLength(1);
    expect(await q("SELECT status FROM inbound_action_steps WHERE message_id=$1 AND stage='chat_link_tag'", [messageId])).toEqual([{ status: 'completed' }]);
    // Deleting the tag leaves the link.
    await q('DELETE FROM contact_tags WHERE tag_id=$1', [tagId]);
    await q('DELETE FROM tags WHERE id=$1', [tagId]);
    expect(await q('SELECT tag_id FROM chat_links WHERE id=$1', [link.id])).toEqual([{ tag_id: null }]);
  });

  it('finds contacts by link in a segment, and refuses another workspace\'s link', async () => {
    const link = await makeLink(a), theirs = await makeLink(b);
    const [{ id: other }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,'+919111111111') RETURNING id", [a.accountId, a.users.owner.userId]);
    await attribute(a, link.code);
    const match = (op: string, linkIds: string[]) => asApp(a, 'agent', async (tx) => {
      const filter = parseAudienceFilter({ conditions: [{ field: 'chat_link', op, linkIds }] });
      await assertFilterReferences(tx, a.accountId, filter);
      return (await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM contacts c WHERE ${compileAudienceFilter(a.accountId, filter)}`).map((r) => r.id);
    });
    expect(await match('came_any', [link.id])).toEqual([a.contactId]);
    expect(await match('came_any', [])).toEqual([a.contactId]);
    expect(await match('came_none', [link.id])).toContain(other);
    expect(await match('came_none', [link.id])).not.toContain(a.contactId);
    await expect(match('came_any', [theirs.id])).rejects.toBeInstanceOf(AudienceFilterError);
  });

  it('counts people, not robots, and the sweep removes only clicks older than 90 days', async () => {
    const link = await makeLink(a);
    for (const agent of ['iPhone Mobile', 'Windows NT 10.0', 'Googlebot/2.1']) expect((await click(link.code, { 'user-agent': agent })).status).toBe(302);
    await q("INSERT INTO chat_link_clicks(account_id,link_id,device,clicked_at) VALUES($1,$2,'mobile',now()-interval '91 days'),($1,$2,'mobile',now()-interval '89 days')", [a.accountId, link.id]);
    await attribute(a, link.code);
    await attribute(a, link.code);
    await q("UPDATE chat_link_attributions SET created_at=now()-interval '200 days' WHERE link_id=$1", [link.id]);
    const row = async () => (await asApp(a, 'admin', (tx) => listLinks(tx, a.accountId))).find((l) => l.id === link.id);
    expect(await row()).toMatchObject({ clicks_90d: 3, chats: 1, contacts: 1 });
    const details = await (await api(a.users.admin, DETAILS, 'GET', link.id)).json();
    expect(details.devices).toEqual([{ device: 'mobile', clicks: 2 }, { device: 'desktop', clicks: 1 }]);
    expect(details.days.reduce((n: number, d: { clicks: number }) => n + d.clicks, 0)).toBe(2);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await runDataRetentionSweep();
    expect(await q('SELECT 1 FROM chat_link_clicks WHERE link_id=$1', [link.id])).toHaveLength(3);
    expect(await row()).toMatchObject({ clicks_90d: 3, chats: 1, contacts: 1 });
  });

  it('a flooded link can be archived without being counted, and the list stops counting at 10,000', async () => {
    const link = await makeLink(a);
    await q(`INSERT INTO chat_link_clicks(account_id,link_id,device,clicked_at) SELECT $1,$2,'mobile',now()-g*interval '1 second' FROM generate_series(1,10050) g`, [a.accountId, link.id]);
    const sent: string[] = [];
    const res = await asApp(a, 'admin', (tx) => updateLink(new Proxy(tx, { get: (target, key) => key !== '$queryRaw' ? Reflect.get(target, key)
      : (sql: TemplateStringsArray, ...values: unknown[]) => { const query = Prisma.sql(sql, ...values); sent.push(query.sql); return target.$queryRaw(query); } }),
    { ...a.users.admin.context, userId: a.users.admin.userId }, link.id, { archived: true }));
    expect(res).toMatchObject({ id: link.id, archived_at: expect.any(String) });
    expect(res).not.toHaveProperty('clicks_90d');
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.join()).not.toMatch(/chat_link_(clicks|attributions)/);
    const row = (await asApp(a, 'admin', (tx) => listLinks(tx, a.accountId))).find((l) => l.id === link.id);
    expect(row).toMatchObject({ clicks_90d: 10_001, last_click_at: expect.any(String) });
  });

  it('a visitor over the limit reaches WhatsApp on the real database without a click', async () => {
    const link = await makeLink(a);
    const res = await click(link.code, { [UNCOUNTED_HEADER]: '1' });
    expect([res.status, res.headers.get('location')]).toEqual([302, `https://wa.me/919876543210?text=Hi%20%28ref%20${link.code}%29`]);
    expect((await click('ZZZZZZY', { [UNCOUNTED_HEADER]: '1' })).status).toBe(404);
    expect(await q('SELECT 1 FROM chat_link_clicks WHERE link_id=$1', [link.id])).toEqual([]);
  });

  describe('links that open a web address (backlog 299)', () => {
    const MENU = 'https://example.com/menu', NEW = 'https://example.org/new-menu';
    const on = (value = 'true') => vi.stubEnv('QR_WEB_LINKS_ENABLED', value);
    const makeWeb = async (t: TenantFixture, webUrl = MENU) => {
      const res = await api(t.users.admin, CREATE, 'POST', '', { name: 'Menu', webUrl });
      const body = await res.json();
      expect(res.status, JSON.stringify(body)).toBe(201);
      return body.link as { id: string; code: string; url: string; web_url: string };
    };
    const patch = (id: string, body: unknown, user = a.users.admin) => api(user, PATCH, 'PATCH', id, body);
    const stored = async (id: string) => (await q('SELECT web_url, whatsapp_config_id, prefill, tag_id, assign_to, archived_at IS NOT NULL AS archived, code FROM chat_links WHERE id=$1', [id]))[0];
    const listed = async (id: string) => (await (await api(a.users.admin, LIST, 'GET')).json()).links.find((l: { id: string }) => l.id === id);
    const page = async (handler: () => Promise<Response>) => (await callRoute(handler as unknown as Handler, await signedRequest(a.users.admin, 'GET', BASE), { id: '' })).text();
    beforeEach(() => on());
    afterAll(() => on(''));

    it('keeps its code when the address changes, counts its clicks and writes no address to the audit log', async () => {
      const link = await makeWeb(a);
      expect(link).toMatchObject({ web_url: MENU, whatsapp_config_id: null, number: null, prefill: '', tag_id: null, assign_to: null });
      const first = await click(link.code, { referer: 'https://shop.test/page?email=x@y.z' });
      expect([first.status, first.headers.get('location')]).toEqual([302, MENU]);
      const changed = await patch(link.id, { webUrl: NEW });
      expect([changed.status, (await changed.json()).link]).toEqual([200, expect.objectContaining({ code: link.code, url: link.url, web_url: NEW, name: 'Menu' })]);
      expect((await click(link.code)).headers.get('location')).toBe(NEW);
      expect((await patch(link.id, { name: 'Lunch', webUrl: NEW })).status).toBe(200);
      expect(await listed(link.id)).toMatchObject({ name: 'Lunch', web_url: NEW, clicks_90d: 2, chats: 0 });
      const details = await (await api(a.users.admin, DETAILS, 'GET', link.id)).json();
      expect(details.devices).toEqual([{ device: 'mobile', clicks: 2 }]);
      expect(details.pages).toContainEqual({ host: 'shop.test', path: '/page', clicks: 1 });
      expect(await q('SELECT action, metadata, user_id FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY created_at', [a.accountId, link.id])).toEqual([
        { action: 'chat_link.created', metadata: {}, user_id: a.users.admin.userId },
        { action: 'chat_link.updated', metadata: { web_address_changed: true }, user_id: a.users.admin.userId },
        { action: 'chat_link.updated', metadata: {}, user_id: a.users.admin.userId }]);
    });

    it('can be archived and brought back', async () => {
      const link = await makeWeb(a);
      expect((await patch(link.id, { archived: true })).status).toBe(200);
      expect((await click(link.code)).status).toBe(404);
      expect((await patch(link.id, { archived: false })).status).toBe(200);
      expect((await click(link.code)).headers.get('location')).toBe(MENU);
    });

    it('refuses a bad address, and a number, message, tag or assignment beside it', async () => {
      for (const webUrl of ['http://example.com', 'https://127.0.0.1/', 'https://localhost/', 'https://a:b@example.com/', 'https://crm.tenancy.test/c/ABC2345']) {
        const res = await api(a.users.admin, CREATE, 'POST', '', { name: 'x', webUrl });
        expect([res.status, (await res.json()).code], webUrl).toEqual([400, 'web_address']);
      }
      const link = await makeWeb(a), chat = await makeLink(a);
      const bad = await patch(link.id, { webUrl: 'https://10.0.0.1/' });
      expect([bad.status, (await bad.json()).code]).toEqual([400, 'web_address']);
      const extras = [{ whatsappConfigId: a.whatsappConfigId }, { prefill: 'Hi' }, { tagId: a.ids.tags }, { assignTo: { mode: 'member', user_id: a.users.agent.userId } }, { assignMode: 'always' }];
      for (const extra of extras) {
        expect((await api(a.users.admin, CREATE, 'POST', '', { name: 'x', webUrl: MENU, ...extra })).status, JSON.stringify(extra)).toBe(400);
        expect((await patch(link.id, extra)).status, JSON.stringify(extra)).toBe(400);
      }
      // What a link opens is fixed: neither kind turns into the other, nor loses its address.
      for (const body of [{ webUrl: null }, { webUrl: '' }]) expect((await patch(link.id, body)).status).toBe(400);
      expect((await patch(chat.id, { webUrl: MENU })).status).toBe(400);
      await q('UPDATE chat_links SET whatsapp_config_id=NULL WHERE id=$1', [chat.id]);
      expect((await patch(chat.id, { webUrl: MENU })).status).toBe(400);
      expect(await stored(link.id)).toMatchObject({ web_url: MENU, whatsapp_config_id: null, prefill: '', tag_id: null, assign_to: null });
      expect(await stored(chat.id)).toMatchObject({ web_url: null });
    });

    it('[TEN-01] is for admins of its own workspace only', async () => {
      const mine = await makeWeb(a), theirs = await makeWeb(b);
      for (const user of [a.users.agent, a.users.viewer]) {
        expect((await api(user, CREATE, 'POST', '', { name: 'x', webUrl: MENU })).status).toBe(403);
        expect((await patch(mine.id, { webUrl: NEW }, user)).status).toBe(403);
      }
      expect((await patch(theirs.id, { webUrl: NEW })).status).toBe(404);
      expect((await api(a.users.admin, DETAILS, 'GET', theirs.id)).status).toBe(404);
      expect(await listed(theirs.id)).toBeUndefined();
      // The database says the same without the routes.
      expect(await asApp(a, 'agent', (tx) => tx.$executeRaw`UPDATE chat_links SET web_url=${NEW} WHERE id=${mine.id}::uuid`)).toBe(0);
      expect(await asApp(a, 'admin', (tx) => tx.$executeRaw`UPDATE chat_links SET web_url=${NEW} WHERE id=${theirs.id}::uuid`)).toBe(0);
      await expect(asWorker(a, (tx) => tx.$executeRaw`UPDATE chat_links SET web_url=${NEW} WHERE id=${mine.id}::uuid`)).rejects.toThrow(/permission denied/i);
      expect([(await stored(mine.id)).web_url, (await stored(theirs.id)).web_url]).toEqual([MENU, MENU]);
    });

    it('the database refuses a number, message, tag or assignment on a web link, and anything but https', async () => {
      const link = await makeWeb(a), chat = await makeLink(a);
      for (const [column, value] of [['whatsapp_config_id', a.whatsappConfigId], ['prefill', 'Hi'], ['tag_id', a.ids.tags],
        ['assign_to', JSON.stringify({ mode: 'member', user_id: a.users.agent.userId })], ['web_url', 'http://example.com/'], ['web_url', ''], ['web_url', `https://example.com/${'a'.repeat(2030)}`]] as const)
        await expect(q(`UPDATE chat_links SET ${column}=$2 WHERE id=$1`, [link.id, value]), column).rejects.toThrow(/chat_links_web_url_check/);
      await expect(q('UPDATE chat_links SET web_url=$2 WHERE id=$1', [chat.id, MENU])).rejects.toThrow(/chat_links_web_url_check/);
      expect(await q("SELECT convalidated FROM pg_constraint WHERE conname='chat_links_web_url_check'")).toEqual([{ convalidated: true }]);
    });

    it('checks an address again before it opens, so one written around the routes stays closed', async () => {
      const link = await makeWeb(a);
      await q("UPDATE chat_links SET web_url='https://127.0.0.1/' WHERE id=$1", [link.id]);
      expect((await click(link.code)).status).toBe(404);
      expect((await click(link.code, { [UNCOUNTED_HEADER]: '1' })).status).toBe(404);
      expect(await q('SELECT 1 FROM chat_link_clicks WHERE link_id=$1', [link.id])).toEqual([]);
    });

    it('stays closed while staff have suspended the workspace or it is being deleted, not for an unpaid bill, and opens again after', async () => {
      const link = await makeWeb(b);
      const uncounted = async () => (await click(link.code, { [UNCOUNTED_HEADER]: '1' })).status;
      try {
        await q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [b.accountId]);
        expect([(await click(link.code)).status, await uncounted()]).toEqual([404, 404]);
        expect(await q('SELECT 1 FROM chat_link_clicks WHERE link_id=$1', [link.id])).toEqual([]);
        await q('DELETE FROM account_lifecycle WHERE account_id=$1', [b.accountId]);
        await q("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now() + interval '30 days')", [b.accountId]);
        expect((await click(link.code)).status).toBe(404);
        await q('DELETE FROM account_lifecycle WHERE account_id=$1', [b.accountId]);
        expect((await click(link.code)).headers.get('location')).toBe(MENU);
        await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'basic','suspended')", [b.accountId]);
        expect((await click(link.code)).status).toBe(302);
      } finally {
        await q('DELETE FROM account_lifecycle WHERE account_id=$1', [b.accountId]);
        await q('DELETE FROM account_subscriptions WHERE account_id=$1', [b.accountId]);
        await q('DELETE FROM chat_links WHERE id=$1', [link.id]);
      }
    });

    it('is on the CSV and the QR sheet, and nowhere a link means a chat', async () => {
      const link = await makeWeb(a), context = a.users.admin.context;
      expect(await page(EXPORT)).toContain(`"${link.url}"`);
      expect(await page(EXPORT)).toContain(`"${MENU}"`);
      expect(await page(PRINT)).toContain(link.url);
      const names = await (await callRoute(LIST as Handler, await signedRequest(a.users.viewer, 'GET', `${BASE}?names=1`), { id: '' })).json();
      expect(names.links.map((l: { id: string }) => l.id)).not.toContain(link.id);
      expect((await asApp(a, 'admin', (tx) => myLinks(tx, a.accountId, a.users.admin.userId))).map((l) => l.id)).not.toContain(link.id);
      const nobody = async () => (await asApp(a, 'admin', (tx) => assigneeReport(tx, a.accountId))).find((row) => row.kind === 'none');
      const before = await nobody();
      await click((await makeWeb(a)).code);
      expect(await nobody()).toEqual(before);
      const filter = parseAudienceFilter({ conditions: [{ field: 'chat_link', op: 'came_none', linkIds: [link.id] }] });
      await expect(asApp(a, 'agent', (tx) => assertFilterReferences(tx, a.accountId, filter))).rejects.toBeInstanceOf(AudienceFilterError);
      // Its code typed into a chat attributes nothing.
      expect(await attribute(a, link.code)).toBeNull();
      expect(await q('SELECT 1 FROM chat_link_attributions WHERE link_id=$1', [link.id])).toEqual([]);
      // Bulk links are made for everybody, whatever web links there are.
      const bulk = await withTenant(context, (tx) => bulkCreateLinks(tx, { ...context, userId: a.users.admin.userId }, { target: 'members', whatsappConfigId: a.whatsappConfigId }));
      expect(bulk.created).toBeGreaterThan(0);
    });

    it('with the switch off: none is made, changed, listed or opened, WhatsApp links work as before, and it all comes back', async () => {
      const link = await makeWeb(a), chat = await makeLink(a);
      on('');
      const made = await api(a.users.admin, CREATE, 'POST', '', { name: 'x', webUrl: MENU });
      expect([made.status, (await made.json()).code]).toEqual([400, 'invalid']);
      expect((await patch(chat.id, { webUrl: MENU })).status).toBe(400);
      for (const body of [{ webUrl: NEW }, { name: 'x' }, { archived: true }]) expect((await patch(link.id, body)).status).toBe(404);
      expect((await api(a.users.admin, DETAILS, 'GET', link.id)).status).toBe(404);
      expect(await listed(link.id)).toBeUndefined();
      expect(await listed(chat.id)).toMatchObject({ web_url: null, number: PHONE_A });
      expect(await page(EXPORT)).not.toMatch(/example\.com|Web address/);
      expect(await page(PRINT)).not.toContain(link.url);
      expect((await click(link.code)).status).toBe(404);
      expect((await click(link.code, { [UNCOUNTED_HEADER]: '1' })).status).toBe(404);
      expect((await click(chat.code)).headers.get('location')).toContain(`https://wa.me/${PHONE_A}`);
      expect((await patch(chat.id, { name: 'Still works' })).status).toBe(200);
      on();
      expect(await listed(link.id)).toMatchObject({ name: 'Menu', web_url: MENU });
      expect((await click(link.code)).headers.get('location')).toBe(MENU);
    });
  });

  it('stops at 200 links in use, web links included, and an archived one can only come back when there is room', async () => {
    const [{ id }] = await q<{ id: string }>("INSERT INTO chat_links(account_id,code,name,archived_at) VALUES($1,'BBBBBBB','old',now()) RETURNING id", [b.accountId]);
    await q(`INSERT INTO chat_links(account_id,code,name) SELECT $1, 'C' || translate(lpad(g::text,6,'0'),'01','XY'), 'fill'
      FROM generate_series(1, 200 - (SELECT count(*)::int FROM chat_links WHERE account_id=$1 AND archived_at IS NULL)) g`, [b.accountId]);
    expect((await api(b.users.admin, CREATE, 'POST', '', { name: 'x', whatsappConfigId: b.whatsappConfigId })).status).toBe(409);
    vi.stubEnv('QR_WEB_LINKS_ENABLED', 'true');
    expect((await api(b.users.admin, CREATE, 'POST', '', { name: 'x', webUrl: 'https://example.com/' })).status).toBe(409);
    vi.stubEnv('QR_WEB_LINKS_ENABLED', '');
    expect((await api(b.users.admin, PATCH, 'PATCH', id, { archived: false })).status).toBe(409);
    expect((await api(b.users.admin, PATCH, 'PATCH', id, { name: 'renamed' })).status).toBe(200);
    // Archived ones count towards the total, so the list and the CSV never drop one.
    await q('UPDATE chat_links SET archived_at=now() WHERE account_id=$1', [b.accountId]);
    await q(`INSERT INTO chat_links(account_id,code,name,archived_at) SELECT $1, 'D' || translate(lpad(g::text,6,'0'),'01','XY'), 'fill', now()
      FROM generate_series(1, $2::int - (SELECT count(*)::int FROM chat_links WHERE account_id=$1)) g`, [b.accountId, TOTAL_LIMIT]);
    const full = await api(b.users.admin, CREATE, 'POST', '', { name: 'x', whatsappConfigId: b.whatsappConfigId });
    expect([full.status, (await full.json()).code]).toEqual([409, 'total_limit']);
    expect((await api(b.users.admin, PATCH, 'PATCH', id, { archived: false })).status).toBe(200);
  });

  it('attributions go with their contact', async () => {
    const link = await makeLink(a, {});
    const [{ id: contactId }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,'+919222222222') RETURNING id", [a.accountId, a.users.owner.userId]);
    const [{ id: conversationId }] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,status) VALUES($1,$2,$3,'open') RETURNING id", [a.accountId, a.users.owner.userId, contactId]);
    await attribute(a, link.code, randomUUID(), conversationId);
    expect(await q('SELECT contact_id FROM chat_link_attributions WHERE link_id=$1', [link.id])).toEqual([{ contact_id: contactId }]);
    await q('DELETE FROM contacts WHERE id=$1', [contactId]);
    expect(await q('SELECT 1 FROM chat_link_attributions WHERE link_id=$1', [link.id])).toEqual([]);
  });
});
