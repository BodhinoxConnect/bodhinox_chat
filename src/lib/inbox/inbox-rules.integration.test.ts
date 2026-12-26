// A04 (198, 206, 224, 238) on a real PostgreSQL: topic labels, inbox rules and quiet Instagram messages, through the real routes
// (sessions, CSRF, RLS), the real inbound transaction and the real worker job. The bots, webhooks and alerts are counted and
// never run; a flow that assigns or hands over does so with the real code.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const ran: string[] = [];
  const state = { flow: null as null | (() => Promise<void>), labelsFail: false, checkFails: false };
  const note = <T>(name: string, value: T) => async () => { ran.push(name); return value; };
  return { ran, note, state };
});
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: async () => { h.ran.push('flow'); if (!h.state.flow) return { consumed: false }; await h.state.flow(); return { consumed: true }; },
  startFlowById: h.note('flow', undefined),
}));
vi.mock('@/lib/inbox/inbox-rules', async (original) => {
  const real = await original<typeof import('@/lib/inbox/inbox-rules')>();
  return { ...real,
    applyLabelRules: async (...args: Parameters<typeof real.applyLabelRules>) => { if (h.state.labelsFail) throw new Error('secret-words'); return real.applyLabelRules(...args); },
    // A failed statement, so the transaction it runs in is broken like in life.
    silenceFor: async (...args: Parameters<typeof real.silenceFor>) => { if (h.state.checkFails) await args[0].$queryRaw`SELECT 1/0`; return real.silenceFor(...args); } };
});
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: h.note('resume', false), runAutomationsForTrigger: h.note('automations', undefined) }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.note('ai', undefined), recordUnreadableInbound: h.note('ai', undefined) }));
vi.mock('@/lib/inbox/away-message', async (original) => ({ ...(await original<typeof import('@/lib/inbox/away-message')>()), sendAwayMessage: h.note('away', 'sent') }));
vi.mock('@/lib/notifications/emit', async (original) => ({ ...(await original<typeof import('@/lib/notifications/emit')>()), notifyInboundAlerts: h.note('alerts', undefined) }));
vi.mock('@/lib/webhooks/deliver', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/deliver')>()),
  dispatchWebhookEvent: async (_db: unknown, _account: string, event: string) => { h.ran.push(event); } }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));

import { DELETE as deleteRule, PATCH as patchRule } from '@/app/api/inbox/rules/[id]/route';
import { GET as getRules, POST as postRule, PUT as putRules } from '@/app/api/inbox/rules/route';
import { PATCH as patchLabel } from '@/app/api/inbox/labels/[id]/route';
import { PUT as linkLabel } from '@/app/api/inbox/labels/[id]/conversations/[conversationId]/route';
import { GET as getLabels, POST as postLabel } from '@/app/api/inbox/labels/route';
import { POST as postBulk } from '@/app/api/inbox/conversations/bulk/route';
import { GET as getSettings, PUT as putSettings } from '@/app/api/inbox/settings/route';
import { assignConversations } from '@/lib/actions/assign';
import { attentionCounts } from '@/lib/analytics/insights';
import { databaseAdmin } from '@/lib/ai/admin-client';
import { pauseConversationForStaff } from '@/lib/ai/handoff';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { AREAS } from '@/lib/auth/route-areas';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { listInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery } from '@/lib/inbox/inbox-filters';
import { quietKindOf } from '@/lib/inbox/inbox-rules';
import { EXPORT_DOMAINS } from '@/lib/jobs/workspace-export';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { ingestInboundMessage, type IngestInboundInput, type MessageActionsPayload } from '@/lib/whatsapp/ingest';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
const EVERYTHING = {};

