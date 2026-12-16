// V1.2 website chat, wave 2, on PostgreSQL: the visitor side (sessions, one-transaction ingest,
// listing and read marks), the inbound.actions branch (routing, alerts, webchat-only webhooks, nothing
// automatic), the widened webhook channel check, contact merge, retention, and the grants that keep
// the app role away from visitor tokens.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { MergeError, mergeContacts, previewMerge } from '@/lib/contacts/merge';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { createRoutingRule, deleteRoutingRule, RoutingRuleError } from '@/lib/inbox/routing';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { InboundActionsPayload } from '@/lib/whatsapp/ingest';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import {
  ingestWebchatMessage, listVisitorMessages, markVisitorRead, openSession, sweepWebchatOrphans, WebchatPublicError,
} from './ingest';
import { parsePageUrl } from './page-url';
import { visitorTokenHash } from './visitor-token';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

let a: TenantFixture, b: TenantFixture;
interface Widget { accountId: string; widgetId: string }
let wA: Widget, wA2: Widget, wB: Widget;
const page = parsePageUrl('https://shop.example.com/pricing?utm_source=google#top')!;
const key = () => `wk_${randomBytes(18).toString('base64url')}`;

async function widget(t: TenantFixture, domains = ['shop.example.com']): Promise<Widget> {
  const [row] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
    [t.accountId, `W ${randomUUID().slice(0, 8)}`, key(), domains]);
  return { accountId: t.accountId, widgetId: row.id };
}
async function visitor(w: Widget): Promise<string> {
  const opened = await openSession({ ...w, tokenHash: null, page, referrerHost: 'google.com' });
  return visitorTokenHash(opened.visitorToken!);
}
const send = (w: Widget, tokenHash: string, text = 'Hello there', clientMessageId: string = randomUUID()) =>
  ingestWebchatMessage({ ...w, tokenHash, clientMessageId, text });
/** The widget key listVisitorMessages puts in file links (text rows carry none). */
const LIST_KEY = 'wk_abcdefghijklmnopqrstuvwx';
const refusal = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) =>
  e instanceof WebchatPublicError ? e.code : e instanceof PlanLimitError ? 'not_found' : e instanceof MergeError ? e.code : `error:${String(e)}`);
const visitorRow = async (tokenHash: string) =>
  (await q<{ id: string; contact_id: string | null }>('SELECT id, contact_id FROM web_visitors WHERE token_hash=$1', [tokenHash]))[0];
async function override(t: TenantFixture, features: Record<string, boolean>) {
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, $2::jsonb, '{}'::jsonb, 'web chat w2 test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId, JSON.stringify(features)]);
}
const queuedJob = async (messageId: string) => (await q<{ payload: InboundActionsPayload }>(
  "SELECT payload FROM jobs WHERE type='inbound.actions' AND dedupe_key=$1", [`inbound:${messageId}`]))[0]?.payload;