describe.skipIf(!databases)('[TEN-01][SEC-03] topic labels, inbox rules and quiet messages (A04)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture;
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let instagram = '';
  let n = 0;
  const logs: unknown[] = [];

  type Chat = { id: string; contact: string; channel: 'whatsapp' | 'instagram' };
  async function chat(options: { channel?: Chat['channel']; status?: string; assigned?: string | null } = {}): Promise<Chat> {
    const { channel = 'whatsapp', status = 'open', assigned = null } = options;
    const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text',
      [a.accountId, owner.userId, `95${String(Date.now()).slice(-6)}${1000 + ++n}`, 'Rule test']))[0].id;
    const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,status,assigned_agent_id)
      VALUES($1,$2,$3,$4,$5,$6,'open',$7) RETURNING id::text`,
    [a.accountId, owner.userId, contact, channel, channel === 'whatsapp' ? a.whatsappConfigId : null, channel === 'instagram' ? instagram : null, assigned]))[0].id;
    if (status === 'closed') {
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','old',now()-interval '2 days')", [a.accountId, id]);
      await q("UPDATE conversations SET status='closed',unread_count=0 WHERE id=$1", [id]);
    }
    return { id, contact, channel };
  }
  /** One message through the real transaction; answers the job it queued. */
  async function receive(c: Chat, text: string | null, over: Partial<IngestInboundInput> = {}): Promise<MessageActionsPayload> {
    const { messageId } = await ingestInboundMessage({ accountId: a.accountId, userId: owner.userId, contactId: c.contact, conversationId: c.id,
      metaMessageId: `${c.channel === 'instagram' ? 'mid' : 'wamid'}.${randomUUID()}`, contentType: 'text', contentText: text, mediaUrl: null, mediaType: null,
      interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false, ...over });
    return (await q('SELECT payload FROM jobs WHERE dedupe_key=$1', [`inbound:${messageId}`]))[0].payload;
  }
  /** The message and its worker job; answers what ran. */
  async function handle(c: Chat, text: string | null, over: Partial<IngestInboundInput> = {}): Promise<string[]> {
    const payload = await receive(c, text, over);
    h.ran.length = 0;
    await processInboundActions(payload);
    return [...h.ran];
  }
  const row = async (c: Chat) => (await q('SELECT * FROM conversations WHERE id=$1', [c.id]))[0];
  const labelsOf = async (c: Chat) => (await q('SELECT label_id::text AS id FROM conversation_label_links WHERE conversation_id=$1 ORDER BY created_at,label_id', [c.id])).map((r) => r.id as string);
  const newLabel = async (topic = false, account = a.accountId) =>
    (await q('INSERT INTO conversation_labels(account_id,name,is_topic) VALUES($1,$2,$3) RETURNING id::text', [account, `Label ${++n}`, topic]))[0].id as string;
  const newTag = async (account = a.accountId, user = owner.userId) => (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [account, user, `Tag ${++n}`]))[0].id as string;
  const tagged = async (c: Chat, tag: string) => { await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, c.contact, tag]); return c; };
  /** Straight into the table, turned on: the routes allow 60 changes a minute. */
  const rule = async (result: 'label' | 'ignore', conditions: object, label: string | null = null) =>
    (await q(`INSERT INTO inbox_rules(account_id,name,position,enabled,conditions,result,label_id) VALUES($1,$2,$3,true,$4,$5,$6) RETURNING id::text`,
      [a.accountId, `Rule ${++n}`, n, JSON.stringify(conditions), result, label]))[0].id as string;
  const quietKinds = (...kinds: string[]) => q(`INSERT INTO workspace_inbox_settings(account_id,instagram_quiet_messages) VALUES($1,$2)
    ON CONFLICT(account_id) DO UPDATE SET instagram_quiet_messages=EXCLUDED.instagram_quiet_messages`, [a.accountId, kinds]);

  /** Signed, with the path the proxy adds: a custom role's level is that of the route's area. */
  const signed = async (...args: Parameters<typeof signedRequest>) => {
    const request = await signedRequest(...args);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    return request;
  };
  const list = async (user = owner) => answer(await callRoute(getRules, await signed(user, 'GET', '/api/inbox/rules')));
  const add = async (body: unknown, user = owner) => answer(await callRoute(postRule, await signed(user, 'POST', '/api/inbox/rules', body)));
  const sort = async (ids: unknown, user = owner) => answer(await callRoute(putRules, await signed(user, 'PUT', '/api/inbox/rules', { ids })));
  const change = async (id: string, body: unknown, user = owner) => answer(await callRoute(patchRule, await signed(user, 'PATCH', `/api/inbox/rules/${id}`, body), { id }));
  const remove = async (id: string, user = owner) => answer(await callRoute(deleteRule, await signedRequest(user, 'DELETE', `/api/inbox/rules/${id}`), { id }));
  const link = async (label: string, c: Chat, user = agent) =>
    answer(await callRoute(linkLabel, await signedRequest(user, 'PUT', `/api/inbox/labels/${label}/conversations/${c.id}`), { id: label, conversationId: c.id }));
  const saveSettings = async (patch: Record<string, unknown>, user = owner) =>
    answer(await callRoute(putSettings, await signedRequest(user, 'PUT', '/api/inbox/settings', { timezone: 'Asia/Kolkata', working_hours: {}, ...patch })));
  const settings = async () => (await answer(await callRoute(getSettings, await signedRequest(viewer, 'GET', '/api/inbox/settings')))).body;

  const mention = { contentType: 'share', interactivePayload: { ig: { story_mention: true, url: 'https://cdn.example.test/s' } } };
  const emoji = { contentType: 'story_reply', interactivePayload: { ig: { story: true, reaction: true } } };
  const post = { contentType: 'share', interactivePayload: { ig: { shared_post: true, url: 'https://cdn.example.test/p' } } };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'rules' });
    a = pair.a;
    ({ owner, admin, agent, viewer } = a.users);
    instagram = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text`, [a.accountId, `85${String(Date.now()).slice(-9)}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], owner.userId]))[0].id;
  }, 120_000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('INBOX_RULES_ENABLED', 'true');
    vi.stubEnv('INBOX_ARCHIVE_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    h.ran.length = 0;
    Object.assign(h.state, { flow: null, labelsFail: false, checkFails: false });
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    await q('DELETE FROM inbox_rules WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM conversation_labels WHERE account_id=$1', [a.accountId]);
    await quietKinds();
  });
  afterEach(() => {
    expect(JSON.stringify(logs)).not.toContain('secret-words');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('topic label', () => {
    it('only an admin makes a label a topic, and only while the switch is on', async () => {
      const create = async (body: unknown, user: FixtureUser) => answer(await callRoute(postLabel, await signedRequest(user, 'POST', '/api/inbox/labels', body)));
      const patch = async (id: string, body: unknown, user: FixtureUser) => answer(await callRoute(patchLabel, await signedRequest(user, 'PATCH', `/api/inbox/labels/${id}`, body), { id }));
      const all = async () => (await answer(await callRoute(getLabels, await signedRequest(viewer, 'GET', '/api/inbox/labels')))).body.labels;
      expect(await create({ name: 'Sales', is_topic: true }, agent)).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      const plain = await create({ name: 'Sales' }, agent);
      expect(plain).toMatchObject({ status: 201, body: { label: { name: 'Sales', is_topic: false } } });
      const id = plain.body.label.id;
      for (const value of [true, false]) expect((await patch(id, { is_topic: value }, agent)).status).toBe(403);
      expect(await patch(id, { is_topic: 'yes' }, admin)).toMatchObject({ status: 400, body: { code: 'invalid_topic' } });
      expect(await patch(id, { is_topic: true }, admin)).toMatchObject({ status: 200, body: { label: { name: 'Sales', is_topic: true } } });
      // An agent still renames it, and it stays a topic.
      expect((await patch(id, { name: 'Sales team' }, agent)).body.label).toMatchObject({ name: 'Sales team', is_topic: true });
      expect((await create({ name: 'Returns', is_topic: true }, admin)).body.label.is_topic).toBe(true);
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      expect(Object.keys((await all())[0]).sort()).toEqual(['color', 'id', 'name']);
      expect(await patch(id, { is_topic: false }, admin)).toMatchObject({ status: 400, body: { code: 'invalid_name' } });
      expect((await create({ name: 'Off', is_topic: true }, agent)).body.label).not.toHaveProperty('is_topic');
      expect((await q("SELECT name,is_topic FROM conversation_labels WHERE account_id=$1 ORDER BY name", [a.accountId])).map((r) => [r.name, r.is_topic]))
        .toEqual([['Off', false], ['Returns', true], ['Sales team', true]]);
    });

    it('a person choosing another topic replaces the first, by hand and for many chats; other labels stay', async () => {
      const [one, two, other] = [await newLabel(true), await newLabel(true), await newLabel()];
      const c = await chat(), d = await chat();
      for (const label of [other, one, two]) expect((await link(label, c)).status).toBe(200);
      expect((await labelsOf(c)).sort()).toEqual([other, two].sort());
      await link(two, c);
      expect((await labelsOf(c)).sort()).toEqual([other, two].sort());
      const bulk = await answer(await callRoute(postBulk, await signedRequest(agent, 'POST', '/api/inbox/conversations/bulk', { action: { type: 'label', labelId: one }, target: { ids: [c.id, d.id] } })));
      expect(bulk.status).toBe(200);
      expect((await labelsOf(c)).sort()).toEqual([other, one].sort());
      expect(await labelsOf(d)).toEqual([one]);
      // Also with the switch off: a topic stays a topic.
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      await link(two, c);
      expect((await labelsOf(c)).sort()).toEqual([other, two].sort());
    });

    it('two members at once leave exactly one topic', async () => {
      const topics = [await newLabel(true), await newLabel(true), await newLabel(true), await newLabel(true)];
      for (let round = 0; round < 3; round++) {
        const c = await chat();
        const results = await Promise.all(topics.map((label, i) => link(label, c, i % 2 ? agent : admin)));
        expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
        expect(await labelsOf(c)).toHaveLength(1);
      }
    });

    it('the worker (a rule, the AI) never replaces a topic, and adds other labels', async () => {
      const [one, two, other] = [await newLabel(true), await newLabel(true), await newLabel()];
      const c = await chat();
      await link(one, c);
      await withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
        for (const id of [two, other]) await tx.$executeRaw`INSERT INTO conversation_label_links(account_id,conversation_id,label_id) VALUES(${a.accountId}::uuid,${c.id}::uuid,${id}::uuid) ON CONFLICT DO NOTHING`;
      }, getWorkerPrisma());
      expect((await labelsOf(c)).sort()).toEqual([one, other].sort());
    });

    it('a merge of two contacts keeps the topic of the chat that stays', async () => {
      const [one, two, other] = [await newLabel(true), await newLabel(true), await newLabel()];
      const keep = await chat(), gone = await chat(), later = await chat();
      await link(one, keep);
      for (const label of [two, other]) await link(label, gone);
      // Two different phone numbers would be refused.
      await q("UPDATE contacts SET phone='' WHERE id=ANY($1::uuid[])", [[gone.contact, later.contact]]);
      await mergeContacts(owner.context as never, keep.contact, gone.contact);
      expect((await labelsOf(keep)).sort()).toEqual([one, other].sort());
      const empty = await chat();
      await link(two, later);
      await mergeContacts(owner.context as never, empty.contact, later.contact);
      expect(await labelsOf(empty)).toEqual([two]);
    });
  });

  describe('the list of rules', () => {
    it('admins only, 404 while off, off until turned on, sorted, audited without content', async () => {
      const [label, tag] = [await newLabel(), await newTag()];
      const body = { name: ' secret-words  rule ', conditions: { keywords_any: ['Refund'], tags_any: [tag] }, result: 'label', label_id: label, enabled: true };
      for (const user of [agent, viewer]) {
        expect((await list(user)).status).toBe(403);
        expect((await add(body, user)).status).toBe(403);
      }
      const first = await add(body);
      expect(first).toMatchObject({ status: 201, body: { rule: { name: 'secret-words rule', enabled: false, position: 0, result: 'label', label_id: label, conditions: { tags_any: [tag] } } } });
      const second = await add({ name: 'Ignore', conditions: { tags_any: [tag] }, result: 'ignore' }, admin);
      expect(second.body.rule).toMatchObject({ enabled: false, position: 1, label_id: null });
      const [one, two] = [first.body.rule.id, second.body.rule.id];
      expect((await change(one, { enabled: true })).body.rule).toMatchObject({ enabled: true, name: 'secret-words rule', label_id: label });
      for (const user of [agent, viewer]) expect([(await change(one, { enabled: false }, user)).status, (await remove(one, user)).status, (await sort([two, one], user)).status]).toEqual([403, 403, 403]);
      expect((await sort([two, one])).body.rules.map((r: { id: string }) => r.id)).toEqual([two, one]);
      for (const ids of [[one], [one, one], [one, two, randomUUID()], 'x']) expect(await sort(ids)).toMatchObject({ status: 400, body: { code: 'invalid_order' } });
      expect((await remove(two)).status).toBe(200);
      expect((await remove(two)).body.code).toBe('not_found');
      const audit = await q("SELECT action,metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'inbox.rule%'", [a.accountId]);
      expect(audit.map((r) => r.action).sort()).toEqual(['inbox.rule_created', 'inbox.rule_created', 'inbox.rule_deleted', 'inbox.rule_updated', 'inbox.rules_sorted']);
      expect(JSON.stringify(audit)).not.toMatch(/secret-words|Refund/i);
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      expect([(await list()).body.code, (await add(body)).body.code, (await sort([one])).body.code, (await change(one, {})).body.code, (await remove(one)).body.code]).toEqual(Array(5).fill('not_available'));
    });

    it('shows phone conditions masked to a member whose numbers are masked, and never saves a masked value', async () => {
      vi.stubEnv('ROUTING_V2_ENABLED', 'true');
      const conditions = { contact_fields: [{ field: 'phone', op: 'starts_with', value: '919812345678' }] };
      const id = await rule('ignore', conditions);
      const access = Object.fromEntries(AREAS.map((area) => [area, area === 'contacts' ? 'none' : 'admin'])) as CustomRole['access'];
      const [role] = await q(`INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,'Masked','admin',$2) RETURNING id::text`, [a.accountId, access]);
      await q('UPDATE account_memberships SET role=$4,custom_role_id=$3 WHERE account_id=$1 AND user_id=$2', [a.accountId, admin.userId, role.id, standingRole({ baseRole: 'admin', access })]);
      clearSessionCacheForTests();
      try {
        const stored = async () => (await q('SELECT name,conditions FROM inbox_rules WHERE id=$1', [id]))[0];
        const read = await list(admin);
        expect(read.status).toBe(200);
        const shown = read.body.rules[0].conditions;
        const answers = [read, await change(id, { name: 'One' }, admin), await change(id, { name: 'Two', conditions: shown }, admin), await sort([id], admin)];
        expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200]);
        expect(JSON.stringify(answers)).not.toContain('919812345678');
        expect(await stored()).toEqual({ name: 'Two', conditions });
        for (const other of [{ contact_fields: [{ ...shown.contact_fields[0], op: 'equals' }] }, { contact_fields: [{ field: 'city', op: 'equals', value: 'pune' }] }])
          expect(await change(id, { conditions: other }, admin)).toMatchObject({ status: 403, body: { code: 'conditions_masked' } });
        expect(await add({ name: 'New', conditions: shown, result: 'ignore' }, admin)).toMatchObject({ status: 403, body: { code: 'conditions_masked' } });
        expect((await stored()).conditions).toEqual(conditions);
        expect((await list(owner)).body.rules[0].conditions).toEqual(conditions);
      } finally {
        await q("UPDATE account_memberships SET role='admin',custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [a.accountId, admin.userId]);
        await q('DELETE FROM account_roles WHERE account_id=$1', [a.accountId]);
        clearSessionCacheForTests();
      }
    });

    it('checks every part of a rule, and that all it names is of this workspace', async () => {
      const [label, tag] = [await newLabel(), await newTag()];
      const foreign = { label: await newLabel(false, pair.b.accountId), tag: await newTag(pair.b.accountId, pair.b.users.owner.userId) };
      const ok = { name: 'Rule', conditions: { tags_any: [tag] }, result: 'label', label_id: label };
      const code = async (patch: Record<string, unknown>) => (await add({ ...ok, ...patch })).body.code;
      expect(await code({ name: ' ' })).toBe('invalid_name');
      expect(await code({ name: 'x'.repeat(121) })).toBe('invalid_name');
      expect(await code({ conditions: { sql: 'x' } })).toBe('invalid_conditions');
      expect(await code({ conditions: { channel: 'webchat' } })).toBe('invalid_conditions');
      expect(await code({ result: 'delete' })).toBe('invalid_result');
      expect(await code({ label_id: null })).toBe('invalid_label');
      expect(await code({ label_id: foreign.label })).toBe('unknown_label');
      expect(await code({ conditions: { tags_any: [foreign.tag] } })).toBe('unknown_tag');
      expect(await code({ conditions: { whatsapp_config_id: pair.b.whatsappConfigId } })).toBe('unknown_number');
      expect(await code({ conditions: { contact_fields: [{ custom_field_id: randomUUID(), op: 'equals', value: 'x' }] } })).toBe('unknown_field');
      // Archive and ignore needs a sender: words, a channel, or "is not" and "is set" would silence nearly everybody.
      for (const conditions of [{ keywords_any: ['hi'] }, { channel: 'whatsapp' }, EVERYTHING,
        { contact_fields: [{ field: 'city', op: 'not_equals', value: 'Pune' }] }, { contact_fields: [{ field: 'name', op: 'is_set' }] }])
        expect(await code({ result: 'ignore', conditions })).toBe('ignore_needs_sender');
      expect((await add({ ...ok, result: 'ignore', conditions: { contact_fields: [{ field: 'city', op: 'equals', value: 'Pune' }] } })).status).toBe(201);
      for (let i = 1; i < 30; i++) await rule('label', EVERYTHING, label);
      expect(await add(ok)).toMatchObject({ status: 409, body: { code: 'limit' } });
      await expect(q(`INSERT INTO inbox_rules(account_id,name,result,label_id) VALUES($1,'31','label',$2)`, [a.accountId, label])).rejects.toThrow('inbox_rules_limit');
    });

    it('a rule whose tag was deleted can be turned off but not on, and one whose label was deleted goes with it', async () => {
      const [label, tag] = [await newLabel(), await newTag()];
      const id = await rule('label', { tags_any: [tag] }, label);
      const c = await tagged(await chat(), tag);
      await q('DELETE FROM tags WHERE id=$1', [tag]);
      await handle(c, 'hello');
      expect(await labelsOf(c)).toEqual([]);
      expect((await change(id, { enabled: false })).status).toBe(200);
      expect((await change(id, { name: 'Still here' })).status).toBe(200);
      expect((await change(id, { enabled: true })).body.code).toBe('unknown_tag');
      await q('DELETE FROM conversation_labels WHERE id=$1', [label]);
      expect((await list()).body.rules).toEqual([]);
    });
  });

  describe('result: add a label', () => {
    it('adds the labels of every matching rule after the bots; the first topic wins; words in other scripts match', async () => {
      const [first, second, other, never] = [await newLabel(true), await newLabel(true), await newLabel(), await newLabel()];
      await rule('label', { keywords_any: ['रिफंड', 'ವಾಪಸ್'] }, first);
      await rule('label', { channel: 'whatsapp' }, second);
      await rule('label', { keywords_any: ['रिफंड'] }, other);
      const off = await rule('label', EVERYTHING, never);
      await q('UPDATE inbox_rules SET enabled=false WHERE id=$1', [off]);
      const c = await chat();
      expect(await handle(c, 'मुझे रिफंड चाहिए')).toEqual(expect.arrayContaining(['automations', 'message.received']));
      expect((await labelsOf(c)).sort()).toEqual([first, other].sort());
      const d = await chat();
      await handle(d, 'ನನಗೆ ವಾಪಸ್ ಬೇಕು');
      expect(await labelsOf(d)).toEqual([first]);
      const ig = await chat({ channel: 'instagram' });
      await handle(ig, 'रिफंड');
      expect((await labelsOf(ig)).sort()).toEqual([first, other].sort());
    });

    it('a rule without words counts once for each opening, so a removed label does not come back', async () => {
      const [plain, words] = [await newLabel(), await newLabel()];
      await rule('label', EVERYTHING, plain);
      await rule('label', { keywords_any: ['price'] }, words);
      const c = await chat();
      await handle(c, 'hello');
      expect(await labelsOf(c)).toEqual([plain]);
      await q('DELETE FROM conversation_label_links WHERE conversation_id=$1', [c.id]);
      await handle(c, 'what is the price?');
      expect(await labelsOf(c)).toEqual([words]);
      await q('DELETE FROM conversation_label_links WHERE conversation_id=$1', [c.id]);
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.id]);
      await handle(c, 'hello again');
      expect(await labelsOf(c)).toEqual([plain]);
    });

    it.each(['whatsapp', 'instagram'] as const)('a label rule that fails holds nothing else back on %s', async (channel) => {
      await rule('label', EVERYTHING, await newLabel());
      const c = await chat({ channel });
      h.state.labelsFail = true;
      expect(await handle(c, 'hello')).toEqual(expect.arrayContaining(['alerts', 'away', 'message.received']));
      expect(await labelsOf(c)).toEqual([]);
      expect(JSON.stringify(logs)).toContain('label_rules_failed');
    });

    it('nothing happens while the switch is off or for a blocked contact, and the job is as before', async () => {
      await rule('label', EVERYTHING, await newLabel());
      const c = await chat();
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [c.contact]);
      await handle(c, 'hello');
      expect(await labelsOf(c)).toEqual([]);
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      const d = await chat();
      const payload = await receive(d, 'hello');
      expect(Object.keys(payload)).not.toEqual(expect.arrayContaining(['opened']));
      await processInboundActions(payload);
      expect(await labelsOf(d)).toEqual([]);
    });
  });

  describe('result: archive and ignore', () => {
    let tag = '';
    beforeEach(async () => { tag = await newTag(); await rule('ignore', { tags_any: [tag] }); });
    const counts = async () => (await listInboxConversations(owner.context as never, { ...parseListQuery(new URLSearchParams()), filter: 'archived' as never }, { limit: 100 })).conversations.map((c) => c.id);

    it.each(['whatsapp', 'instagram'] as const)('a new and a closed %s chat stay closed and archived; nothing runs', async (channel) => {
      for (const status of ['open', 'closed']) {
        const c = await tagged(await chat({ channel, status, assigned: status === 'closed' ? agent.userId : null }), tag);
        const before = await q("SELECT id FROM notifications WHERE conversation_id=$1", [c.id]);
        expect(await handle(c, 'secret-words offer', { wasConversationCreated: status === 'open' })).toEqual([]);
        expect(await row(c)).toMatchObject({ status: 'closed', unread_count: 0, last_message_text: 'secret-words offer', first_response_due_at: null });
        expect(await counts()).toContain(c.id);
        expect(await q("SELECT id FROM notifications WHERE conversation_id=$1", [c.id])).toEqual(before);
        expect(await q('SELECT content_text FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1', [c.id])).toEqual([{ content_text: 'secret-words offer' }]);
        // Nobody closed it by hand, and no conversation.closed webhook goes out.
        expect(await q('SELECT resolved_by FROM conversations WHERE id=$1', [c.id])).toEqual([{ resolved_by: null }]);
        // The next one too.
        await handle(c, 'again');
        expect(await row(c)).toMatchObject({ status: 'closed', unread_count: 0 });
        expect(await counts()).toContain(c.id);
      }
    });

    it('an open chat, an assigned new one, another contact and a switched-off rule work as always', async () => {
      const open = await tagged(await chat(), tag);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'agent','text','hello')", [a.accountId, open.id]);
      const assigned = await tagged(await chat({ assigned: agent.userId }), tag);
      for (const c of [open, assigned, await chat({ status: 'closed' })]) {
        expect(await handle(c, 'hello')).toEqual(expect.arrayContaining(['alerts', 'message.received']));
        expect(await row(c)).toMatchObject({ status: 'open', unread_count: 1 });
      }
      const closed = await tagged(await chat({ status: 'closed' }), tag);
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      await handle(closed, 'hello');
      expect(await row(closed)).toMatchObject({ status: 'open', unread_count: 1 });
    });

    it('reopened by the team it works normally until it is closed again', async () => {
      const c = await tagged(await chat({ status: 'closed' }), tag);
      await handle(c, 'one');
      await q("UPDATE conversations SET status='open' WHERE id=$1", [c.id]);
      expect(await handle(c, 'two')).toContain('message.received');
      expect(await row(c)).toMatchObject({ status: 'open', unread_count: 1 });
      await q("UPDATE conversations SET status='closed',unread_count=0 WHERE id=$1", [c.id]);
      expect(await handle(c, 'three')).toEqual([]);
      expect((await row(c)).status).toBe('closed');
    });

    it('never ignores a stop or start word, a form, an order, a tap or a reply to an ad', async () => {
      await q(`INSERT INTO consent_settings(account_id,opt_out_keywords) VALUES($1,ARRAY['kein interesse']) ON CONFLICT(account_id) DO UPDATE SET opt_out_keywords=EXCLUDED.opt_out_keywords`, [a.accountId]);
      const closed = () => chat({ status: 'closed' }).then((c) => tagged(c, tag));
      for (const word of ['STOP', 'start', 'Kein Interesse']) {
        const c = await closed();
        const payload = await receive(c, word);
        expect([word, payload.ignored, (await row(c)).status]).toEqual([word, undefined, 'open']);
      }
      const stop = await closed();
      await processInboundActions(await receive(stop, 'STOP')).catch(() => {});
      expect((await q('SELECT opted_out_at FROM contacts WHERE id=$1', [stop.contact]))[0].opted_out_at).not.toBeNull();
      const cases: Record<string, Partial<IngestInboundInput>> = {
        tap: { contentType: 'interactive', interactiveReplyId: 'btn:1' },
        'template button': { contentType: 'text', templateQuickReply: true, interactiveReplyId: 'Yes' },
        'AI button': { interactiveReplyId: 'ai:1' },
        form: { contentType: 'interactive', formReply: { flowToken: null, answers: {} as never } },
        ad: { referral: { sourceId: '123', sourceType: 'ad', headline: 'h', body: null, sourceUrl: null, mediaType: null, ctwaClid: null } },
      };
      for (const [name, over] of Object.entries(cases)) {
        const c = await closed();
        const payload = await receive(c, 'Yes', over);
        expect([name, payload.ignored, (await row(c)).status]).toEqual([name, undefined, 'open']);
      }
      const order = await closed();
      const cart = { catalog_id: null, currency: 'INR', subtotal_minor: 100, note: null, items: [{ retailer_id: 'sku', name: null, quantity: 1, unit_price_minor: 100 }] };
      expect((await receive(order, null, { contentType: 'interactive', order: cart })).ignored).toBeUndefined();
      expect((await row(order)).status).toBe('open');
      const ig = await tagged(await chat({ channel: 'instagram', status: 'closed' }), tag);
      expect((await receive(ig, 'hi', { interactivePayload: { ig: { referral: { source: 'ADS' } } } })).ignored).toBeUndefined();
      const igStop = await tagged(await chat({ channel: 'instagram', status: 'closed' }), tag);
      expect((await receive(igStop, 'stop')).ignored).toBeUndefined();
    });

    it.each(['whatsapp', 'instagram'] as const)('never ignores what the business waits for on %s; ignores again after it', async (channel) => {
      const closed = () => chat({ channel, status: 'closed' }).then((c) => tagged(c, tag));
      const says = (c: Chat, sender: string, at = 'now()') => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,$3,'text','x',${at})`, [a.accountId, c.id, sender]);
      const opens = async (c: Chat, text = 'yes') => { const payload = await receive(c, text); return [payload.ignored === true, (await row(c)).status]; };
      const [ignored, open] = [[true, 'closed'], [false, 'open']];
      // The team wrote after the chat was closed, also with a campaign or notice since; before it, nobody waits.
      const asked = await closed(), before = await closed(), bot = await closed();
      await says(asked, 'agent');
      await says(before, 'agent', "now()-interval '1 day'");
      await says(bot, 'agent');
      await says(bot, 'bot', "now()+interval '1 second'");
      expect([await opens(asked), await opens(before), await opens(bot)]).toEqual([open, ignored, open]);
      // A flow under way, and one that ended.
      const [{ id: flow }] = await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Waits','manual') RETURNING id::text", [a.accountId, owner.userId]);
      for (const [status, result] of [['active', open], ['completed', ignored]] as const) {
        const c = await closed();
        await q("INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key) VALUES($1,$2,$3,$4,$5,$6,'ask')", [a.accountId, flow, owner.userId, c.contact, c.id, status]);
        expect([status, ...await opens(c)]).toEqual([status, ...result]);
      }
      // An automation that waits for a reply, and one whose time is over.
      const [{ id: automation }] = await q("INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Waits','new_message_received') RETURNING id::text", [a.accountId, owner.userId]);
      for (const [due, result] of [["now()+interval '1 hour'", open], ["now()-interval '1 hour'", ignored]] as const) {
        const c = await closed();
        await q(`INSERT INTO automation_pending_executions(account_id,automation_id,user_id,contact_id,next_step_position,status,run_at) VALUES($1,$2,$3,$4,1,'awaiting_reply',${due})`, [a.accountId, automation, owner.userId, c.contact]);
        expect([due, ...await opens(c)]).toEqual([due, ...result]);
      }
    });

    it('never ignores a typed answer to a review request', async () => {
      const c = await tagged(await chat({ status: 'closed' }), tag);
      const [{ id: order }] = await q(`INSERT INTO orders(account_id,source,external_id,contact_id,conversation_id,currency,subtotal_minor,total_minor)
        VALUES($1,'manual',$2,$3,$4,'INR',1000,1000) RETURNING id::text`, [a.accountId, randomUUID(), c.contact, c.id]);
      expect((await receive(c, '5')).ignored).toBe(true);
      await q("INSERT INTO order_messages(account_id,order_id,kind,status,reason) VALUES($1,$2,'review_request','sent','template')", [a.accountId, order]);
      expect((await receive(c, 'an offer')).ignored).toBe(true);
      expect((await receive(c, '5')).ignored).toBeUndefined();
      expect((await row(c)).status).toBe('open');
      // The words after a rating.
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.id]);
      const [{ id: product }] = await q("INSERT INTO shop_products(account_id,name) VALUES($1,'Cup') RETURNING id::text", [a.accountId]);
      const [{ id: review }] = await q('INSERT INTO shop_reviews(account_id,product_id,order_id,contact_id,rating) VALUES($1,$2,$3,$4,5) RETURNING id::text', [a.accountId, product, order, c.contact]);
      expect((await receive(c, 'lovely cup')).ignored).toBeUndefined();
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.id]);
      await q('UPDATE shop_reviews SET body_closed_at=now() WHERE id=$1', [review]);
      expect((await receive(c, 'more words')).ignored).toBe(true);
    });

    it('a contact card is no tap: it is ignored too', async () => {
      const c = await tagged(await chat({ status: 'closed' }), tag);
      expect((await receive(c, 'Card', { contentType: 'interactive', interactivePayload: { contacts: [{ name: 'Card', phones: [] }] } })).ignored).toBe(true);
    });

    it('a check that fails opens the chat as always, and the message is stored', async () => {
      for (const status of ['open', 'closed']) {
        const c = await tagged(await chat({ status }), tag);
        h.state.checkFails = true;
        const payload = await receive(c, 'hello');
        h.state.checkFails = false;
        expect(payload.ignored).toBeUndefined();
        expect(await row(c)).toMatchObject({ status: 'open', unread_count: 1, last_message_text: 'hello' });
      }
      expect(JSON.stringify(logs)).toContain('rule_check_failed');
    });

    it('a stop word is still recorded when it became one after the message was ignored', async () => {
      const c = await tagged(await chat({ status: 'closed' }), tag);
      const payload = await receive(c, 'genug davon');
      expect(payload.ignored).toBe(true);
      await q(`INSERT INTO consent_settings(account_id,opt_out_keywords) VALUES($1,ARRAY['genug davon']) ON CONFLICT(account_id) DO UPDATE SET opt_out_keywords=EXCLUDED.opt_out_keywords`, [a.accountId]);
      await processInboundActions(payload).catch(() => {});
      expect((await q('SELECT opted_out_at FROM contacts WHERE id=$1', [c.contact]))[0].opted_out_at).not.toBeNull();
    });
  });

  describe('quiet Instagram messages', () => {
    const ig = (status = 'closed') => chat({ channel: 'instagram', status });

    it('knows each kind, and nothing with words, an answer, a tap or an ad', () => {
      const kind = (over: object) => quietKindOf({ contentType: 'text', contentText: null, interactivePayload: null, interactiveReplyId: null, replyToMessageId: null, ...over } as never);
      expect([kind(mention), kind({ ...emoji, contentText: '😍' }), kind(post), kind({ contentType: 'share', interactivePayload: { ig: { url: 'x' } } })])
        .toEqual(['story_mention', 'story_emoji', 'shared_post', 'shared_post']);
      for (const over of [{ ...mention, contentText: 'look' }, { ...emoji, contentText: 'nice 😍' }, { ...post, contentText: 'this one' }, { ...post, replyToMessageId: randomUUID() }, { ...post, answers: true },
        { ...emoji, contentText: '😍', interactiveReplyId: 'x' }, { contentType: 'share', interactivePayload: { ig: { share_to_story: true } } }, { contentType: 'image' }, { contentText: '😍' },
        { contentType: 'share', interactivePayload: { ig: { shared_post: true, referral: { source: 'ADS' } } } }]) expect(kind(over)).toBeNull();
    });

    it('a chosen kind leaves a new or closed chat closed; flows, automations and the webhook still run', async () => {
      await quietKinds('story_mention', 'story_emoji');
      // The reports do not show such a chat as waiting for an answer.
      const waiting = () => withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => attentionCounts(tx, a.accountId, 'UTC'), getWorkerPrisma());
      const before = await waiting();
      for (const [over, text] of [[mention, null], [emoji, '😍']] as const) for (const status of ['open', 'closed']) {
        const c = await ig(status);
        const ran = await handle(c, text, over);
        expect(ran).toEqual(expect.arrayContaining(['flow', 'automations', 'message.received']));
        for (const name of ['ai', 'away', 'alerts']) expect(ran).not.toContain(name);
        expect(await row(c)).toMatchObject({ status: 'closed', unread_count: 0, archived_at: null, assigned_agent_id: null, first_response_due_at: null });
        expect((await q("SELECT interactive_payload->'ig'->'quiet' AS quiet FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1", [c.id]))[0].quiet).toBe(true);
      }
      expect(await waiting()).toEqual(before);
      // Not chosen, with words, or in an open chat: as always.
      const open = await ig('open');
      await handle(open, 'hello');
      for (const [c, over, text] of [[await ig(), post, null], [await ig(), emoji, 'so nice 😍'], [open, mention, null]] as const) {
        expect(await handle(c, text, over)).toContain('alerts');
        expect((await row(c)).status).toBe('open');
      }
      expect((await row(open)).unread_count).toBe(2);
    });

    it('stays closed when a flow only answers; opens unread, with an alert and its labels, when one hands over or assigns', async () => {
      await quietKinds('story_mention');
      const label = await newLabel();
      await rule('label', EVERYTHING, label);
      const answered = await ig('open');
      h.state.flow = async () => {};
      await handle(answered, null, mention);
      expect([(await row(answered)).status, await labelsOf(answered)]).toEqual(['closed', []]);

      const db = databaseAdmin({ accountId: a.accountId, userId: owner.userId, role: 'owner' });
      const ways: Record<string, (c: Chat) => Promise<unknown>> = {
        assigns: (c) => assignConversations(db, { accountId: a.accountId, agentId: agent.userId, touch: true, scope: { conversationId: c.id } }),
        'assigns by contact': (c) => assignConversations(db, { accountId: a.accountId, agentId: agent.userId, touch: false, scope: { contactId: c.contact, channel: 'instagram' } }),
        'hands over': (c) => q("UPDATE conversations SET status='pending' WHERE id=$1", [c.id]),
        'AI hands over': (c) => pauseConversationForStaff(db, { accountId: a.accountId, conversationId: c.id, contactId: c.contact, summary: 'note' }),
      };
      for (const [name, act] of Object.entries(ways)) for (const status of ['open', 'closed']) {
        const c = await ig(status);
        h.state.flow = async () => { await act(c); };
        const ran = await handle(c, null, mention);
        const now = await row(c);
        expect([name, status, now.status !== 'closed', now.unread_count, ran.includes('alerts')]).toEqual([name, status, true, 1, true]);
        expect(await labelsOf(c)).toEqual([label]);
      }
    });

    it('a wordless post after a question of the team is an answer for 24 hours', async () => {
      await quietKinds('shared_post');
      const says = (c: Chat, sender: string, ago: string) => q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,$3,'text','x',now()-$4::interval)", [a.accountId, c.id, sender, ago]);
      const [asked, late, bot] = [await ig(), await ig(), await ig()];
      await says(asked, 'agent', '23 hours');
      await says(late, 'agent', '25 hours');
      await says(bot, 'agent', '2 hours');
      await says(bot, 'bot', '1 hour');
      const after = async (c: Chat) => { const payload = await receive(c, null, post); return [payload.quiet === true, (await row(c)).status]; };
      expect([await after(asked), await after(late), await after(bot)]).toEqual([[false, 'open'], [true, 'closed'], [false, 'open']]);
    });

    it('a late assignment opens it, also with the switch off by then, but not after the team reopened and closed it', async () => {
      await quietKinds('story_mention');
      const db = databaseAdmin({ accountId: a.accountId, userId: owner.userId, role: 'owner' });
      const assign = (c: Chat) => assignConversations(db, { accountId: a.accountId, agentId: agent.userId, touch: true, scope: { conversationId: c.id } });
      const [waits, done] = [await ig('open'), await ig('open')];
      for (const c of [waits, done]) await handle(c, null, mention);
      await q("UPDATE conversations SET status='open' WHERE id=$1", [done.id]);
      await q("UPDATE conversations SET status='closed',unread_count=0 WHERE id=$1", [done.id]);
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      for (const c of [waits, done]) await assign(c);
      expect(await row(waits)).toMatchObject({ status: 'open', unread_count: 1 });
      expect(await row(done)).toMatchObject({ status: 'closed', unread_count: 0 });
    });

    it('an assignment opens no other closed chat, and the next real message opens a quiet one', async () => {
      await quietKinds('story_mention');
      const db = databaseAdmin({ accountId: a.accountId, userId: owner.userId, role: 'owner' });
      const closed = await ig(), other = await chat({ status: 'closed' });
      for (const c of [closed, other]) await assignConversations(db, { accountId: a.accountId, agentId: agent.userId, touch: true, scope: { conversationId: c.id } });
      expect([(await row(closed)).status, (await row(other)).status]).toEqual(['closed', 'closed']);
      const label = await newLabel();
      await rule('label', EVERYTHING, label);
      const c = await ig('open');
      await handle(c, null, mention);
      await handle(c, 'do you have this in blue?');
      expect(await row(c)).toMatchObject({ status: 'open', unread_count: 1 });
      expect(await labelsOf(c)).toEqual([label]);
    });

    it('admins choose the kinds; off, the setting is neither shown, checked nor used', async () => {
      expect((await saveSettings({ instagram_quiet_messages: ['shared_post', 'story_mention', 'story_mention'] })).body).toMatchObject({ inbox_rules_available: true, settings: { instagram_quiet_messages: ['story_mention', 'shared_post'] } });
      expect((await saveSettings({ away_message: 'x' })).body.settings.instagram_quiet_messages).toEqual(['story_mention', 'shared_post']);
      for (const bad of [['likes'], 'story_mention', null]) expect(await saveSettings({ instagram_quiet_messages: bad })).toMatchObject({ status: 400, body: { code: 'invalid_quiet_messages' } });
      expect((await saveSettings({ instagram_quiet_messages: [] }, agent)).status).toBe(403);
      vi.stubEnv('INBOX_RULES_ENABLED', '');
      const off = await settings();
      expect(off).not.toHaveProperty('inbox_rules_available');
      expect(off.settings).not.toHaveProperty('instagram_quiet_messages');
      expect((await saveSettings({ instagram_quiet_messages: ['likes'] })).status).toBe(200);
      const c = await ig();
      const payload = await receive(c, null, mention);
      expect(payload).not.toHaveProperty('quiet');
      expect(await row(c)).toMatchObject({ status: 'open', unread_count: 1 });
      expect((await q('SELECT instagram_quiet_messages AS kinds FROM workspace_inbox_settings WHERE account_id=$1', [a.accountId]))[0].kinds).toEqual(['story_mention', 'shared_post']);
    });
  });

  it("A03 (233): the contact's owner gets neither an ignored nor a quiet chat, and does get the next real message", async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    await quietKinds('story_mention');
    await q('UPDATE workspace_inbox_settings SET route_to_contact_owner=true WHERE account_id=$1', [a.accountId]);
    const tag = await newTag();
    await rule('ignore', { tags_any: [tag] });
    const ignored = await tagged(await chat({ status: 'closed' }), tag), quiet = await chat({ channel: 'instagram', status: 'closed' });
    for (const c of [ignored, quiet]) await q('UPDATE contacts SET owner_id=$2 WHERE id=$1', [c.contact, agent.userId]);
    await handle(ignored, 'hello');
    await handle(quiet, null, mention);
    for (const c of [ignored, quiet]) expect(await row(c)).toMatchObject({ status: 'closed', assigned_agent_id: null });
    await q('DELETE FROM contact_tags WHERE contact_id=$1', [ignored.contact]);
    for (const c of [ignored, quiet]) {
      await handle(c, 'do you have this in blue?');
      expect(await row(c)).toMatchObject({ status: 'open', assigned_agent_id: agent.userId });
    }
    await q('UPDATE workspace_inbox_settings SET route_to_contact_owner=false WHERE account_id=$1', [a.accountId]);
  });

  describe('tenancy', () => {
    it("another workspace's rules never run here and are never shown, and the export holds the own ones", async () => {
      const label = await newLabel(false, pair.b.accountId);
      const id = (await q("INSERT INTO inbox_rules(account_id,name,enabled,result,label_id) VALUES($1,'B rule',true,'label',$2) RETURNING id::text", [pair.b.accountId, label]))[0].id;
      const c = await chat();
      await handle(c, 'hello');
      expect(await labelsOf(c)).toEqual([]);
      expect((await list()).body.rules).toEqual([]);
      expect([(await change(id, { name: 'x' })).body.code, (await remove(id)).body.code]).toEqual(['not_found', 'not_found']);
      // Nor can a row name another workspace's label.
      await expect(q("INSERT INTO inbox_rules(account_id,name,result,label_id) VALUES($1,'x','label',$2)", [a.accountId, label])).rejects.toThrow(/inbox_rules_label_fkey/);
      // An agent reads none through the database either.
      await rule('label', EVERYTHING, await newLabel());
      const seen = (user: FixtureUser) => withTenant(user.context, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM inbox_rules`);
      expect([(await seen(agent))[0].n, (await seen(owner))[0].n]).toEqual([0, 1]);
      expect(EXPORT_DOMAINS.find((domain) => domain.table === 'inbox_rules')).toMatchObject({ skipWhenEmpty: true });
      await q('DELETE FROM inbox_rules WHERE id=$1', [id]);
    });
  });
});