describe.skipIf(!databases)('website chat visitor API on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    process.env.WEBCHAT_ENABLED = 'true';
    ({ a, b } = await createTenantPair({ label: 'webchat-w2' }));
    for (const t of [a, b]) await override(t, { web_chat: true, api_access: true });
    wA = await widget(a);
    wA2 = await widget(a);
    wB = await widget(b);
  });

  afterEach(async () => {
    await q("DROP TRIGGER IF EXISTS webchat_w2_boom ON messages");
  });

  afterAll(async () => {
    delete process.env.WEBCHAT_ENABLED;
    if (databases) {
      await q('DROP FUNCTION IF EXISTS webchat_w2_boom()').catch(() => undefined);
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a?.accountId, b?.accountId].filter(Boolean)]).catch(() => undefined);
      await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean) as string[]);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('(a) a first message creates one phone-less contact, one web chat, one message and one job, all in one transaction', async () => {
    const token = await visitor(wA);
    // A failure after the contact insert rolls everything back.
    await q(`CREATE OR REPLACE FUNCTION webchat_w2_boom() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.content_text = 'boom' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$`);
    await q('CREATE TRIGGER webchat_w2_boom BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION webchat_w2_boom()');
    expect(await refusal(send(wA, token, 'boom'))).toMatch(/^error:/);
    expect((await visitorRow(token)).contact_id).toBeNull();
    await q('DROP TRIGGER webchat_w2_boom ON messages');

    const clientId = randomUUID();
    const stored = await send(wA, token, 'Hi, do you ship?', clientId);
    expect(stored.duplicate).toBe(false);
    const v = await visitorRow(token);
    const [contact] = await q<{ phone: string; name: string | null; user_id: string }>('SELECT phone, name, user_id FROM contacts WHERE id=$1', [v.contact_id]);
    const [owner] = await q<{ owner_user_id: string }>('SELECT owner_user_id FROM accounts WHERE id=$1', [a.accountId]);
    expect(contact).toEqual({ phone: '', name: null, user_id: owner.owner_user_id });
    const conversations = await q<Record<string, unknown>>(`SELECT id, channel, web_widget_id, whatsapp_config_id, instagram_account_id, user_id
      FROM conversations WHERE contact_id=$1`, [v.contact_id]);
    expect(conversations).toEqual([{ id: expect.any(String), channel: 'webchat', web_widget_id: wA.widgetId, whatsapp_config_id: null,
      instagram_account_id: null, user_id: owner.owner_user_id }]);
    const messages = await q<{ id: string; message_id: string; sender_type: string }>(
      'SELECT id, message_id, sender_type FROM messages WHERE conversation_id=$1', [conversations[0].id]);
    expect(messages).toEqual([{ id: stored.messageId, message_id: `wc_${clientId}`, sender_type: 'customer' }]);
    const job = await queuedJob(stored.messageId);
    expect(job).toMatchObject({ kind: 'message', wasContactCreated: true, wasConversationCreated: true, contentText: 'Hi, do you ship?' });
    const sessions = await q('SELECT contact_id, conversation_id FROM web_chat_sessions WHERE web_visitor_id=$1', [v.id]);
    expect(sessions).toEqual([{ contact_id: v.contact_id, conversation_id: conversations[0].id }]);
  });

  it('(b) the same client_message_id again is one message and one job', async () => {
    const token = await visitor(wA);
    const clientId = randomUUID();
    const first = await send(wA, token, 'once', clientId);
    const again = await send(wA, token, 'once', clientId);
    expect(again).toEqual({ messageId: first.messageId, at: expect.any(Date), duplicate: true });
    expect(again.at.getTime()).toBe((await q<{ created_at: Date }>('SELECT created_at FROM messages WHERE id=$1', [first.messageId]))[0].created_at.getTime());
    const v = await visitorRow(token);
    expect(await q('SELECT 1 FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.contact_id=$1', [v.contact_id])).toHaveLength(1);
    expect(await q("SELECT 1 FROM jobs WHERE dedupe_key=$1", [`inbound:${first.messageId}`])).toHaveLength(1);
  });

  it('(c) ten concurrent first messages from one visitor make one contact, one conversation and ten messages', async () => {
    const token = await visitor(wA);
    await Promise.all(Array.from({ length: 10 }, (_, i) => send(wA, token, `burst ${i}`)));
    const v = await visitorRow(token);
    expect(await q('SELECT 1 FROM contacts WHERE id=$1', [v.contact_id])).toHaveLength(1);
    const conversations = await q<{ id: string }>("SELECT id FROM conversations WHERE contact_id=$1 AND channel='webchat'", [v.contact_id]);
    expect(conversations).toHaveLength(1);
    expect(await q('SELECT 1 FROM messages WHERE conversation_id=$1', [conversations[0].id])).toHaveLength(10);
  });

  it('(d) a second message reuses the contact and conversation and re-opens a closed chat', async () => {
    const token = await visitor(wA);
    await send(wA, token, 'first');
    const v = await visitorRow(token);
    const [conversation] = await q<{ id: string }>("SELECT id FROM conversations WHERE contact_id=$1", [v.contact_id]);
    await q("UPDATE conversations SET status='closed' WHERE id=$1", [conversation.id]);
    const second = await send(wA, token, 'second');
    expect((await visitorRow(token)).contact_id).toBe(v.contact_id);
    expect((await q<{ status: string }>('SELECT status FROM conversations WHERE id=$1', [conversation.id]))[0].status).toBe('open');
    expect((await queuedJob(second.messageId))).toMatchObject({ wasContactCreated: false, wasConversationCreated: false });
  });

  it('(e) a token only ever reads or marks its own chat', async () => {
    const tokenA = await visitor(wA);
    const tokenSameWorkspace = await visitor(wA2);
    const tokenOther = await visitor(wB);
    await send(wA, tokenA, 'mine');
    await send(wA2, tokenSameWorkspace, 'theirs');
    await send(wB, tokenOther, 'elsewhere');
    const mine = await listVisitorMessages({ key: LIST_KEY, ...wA, tokenHash: tokenA, after: null });
    expect(mine.map((m) => m.text)).toEqual(['mine']);
    // A token used with another widget's key (same or other workspace) is unknown there.
    expect(await refusal(listVisitorMessages({ key: LIST_KEY, ...wA2, tokenHash: tokenA, after: null }))).toBe('unauthorized');
    expect(await refusal(listVisitorMessages({ key: LIST_KEY, ...wB, tokenHash: tokenA, after: null }))).toBe('unauthorized');
    expect(await refusal(listVisitorMessages({ key: LIST_KEY, accountId: b.accountId, widgetId: wA.widgetId, tokenHash: tokenA, after: null }))).toBe('unauthorized');
    expect(await refusal(send(wB, tokenA))).toBe('unauthorized');
    expect(await refusal(markVisitorRead({ ...wA2, tokenHash: tokenA }))).toBe('unauthorized');
  });

  it('(f) a disabled, deleted, unplanned or suspended widget refuses sessions and messages and writes nothing', async () => {
    const w = await widget(a);
    const token = await visitor(w);
    const before = await q<{ n: number }>('SELECT count(*)::int AS n FROM web_visitors WHERE web_widget_id=$1', [w.widgetId]);
    const tryAll = async () => [await refusal(openSession({ ...w, tokenHash: null, page, referrerHost: null })), await refusal(send(w, token))];
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [w.widgetId]);
    expect(await tryAll()).toEqual(['not_found', 'not_found']);
    await q('UPDATE web_widgets SET enabled=true, deleted_at=now() WHERE id=$1', [w.widgetId]);
    expect(await tryAll()).toEqual(['not_found', 'not_found']);
    await q('UPDATE web_widgets SET deleted_at=NULL WHERE id=$1', [w.widgetId]);
    await override(a, { web_chat: false, api_access: true });
    expect(await tryAll()).toEqual(['not_found', 'not_found']);
    await override(a, { web_chat: true, api_access: true });
    await q(`INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email)
      VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')`, [a.accountId]);
    try {
      expect(await tryAll()).toEqual(['not_found', 'not_found']);
    } finally {
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]);
    }
    expect(await q<{ n: number }>('SELECT count(*)::int AS n FROM web_visitors WHERE web_widget_id=$1', [w.widgetId])).toEqual(before);
    expect((await visitorRow(token)).contact_id).toBeNull();
  });

  it('(g) listing: fixed fields, text only, team rows that went out, `after` with the 5 s overlap', async () => {
    const token = await visitor(wA);
    const first = await send(wA, token, 'question');
    const v = await visitorRow(token);
    const [{ id: conversationId }] = await q<{ id: string }>('SELECT id FROM conversations WHERE contact_id=$1', [v.contact_id]);
    const team = async (status: string, text: string, type = 'text', secondsAgo = 0) => (await q<{ id: string }>(
      `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
       VALUES($1,$2,'agent',$3,$4,$5,now() - make_interval(secs => $6)) RETURNING id`, [a.accountId, conversationId, type, text, status, secondsAgo]))[0].id;
    const sent = await team('sent', 'answer');
    await team('failed', 'never seen');
    await team('sending', 'not yet');
    // v1.2-w3: a file row is listed only with a chat-media link; this one has none.
    await team('delivered', 'a photo', 'image');
    const old = await team('read', 'long ago', 'text', 600);
    const all = await listVisitorMessages({ key: LIST_KEY, ...wA, tokenHash: token, after: null });
    expect(all.map((m) => [m.from, m.text])).toEqual([['team', 'long ago'], ['visitor', 'question'], ['team', 'answer']]);
    for (const m of all) expect(Object.keys(m).sort()).toEqual(['at', 'from', 'id', 'text']);
    const after = await listVisitorMessages({ key: LIST_KEY, ...wA, tokenHash: token, after: first.messageId });
    expect(after.map((m) => m.id)).toEqual([first.messageId, sent]);
    expect(after.map((m) => m.id)).not.toContain(old);
    const other = await visitor(wA);
    await send(wA, other, 'someone else');
    const [otherMessage] = await q<{ id: string }>(`SELECT m.id FROM messages m JOIN web_visitors v ON v.contact_id IS NOT NULL
      JOIN conversations c ON c.contact_id=v.contact_id AND c.id=m.conversation_id WHERE v.token_hash=$1`, [other]);
    expect(await refusal(listVisitorMessages({ key: LIST_KEY, ...wA, tokenHash: token, after: otherMessage.id }))).toBe('invalid');
    expect(await listVisitorMessages({ key: LIST_KEY, ...wA, tokenHash: await visitor(wA), after: null })).toEqual([]);
  });

  it('(g2) `after` paging always advances through a burst of more than 50 rows inside the overlap', async () => {
    const token = await visitor(wA);
    const first = await send(wA, token, 'start');
    const v = await visitorRow(token);
    const [{ id: conversationId }] = await q<{ id: string }>('SELECT id FROM conversations WHERE contact_id=$1', [v.contact_id]);
    const burst = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
      SELECT $1,$2,'agent','text','burst '||g,'sent',now() + make_interval(secs => g / 1000.0) FROM generate_series(1,120) g RETURNING id`,
      [a.accountId, conversationId]);
    const seen = new Set<string>();
    let cursor = first.messageId;
    for (let page = 0; page < 6 && seen.size < burst.length; page++) {
      const rows = await listVisitorMessages({ key: LIST_KEY, ...wA, tokenHash: token, after: cursor });
      for (const row of rows) if (row.id !== first.messageId) seen.add(row.id);
      cursor = rows[rows.length - 1].id;
    }
    expect(seen.size).toBe(burst.length);
  });

  it('(h) read marks flip the visitor\'s own team rows only', async () => {
    const token = await visitor(wA);
    const otherToken = await visitor(wA);
    await send(wA, token, 'hi');
    await send(wA, otherToken, 'hi');
    const conversationOf = async (t: string) => (await q<{ id: string }>(
      'SELECT c.id FROM conversations c JOIN web_visitors v ON v.contact_id=c.contact_id WHERE v.token_hash=$1', [t]))[0].id;
    const insert = async (conversationId: string) => (await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,
      content_type,content_text,status) VALUES($1,$2,'agent','text','reply','sent') RETURNING id`, [a.accountId, conversationId]))[0].id;
    const mine = await insert(await conversationOf(token));
    const theirs = await insert(await conversationOf(otherToken));
    expect(await markVisitorRead({ ...wA, tokenHash: token })).toBe(1);
    expect(await markVisitorRead({ ...wA, tokenHash: token })).toBe(0);
    const rows = await q<{ id: string; status: string; read: boolean; delivered: boolean }>(
      'SELECT id, status, read_at IS NOT NULL AS read, delivered_at IS NOT NULL AS delivered FROM messages WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[mine, theirs]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.status, r.read, r.delivered]])))
      .toEqual({ [mine]: ['read', true, true], [theirs]: ['sent', false, false] });
  });

  it('(i) sessions: allowed domains, 30-minute reuse, fresh visitor for an unknown token, sha256 only, no IP', async () => {
    const outside = parsePageUrl('https://evil.test/')!;
    expect(await refusal(openSession({ ...wA, tokenHash: null, page: outside, referrerHost: null }))).toBe('domain_not_allowed');
    const closed = await widget(a, []);
    expect(await refusal(openSession({ ...closed, tokenHash: null, page, referrerHost: null }))).toBe('domain_not_allowed');
    const opened = await openSession({ ...wA, tokenHash: null, page, referrerHost: 'google.com' });
    expect(opened.created).toBe(true);
    const tokenHash = visitorTokenHash(opened.visitorToken!);
    const v = await visitorRow(tokenHash);
    expect(v).toBeTruthy();
    expect(await openSession({ ...wA, tokenHash, page, referrerHost: null })).toEqual({ hasChat: false, created: false });
    expect(await q('SELECT 1 FROM web_chat_sessions WHERE web_visitor_id=$1', [v.id])).toHaveLength(1);
    await q("UPDATE web_chat_sessions SET last_seen_at=now() - interval '31 minutes' WHERE web_visitor_id=$1", [v.id]);
    await openSession({ ...wA, tokenHash, page, referrerHost: null });
    const sessions = await q<Record<string, unknown>>(`SELECT page_url, referrer_host, utm_source, device, browser, country
      FROM web_chat_sessions WHERE web_visitor_id=$1 ORDER BY started_at`, [v.id]);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toEqual({ page_url: 'https://shop.example.com/pricing', referrer_host: 'google.com', utm_source: 'google',
      device: null, browser: null, country: null });
    const unknown = await openSession({ ...wA, tokenHash: 'f'.repeat(64), page, referrerHost: null });
    expect(unknown.created).toBe(true);
    // Only the hash is stored: the raw token appears in no column of the three tables.
    const raw = opened.visitorToken!;
    for (const table of ['web_visitors', 'web_chat_sessions', 'web_widgets'])
      expect(await q(`SELECT 1 FROM ${table} t WHERE t::text LIKE $1`, [`%${raw}%`]), table).toHaveLength(0);
    const columns = await q<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_name IN ('web_visitors','web_chat_sessions') AND column_name ~ '(^|_)ip($|_)'`);
    expect(columns).toEqual([]);
  });

  it('(j) the app role cannot write visitors or sessions or read token_hash', async () => {
    const client = await fixtureOwnerPool().connect();
    const attempt = async (sql: string, values: unknown[] = []) => {
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL ROLE bodhinox_app');
        await client.query(`SELECT set_config('app.account_id', $1, true)`, [a.accountId]);
        await client.query(sql, values);
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code ?? 'error';
      } finally {
        await client.query('ROLLBACK');
      }
    };
    try {
      expect(await attempt('INSERT INTO web_visitors(account_id,web_widget_id,token_hash) VALUES($1,$2,$3)', [a.accountId, wA.widgetId, 'e'.repeat(64)])).toBe('42501');
      expect(await attempt('UPDATE web_visitors SET contact_id=NULL')).toBe('42501');
      expect(await attempt('SELECT token_hash FROM web_visitors')).toBe('42501');
      expect(await attempt('UPDATE web_chat_sessions SET page_url=NULL')).toBe('42501');
      expect(await attempt('SELECT * FROM resolve_web_widget($1)', ['wk_aaaaaaaaaaaaaaaaaaaaaaaa'])).toBe('42501');
    } finally {
      client.release();
    }
  });

  it('(k) resolve_web_widget answers only enabled, non-deleted widgets, on the worker role', async () => {
    const w = await widget(a);
    const [{ public_key: publicKey }] = await q<{ public_key: string }>('SELECT public_key FROM web_widgets WHERE id=$1', [w.widgetId]);
    const resolve = () => getWorkerPrisma().$queryRaw<{ account_id: string; widget_id: string }[]>`
      SELECT account_id::text, widget_id::text FROM resolve_web_widget(${publicKey})`;
    expect(await resolve()).toEqual([{ account_id: a.accountId, widget_id: w.widgetId }]);
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [w.widgetId]);
    expect(await resolve()).toEqual([]);
    await q('UPDATE web_widgets SET enabled=true, deleted_at=now() WHERE id=$1', [w.widgetId]);
    expect(await resolve()).toEqual([]);
  });

  it('pipeline: webchat routing and webchat-only webhooks, and nothing automatic', async () => {
    const owner = a.users.owner.userId, admin = a.users.admin.userId, agent = a.users.agent.userId;
    const webchatEndpoint = (await q<{ id: string }>(`INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels)
      VALUES($1,$2,'https://hooks.example.com/webchat','x',$3,$4) RETURNING id`,
    [a.accountId, owner, ['conversation.created', 'message.received'], ['whatsapp', 'webchat']]))[0].id;
    // The agent is limited to no channel at all: never picked for a web chat.
    await q('INSERT INTO member_channel_scopes(account_id,user_id,updated_by) VALUES($1,$2,$3)', [a.accountId, agent, owner]);
    const ctx = a.users.admin.context;
    const whatsappRule = await createRoutingRule(ctx, { name: 'WA', enabled: true, reassign_after_minutes: null,
      conditions: { channel: 'whatsapp' }, assign_to: { mode: 'member', user_id: owner } });
    const webRule = await createRoutingRule(ctx, { name: 'Web', enabled: true, reassign_after_minutes: null,
      conditions: { channel: 'webchat' }, assign_to: { mode: 'round_robin', user_ids: [agent, admin] } });
    try {
      const token = await visitor(wA);
      const stored = await send(wA, token, 'STOP please call me');
      const job = await queuedJob(stored.messageId);
      await processInboundActions(job!);
      const v = await visitorRow(token);
      const [conversation] = await q<{ id: string; assigned_agent_id: string | null }>(
        'SELECT id, assigned_agent_id FROM conversations WHERE contact_id=$1', [v.contact_id]);
      expect(conversation.assigned_agent_id).toBe(admin);
      expect(await q('SELECT 1 FROM notifications WHERE account_id=$1 AND user_id=$2 AND conversation_id=$3',
        [a.accountId, admin, conversation.id])).not.toHaveLength(0);
      const hooks = await q<{ endpoint: string; event: string }>(`SELECT payload->>'endpointId' AS endpoint, payload->>'event' AS event
        FROM jobs WHERE type='webhook.delivery' AND tenant_id=$1 AND payload->>'payload' LIKE $2 ORDER BY 2`,
      [a.accountId, `%${conversation.id}%`]);
      expect(hooks).toEqual([{ endpoint: webchatEndpoint, event: 'conversation.created' }, { endpoint: webchatEndpoint, event: 'message.received' }]);
      for (const table of ['flow_runs', 'outbound_intents', 'ai_reply_events'])
        expect(await q(`SELECT 1 FROM ${table} WHERE account_id=$1 AND conversation_id=$2`, [a.accountId, conversation.id]), table).toHaveLength(0);
      expect(await q('SELECT 1 FROM automation_logs WHERE account_id=$1 AND contact_id=$2', [a.accountId, v.contact_id])).toHaveLength(0);
      expect(await q("SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_type <> 'customer'", [conversation.id])).toHaveLength(0);
      const [contact] = await q<{ opted_out_at: string | null }>('SELECT opted_out_at FROM contacts WHERE id=$1', [v.contact_id]);
      expect(contact.opted_out_at).toBeNull();
      // Web contacts are phone-less: the broadcast audience never includes them.
      expect(await q("SELECT 1 FROM contacts WHERE id=$1 AND phone <> ''", [v.contact_id])).toHaveLength(0);
    } finally {
      await deleteRoutingRule(ctx, whatsappRule.id);
      await deleteRoutingRule(ctx, webRule.id);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [a.accountId, agent]);
    }
  });

  it('[v1.2-w7] routes by widget, and refuses another workspace\'s or a deleted one', async () => {
    const admin = a.users.admin.userId, ctx = a.users.admin.context;
    const input = (web_widget_id: string) => ({ name: 'Widget', enabled: true, reassign_after_minutes: null,
      conditions: { channel: 'webchat' as const, web_widget_id }, assign_to: { mode: 'member' as const, user_id: admin } });
    const refused = (id: string) => createRoutingRule(ctx, input(id)).then(() => 'ok', (e: unknown) => (e instanceof RoutingRuleError ? e.code : String(e)));
    expect(await refused(wB.widgetId)).toBe('unknown_widget');
    const gone = await widget(a);
    await q('UPDATE web_widgets SET deleted_at=now(), enabled=false WHERE id=$1', [gone.widgetId]);
    expect(await refused(gone.widgetId)).toBe('unknown_widget');
    const rule = await createRoutingRule(ctx, input(wA2.widgetId));
    try {
      const assignee = async (w: Widget) => {
        const token = await visitor(w);
        await processInboundActions((await queuedJob((await send(w, token)).messageId))!);
        return (await q<{ assigned_agent_id: string | null }>('SELECT assigned_agent_id FROM conversations WHERE contact_id=$1',
          [(await visitorRow(token)).contact_id]))[0].assigned_agent_id;
      };
      expect(await assignee(wA)).toBeNull();
      expect(await assignee(wA2)).toBe(admin);
    } finally {
      await deleteRoutingRule(ctx, rule.id);
    }
  });

  it('the webhook channel check accepts webchat, refuses unknown and empty lists, and is validated', async () => {
    const insert = (channels: string[]) => fixtureOwnerPool().query(`INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels)
      VALUES($1,$2,'https://hooks.example.com/c','x','{message.received}',$3)`, [a.accountId, a.users.owner.userId, channels])
      .then(() => 'ok', (e: { code?: string }) => e.code);
    expect(await insert(['whatsapp', 'instagram', 'webchat'])).toBe('ok');
    expect(await insert(['webchat'])).toBe('ok');
    expect(await insert(['sms'])).toBe('23514');
    expect(await insert(['webchat', 'webchat', 'whatsapp'])).toBe('23514');
    expect(await insert(['whatsapp', 'whatsapp'])).toBe('ok'); // the old check allowed it: the superset keeps it
    expect(await insert([])).toBe('23514');
    expect((await q<{ convalidated: boolean }>("SELECT convalidated FROM pg_constraint WHERE conname='webhook_endpoints_channels_check'"))[0].convalidated).toBe(true);
    expect((await q<{ channels: string[] }>('SELECT channels FROM webhook_endpoints WHERE id=$1', [a.webhookEndpointId]))[0].channels).toEqual(['whatsapp']);
  });

  it('contact merge moves a web chat to the kept contact, and refuses two chats on the same widget', async () => {
    const actor = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    const token = await visitor(wA);
    await send(wA, token, 'before merge');
    const web = (await visitorRow(token)).contact_id!;
    // A queued inbound.actions job makes the contact busy (merge waits for it): the worker has run them here.
    const settle = () => q("UPDATE jobs SET status='done' WHERE tenant_id=$1 AND type='inbound.actions' AND status='pending'", [a.accountId]);
    await settle();
    const [kept] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Kept') RETURNING id",
      [a.accountId, a.users.owner.userId, `9198${Date.now().toString().slice(-8)}`]);
    await mergeContacts(actor, kept.id, web);
    expect((await visitorRow(token)).contact_id).toBe(kept.id);
    expect(await q('SELECT 1 FROM web_chat_sessions WHERE contact_id=$1', [web])).toHaveLength(0);
    const [conversation] = await q<{ id: string }>("SELECT id FROM conversations WHERE contact_id=$1 AND channel='webchat'", [kept.id]);
    await send(wA, token, 'after merge');
    expect(await q('SELECT 1 FROM messages WHERE conversation_id=$1', [conversation.id])).toHaveLength(2);

    const one = await visitor(wA2), two = await visitor(wA2);
    await send(wA2, one, 'one');
    await send(wA2, two, 'two');
    await settle();
    const c1 = (await visitorRow(one)).contact_id!, c2 = (await visitorRow(two)).contact_id!;
    expect(await refusal(previewMerge(actor, c1, c2))).toBe('identity_conflict');
    expect(await refusal(mergeContacts(actor, c1, c2))).toBe('identity_conflict');
    expect(await q('SELECT 1 FROM contacts WHERE id = ANY($1::uuid[])', [[c1, c2]])).toHaveLength(2);
    expect((await visitorRow(two)).contact_id).toBe(c2);
  });

  it('retention removes old visitors and sessions that never chatted, in this workspace only', async () => {
    const oldA = await visitor(wA), newA = await visitor(wA), chatted = await visitor(wA), oldB = await visitor(wB);
    await send(wA, chatted, 'I chatted');
    const age = (t: string) => q(`UPDATE web_visitors SET last_seen_at=now() - interval '31 days' WHERE token_hash=$1;`, [t])
      .then(() => q(`UPDATE web_chat_sessions SET last_seen_at=now() - interval '31 days'
        WHERE web_visitor_id=(SELECT id FROM web_visitors WHERE token_hash=$1)`, [t]));
    for (const t of [oldA, chatted, oldB]) await age(t);
    const removed = await withTenant({ accountId: a.accountId, role: 'owner' },
      (tx) => sweepWebchatOrphans(tx, a.accountId, 30, 5000), getWorkerPrisma());
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(await visitorRow(oldA)).toBeUndefined();
    expect(await visitorRow(newA)).toBeTruthy();
    expect(await visitorRow(chatted)).toBeTruthy();
    expect(await visitorRow(oldB)).toBeTruthy();
  });
});
