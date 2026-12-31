// spam-a on PostgreSQL through the real inbound transaction, worker job and app role: the rules and their exemptions,
// what a spam chat does not start, STOP and START, the Spam view and the counts, marking by hand, tenancy, and the
// switch off. The bot entry points are counted and never run; Meta is a fake.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const ran: string[] = [];
  const note = <T>(name: string, value: T) => async () => { ran.push(name); return value; };
  return { ran, note };
});
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.note('flow', { consumed: false }) }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: h.note('resume', false), runAutomationsForTrigger: h.note('automations', undefined) }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.note('ai', undefined), recordUnreadableInbound: h.note('ai', undefined) }));
vi.mock('@/lib/ai/assess/enqueue', () => ({ enqueueAssessmentForInbound: h.note('assess', undefined) }));
vi.mock('@/lib/ai/gate', async (original) => ({ ...(await original<typeof import('@/lib/ai/gate')>()), aiDeploymentEnabled: () => true }));
vi.mock('@/lib/inbox/lifecycle', async (original) => ({ ...(await original<typeof import('@/lib/inbox/lifecycle')>()),
  applyInboundLifecycle: h.note('routing', { state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null }) }));
vi.mock('@/lib/inbox/away-message', async (original) => ({ ...(await original<typeof import('@/lib/inbox/away-message')>()), sendAwayMessage: h.note('away', 'sent') }));
vi.mock('@/lib/notifications/emit', async (original) => ({ ...(await original<typeof import('@/lib/notifications/emit')>()), notifyInboundAlerts: h.note('alerts', undefined) }));
vi.mock('@/lib/webhooks/deliver', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: h.note('webhook', undefined) }));

import { engineSendInteractive } from '@/lib/automations/meta-send';
import { attentionCounts } from '@/lib/analytics/insights';
import { databaseAdmin } from '@/lib/ai/admin-client';
import { pauseConversationForStaff } from '@/lib/ai/handoff';
import { pickConversation } from '@/lib/commerce/cart-followup-jobs';
import { handleCommerceEventJob, recordCommerceEvent } from '@/lib/commerce/event-rules';
import { sendOrderConfirmation } from '@/lib/commerce/order-confirmation';
import { loadDashboardOperations } from '@/lib/dashboard/operations';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { listInboxConversations, matchInboxConversations } from '@/lib/inbox/conversation-list';
import { parseListQuery, type InboxFilter } from '@/lib/inbox/inbox-filters';
import { withinCapacity } from '@/lib/inbox/routing';
import { notifySlaBreaches } from '@/lib/inbox/sla';
import { withJobScope } from '@/lib/jobs/scope';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { ingestInboundMessage, type IngestInboundInput, type MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { setConversationSpam } from './actions';
import { readSpamSettings, saveSpamSettings } from './settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const asOwner = { accountId: A, userId: ownerA, role: 'owner' as const };
const asAgent = { accountId: A, userId: agentA, role: 'agent' as const };
const asOwnerB = { accountId: B, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-8);
const LINK = 'Win a prize at https://win.example.com/now';
const LONG = 'Please call me back about the special offer';
const WORD = 'casino';
let db: pg.Client, serial = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const numbers: Record<string, string> = {};
const meta = vi.fn();
const logs: unknown[] = [];

interface Chat { id: string; contact: string; account: string; user: string }
interface ChatOptions { account?: string; known?: boolean; status?: string; assigned?: string | null; unread?: number }
/** A WhatsApp chat of a contact that first wrote in by itself, unless `known`. */
async function chat({ account = A, known = false, status = 'open', assigned = null, unread = 0 }: ChatOptions = {}): Promise<Chat> {
  const user = account === A ? ownerA : ownerB;
  const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name,inbound_created_meta_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, user, `9198${seed}${++serial}`.slice(0, 15), 'Spam test', known ? null : `wamid.first.${randomUUID()}`]))[0].id;
  const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,assigned_agent_id,unread_count,last_message_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,now()) RETURNING id`, [account, user, contact, numbers[account], status, assigned, unread]))[0].id;
  return { id, contact, account, user };
}
/** One inbound message through the real transaction; answers the job it queued. */
async function receive(c: Chat, text: string | null, over: Partial<IngestInboundInput> = {}): Promise<MessageActionsPayload> {
  const { messageId } = await ingestInboundMessage({ accountId: c.account, userId: c.user, contactId: c.contact, conversationId: c.id,
    metaMessageId: `wamid.${randomUUID()}`, contentType: 'text', contentText: text, mediaUrl: null, mediaType: null, interactiveReplyId: null,
    replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false, ...over });
  return (await q('SELECT payload FROM jobs WHERE dedupe_key=$1', [`inbound:${messageId}`]))[0].payload;
}
const row = async (c: Chat) => (await q('SELECT * FROM conversations WHERE id=$1', [c.id]))[0];
const isSpam = async (c: Chat) => (await row(c)).spam_at !== null;
const rules = (account: string, over: object = {}) => {
  const r = { links: true, repeats: true, words: [WORD, 'easy money'], ...over };
  return q(`INSERT INTO workspace_spam_settings(account_id,detect_links,detect_repeats,blocked_words) VALUES($1,$2,$3,$4)
    ON CONFLICT(account_id) DO UPDATE SET detect_links=EXCLUDED.detect_links,detect_repeats=EXCLUDED.detect_repeats,blocked_words=EXCLUDED.blocked_words`,
  [account, r.links, r.repeats, r.words]);
};
const mark = (ctx: TenantContext, c: Chat, spam: boolean) => withTenant(ctx, (tx) => setConversationSpam(tx, ctx, c.id, spam));
const query = (filter: InboxFilter) => ({ ...parseListQuery(new URLSearchParams()), filter });
const listed = async (filter: InboxFilter, ctx: typeof asOwner | typeof asAgent = asOwner) =>
  (await listInboxConversations(ctx, query(filter), { limit: 100 })).conversations.map((c) => c.id);
const visibility = (value: string) => q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [A, value]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('spam protection on PostgreSQL (spam-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, ownerB]) await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Spam','test-only-hash')", [id, `${id}@example.invalid`]);
    for (const [account, user] of [[A, ownerA], [B, ownerB]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Spam',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
      numbers[account] = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id)
        VALUES($1,$2,$3,$4,'connected','Line',$5) RETURNING id`, [account, user, `71${seed}${++serial}`, encrypt('test-only-token'), `72${seed}${serial}`]))[0].id;
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, agentA]);
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_BLOCK_USERS_ENABLED', '');
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    vi.stubGlobal('fetch', meta);
    meta.mockReset().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200 }));
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    h.ran.length = 0;
    await q('DELETE FROM conversations WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await rules(A);
  });
  afterEach(() => {
    // Neither a customer's text nor a blocked word ever reaches a log.
    const text = JSON.stringify(logs);
    for (const secret of [LINK, LONG, WORD, 'win.example.com']) expect(text).not.toContain(secret);
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('the rules', () => {
    it.each([['link', LINK], ['blocked_word', `Best ${WORD.toUpperCase()} in town`]])('%s moves an unknown contact’s chat and asks for nobody', async (reason, text) => {
      const c = await chat({ status: 'closed' });
      const job = await receive(c, text);
      expect(await row(c)).toMatchObject({ spam_reason: reason, unread_count: 0, status: 'closed', last_message_text: text });
      expect(await isSpam(c)).toBe(true);
      expect(job.spam).toBe(true);
      expect(await q('SELECT content_text FROM messages WHERE conversation_id=$1', [c.id])).toEqual([{ content_text: text }]);
    });
    it('alerts no assignee of a chat already in Spam', async () => {
      // Both already have the one that tells the agent the chat is theirs.
      const alerts = (c: Chat) => q("SELECT type FROM notifications WHERE conversation_id=$1 AND type<>'conversation_assigned'", [c.id]);
      const c = await chat({ assigned: agentA }), normal = await chat({ assigned: agentA });
      await mark(asAgent, c, true);
      for (const to of [c, normal]) await receive(to, 'Are you there?');
      expect([(await alerts(c)).length, (await alerts(normal)).length]).toEqual([0, 1]);
    });
    it('the same long text a third time within an hour, but not a short one', async () => {
      const c = await chat();
      await receive(c, LONG);
      await receive(c, `  ${LONG.toUpperCase()} `);
      expect(await isSpam(c)).toBe(false);
      await receive(c, LONG);
      expect((await row(c)).spam_reason).toBe('repeated');
      const short = await chat();
      for (let i = 0; i < 4; i++) await receive(short, 'hello?');
      expect(await isSpam(short)).toBe(false);
    });
    it('never moves a contact the business knows', async () => {
      const known: Record<string, Chat> = { imported: await chat({ known: true }), assigned: await chat({ assigned: agentA }) };
      for (const name of ['answered', 'order', 'deal', 'appointment', 'payment link', 'pay request', 'flow']) known[name] = await chat();
      const [pipeline] = await q("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'P') RETURNING id", [A, ownerA]);
      const [stage] = await q("INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1,$2,'S') RETURNING id", [A, pipeline.id]);
      const [service] = await q("INSERT INTO appointment_services(account_id,name,mode,duration_minutes) VALUES($1,'Consult','offline',30) RETURNING id", [A]);
      const [location] = await q("INSERT INTO appointment_locations(account_id,name,timezone) VALUES($1,'Main','Asia/Kolkata') RETURNING id", [A]);
      const [flow] = await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'F','manual') RETURNING id", [A, ownerA]);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'agent','text','Hi')", [A, known.answered.id]);
      await q("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor) VALUES($1,'manual',$2,'INR',100)", [A, known.order.contact]);
      await q("INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title) VALUES($1,$2,$3,$4,$5,'D')", [A, ownerA, pipeline.id, stage.id, known.deal.contact]);
      await q(`INSERT INTO appointments(account_id,contact_id,service_id,location_id,start_at,end_at,timezone,status,source,service_name)
        VALUES($1,$2,$3,$4,now(),now()+interval '30 minutes','Asia/Kolkata','cancelled','staff','Consult')`, [A, known.appointment.contact, service.id, location.id]);
      await q("INSERT INTO payment_links(account_id,provider,reference_id,amount_minor,currency,contact_id,status) VALUES($1,'razorpay',$2,100,'INR',$3,'created')",
        [A, randomUUID().replaceAll('-', ''), known['payment link'].contact]);
      await q(`INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,
        items,body_text,status,contact_id,conversation_id,sent_at) VALUES($1,$2,$3,'c','digital-goods','INR',100,100,'[{"name":"x","amount_minor":100,"quantity":1}]','b','sent',$4,$5,now())`,
      [A, `wp_${randomUUID().replaceAll('-', '')}`, numbers[A], known['pay request'].contact, known['pay request'].id]);
      await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,$5,'active')", [A, ownerA, flow.id, known.flow.contact, known.flow.id]);
      for (const [name, c] of Object.entries(known)) {
        await receive(c, `${LINK} ${WORD}`);
        expect(await isSpam(c), name).toBe(false);
        expect((await row(c)).unread_count, name).toBe(1);
      }
    });
    it('nor one an automation waits on for an answer, until its deadline', async () => {
      const [automation] = await q("INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Ask','new_message_received') RETURNING id", [A, ownerA]);
      const waiting = await chat(), late = await chat();
      for (const [c, deadline] of [[waiting, '1 hour'], [late, '-1 hour']] as const)
        await q(`INSERT INTO automation_pending_executions(account_id,automation_id,user_id,contact_id,next_step_position,status,run_at)
          VALUES($1,$2,$3,$4,1,'awaiting_reply',now()+$5::interval)`, [A, automation.id, ownerA, c.contact, deadline]);
      for (const c of [waiting, late]) await receive(c, LINK);
      expect([await isSpam(waiting), await isSpam(late)]).toEqual([false, true]);
    });
    it('checks only what the customer added to our own tracked chat link, and trusts no invented code', async () => {
      const prefill = `Hi, I saw https://mystore.example.com/sale about ${WORD} night, please tell me more`;
      const link = (account: string, user: string, code: string) =>
        q('INSERT INTO chat_links(account_id,code,name,whatsapp_config_id,prefill,created_by) VALUES($1,$2,$2,$3,$4,$5)', [account, code, numbers[account], prefill, user]);
      const code = () => Array.from(randomUUID().replaceAll('-', '').slice(0, 7), (x) => 'ABCDEFGHJKMNPQRS'[parseInt(x, 16)]).join('');
      const ours = code(), theirs = code(), invented = code();
      await link(A, ownerA, ours);
      await link(B, ownerB, theirs);
      const reasonOf = async (text: string, times = 1) => {
        const c = await chat();
        for (let i = 0; i < times; i++) await receive(c, text);
        return (await row(c)).spam_reason;
      };
      expect(await reasonOf(`${prefill} (ref ${ours})`, 3)).toBeNull();
      expect(await reasonOf(`Hello! I saw https://mystore.example.com/sale (ref ${ours})`)).toBeNull();
      expect(await reasonOf(`${prefill} (ref ${ours}) ${LINK}`)).toBe('link');
      expect(await reasonOf(`${prefill} (ref ${ours}) easy money`)).toBe('blocked_word');
      for (const other of [theirs, invented]) expect(await reasonOf(`${LINK} (ref ${other})`)).toBe('link');
    });
    it('never checks our own codes and links, ads, buttons, forms or old messages', async () => {
      const cases: [string, Partial<IngestInboundInput>][] = [
        [`${WORD} ORDER ABC234`, {}], [`${WORD} NOTIFY ABC234`, {}], ['Hi https://wa.me/919876543210', {}],
        [LINK, { referral: { source_type: 'ad', source_id: '1' } as never }],
        [LINK, { interactiveReplyId: 'btn', contentType: 'interactive' }], [LINK, { templateQuickReply: true }],
        [LINK, { formReply: { flowToken: null, answers: {} as never } }], [LINK, { createdAt: new Date(Date.now() - 2 * 86_400_000) }]];
      for (const [text, over] of cases) {
        const c = await chat();
        await receive(c, text, over);
        expect(await isSpam(c), JSON.stringify([text, Object.keys(over)])).toBe(false);
      }
    });
    it('never checks Instagram, and runs nothing with every rule off or no settings', async () => {
      const ig = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,'spam','synthetic',$3) RETURNING id`,
        [A, `${seed}${++serial}`, ownerA]))[0].id;
      const c = await chat();
      await q("UPDATE conversations SET channel='instagram',instagram_account_id=$2,whatsapp_config_id=NULL WHERE id=$1", [c.id, ig]);
      await receive(c, LINK);
      expect(await isSpam(c)).toBe(false);
      const off = await chat();
      await rules(A, { links: false, repeats: false, words: [] });
      await receive(off, LINK);
      const none = await chat({ account: B });
      await receive(none, LINK);
      expect([await isSpam(off), await isSpam(none)]).toEqual([false, false]);
    });
  });

  describe('what a spam chat starts', () => {
    it('nothing: no bot, routing, AI, alert or webhook', async () => {
      const c = await chat();
      await processInboundActions(await receive(c, LINK, { wasConversationCreated: true }));
      expect(h.ran).toEqual([]);
      expect(meta).not.toHaveBeenCalled();
      expect(await botRepliesPaused(A, c.id)).toBe(true);
    });
    it('“Not spam” never replays the old messages; the next one runs everything', async () => {
      const c = await chat();
      const old = await receive(c, LINK);
      expect(await mark(asAgent, c, false)).toEqual({ spam: false, reason: null });
      await processInboundActions(old);
      expect(h.ran).toEqual([]);
      const jobs = await q('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1', [A]);
      const next = await receive(c, LINK);
      expect(await isSpam(c)).toBe(false);
      expect(next.spam).toBeUndefined();
      expect((await q('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1', [A]))[0].n).toBeGreaterThan(jobs[0].n);
      await processInboundActions(next);
      expect(h.ran).toEqual(expect.arrayContaining(['flow', 'automations', 'assess', 'routing', 'webhook', 'alerts']));
      expect(await botRepliesPaused(A, c.id)).toBe(false);
    });
    it('STOP and START still work, with the one confirmation', async () => {
      await q(`INSERT INTO consent_settings(account_id,opt_out_reply) VALUES($1,'You are unsubscribed.') ON CONFLICT(account_id) DO UPDATE SET opt_out_reply=EXCLUDED.opt_out_reply`, [A]);
      const c = await chat();
      await receive(c, LINK);
      // Sent earlier than START: on WhatsApp a STOP counts over every START of its second (consent-order.ts).
      const stop = await receive(c, 'STOP', { createdAt: new Date(Date.now() - 5_000) });
      expect(stop.spam).toBe(true);
      await processInboundActions(stop);
      await processInboundActions(stop);
      const consent = async () => (await q('SELECT opted_out_at IS NOT NULL AS out, opted_in_at IS NOT NULL AS "in" FROM contacts WHERE id=$1', [c.contact]))[0];
      expect(await consent()).toMatchObject({ out: true });
      expect(meta).toHaveBeenCalledTimes(1);
      await processInboundActions(await receive(c, 'START'));
      expect(await consent()).toEqual({ out: false, in: true });
      expect(h.ran).toEqual([]);
      expect(await isSpam(c)).toBe(true);
    });
  });

  describe('what still works in a spam chat: the customer\'s own order', () => {
    const codOrder = async (c: Chat) => (await q(`INSERT INTO orders(account_id,source,contact_id,conversation_id,currency,subtotal_minor,total_minor,status,payment_method,cod_confirmation)
      VALUES($1,'storefront',$2,$3,'INR',100,100,'new','cod','pending') RETURNING id`, [A, c.contact, c.id]))[0].id as string;
    const tap = (c: Chat, orderId: string, answer: string) => receive(c, answer, { contentType: 'interactive', interactiveReplyId: `codc:${orderId}:${answer}` });
    const answerOf = async (id: string) => (await q('SELECT cod_confirmation FROM orders WHERE id=$1', [id]))[0].cod_confirmation;

    it.each([['yes', 'confirmed'], ['no', 'declined']])('a tap on %s of the cash-on-delivery question is recorded once, with its one reply', async (answer, state) => {
      const c = await chat(), other = await chat(), orderId = await codOrder(c);
      for (const one of [c, other]) await mark(asAgent, one, true);
      // Somebody else's tap on it changes nothing.
      await processInboundActions(await tap(other, orderId, answer));
      expect(await answerOf(orderId)).toBe('pending');
      const job = await tap(c, orderId, answer);
      await processInboundActions(job);
      await processInboundActions(job);
      expect(await answerOf(orderId)).toBe(state);
      expect(meta).toHaveBeenCalledTimes(1);
      expect(h.ran).toEqual([]);
      expect(await isSpam(c)).toBe(true);
    });

    it('a store\'s order notice still goes, its marketing does not, and neither goes while an agent has the chat', async () => {
      for (const [name, category] of [['order_update', 'Utility'], ['offer', 'Marketing']])
        await q(`INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES($1,$2,$3,'Hi','APPROVED',$4,'en')`, [A, ownerA, name, category]);
      const rule = (event: string, template: string) => q(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language) VALUES($1,'shopify',$2,true,$3,'en')
        ON CONFLICT(account_id,source,event) DO UPDATE SET template_name=EXCLUDED.template_name`, [A, event, template]);
      const send = async (c: Chat, event: 'order_paid' | 'checkout_abandoned') => {
        const phone = (await q('SELECT phone FROM contacts WHERE id=$1', [c.contact]))[0].phone;
        const { eventId, contactId } = await withTenant({ accountId: A, role: 'owner' }, (tx) => recordCommerceEvent(tx, { accountId: A, source: 'shopify', event,
          dedupeKey: `spam:${randomUUID()}`, externalId: randomUUID(), phone: `+${phone}`, marketingConsent: true, payload: {} }), getWorkerPrisma());
        expect(contactId).toBe(c.contact);
        await withJobScope({ accountId: A, role: 'owner' }, () => handleCommerceEventJob(A, { eventId }));
        return (await q('SELECT status, reason FROM commerce_events WHERE id=$1', [eventId]))[0];
      };
      const SENT = { status: 'sent', reason: null }, HELD = { status: 'skipped', reason: 'bot_paused' };
      const c = await chat({ known: true });
      await mark(asAgent, c, true);
      await rule('order_paid', 'order_update');
      await rule('checkout_abandoned', 'order_update');
      expect(await send(c, 'order_paid')).toEqual(SENT);
      expect(await send(c, 'checkout_abandoned')).toEqual(HELD);
      await rule('order_paid', 'offer');
      expect(await send(c, 'order_paid')).toEqual(HELD);
      expect(meta).toHaveBeenCalledTimes(1);
      await rule('order_paid', 'order_update');
      await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [c.id]);
      expect(await send(c, 'order_paid')).toEqual(HELD);
      expect(meta).toHaveBeenCalledTimes(1);
    });

    it('the confirmation of an order sent from the chat still goes, unless it is a marketing template', async () => {
      const c = await chat();
      await mark(asAgent, c, true);
      const confirm = () => withJobScope({ accountId: A, role: 'owner' }, () => sendOrderConfirmation({ accountId: A, userId: ownerA, conversationId: c.id, contactId: c.contact,
        order: { order_id: randomUUID(), items: [], total: '1', currency: 'INR' } as unknown as Parameters<typeof sendOrderConfirmation>[0]['order'] }));
      const setting = (mode: string, template: string | null) => q(`INSERT INTO order_settings(account_id,confirmation_mode,confirmation_text,template_name,template_language) VALUES($1,$2,'Got it',$3,'en')
        ON CONFLICT(account_id) DO UPDATE SET confirmation_mode=EXCLUDED.confirmation_mode,template_name=EXCLUDED.template_name`, [A, mode, template]);
      await setting('text', null);
      expect(await confirm()).toBe('sent');
      await setting('template', 'offer');
      expect(await confirm()).toBe('bot_paused');
      await setting('template', 'order_update');
      expect(await confirm()).toBe('sent');
      expect(meta).toHaveBeenCalledTimes(2);
    });
  });

  describe('marking by hand', () => {
    it('an agent marks a chat: flows end, nothing else changes, and the audit holds no text', async () => {
      const c = await chat({ assigned: agentA, unread: 3 });
      const [flow] = await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'G','manual') RETURNING id", [A, ownerA]);
      await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,$5,'active')", [A, ownerA, flow.id, c.contact, c.id]);
      await q('DELETE FROM audit_logs WHERE account_id=$1', [A]).catch(() => undefined);
      expect(await mark(asAgent, c, true)).toEqual({ spam: true, reason: 'manual' });
      expect(await mark(asAgent, c, true)).toEqual({ spam: true, reason: 'manual' });
      expect(await row(c)).toMatchObject({ spam_reason: 'manual', unread_count: 0, status: 'open', assigned_agent_id: agentA, spam_cleared_at: null });
      expect(await q('SELECT status,end_reason FROM flow_runs WHERE conversation_id=$1', [c.id])).toEqual([{ status: 'cancelled', end_reason: 'marked_spam' }]);
      await mark(asAgent, c, false);
      expect(await row(c)).toMatchObject({ spam_at: null, spam_reason: null, assigned_agent_id: agentA, spam_cleared_at: expect.any(Date) });
      expect(await q("SELECT action,user_id,metadata FROM audit_logs WHERE resource_id=$1 AND action LIKE 'conversation.spam%' ORDER BY action", [c.id])).toEqual([
        { action: 'conversation.spam_cleared', user_id: agentA, metadata: { reason: 'manual' } },
        { action: 'conversation.spam_marked', user_id: agentA, metadata: {} }]);
    });
    it('finds no chat that is hidden from the agent or of another workspace', async () => {
      const hidden = await chat({ assigned: ownerA }), other = await chat({ account: B });
      await visibility('assigned_or_team');
      try { expect(await mark(asAgent, hidden, true)).toBe('not_found'); } finally { await visibility('all'); }
      expect(await mark(asOwner, other, true)).toBe('not_found');
      expect([await isSpam(hidden), await isSpam(other)]).toEqual([false, false]);
    });
  });

  describe('“Not spam” on a closed chat', () => {
    it('opens it when the customer wrote into it, whether a rule or a person moved it', async () => {
      const byRule = await chat({ status: 'closed' });
      await receive(byRule, LINK, { createdAt: new Date(Date.now() - 3_600_000) });
      expect(await row(byRule)).toMatchObject({ status: 'closed', spam_reason: 'link' });
      const byHand = await chat({ status: 'closed' });
      await mark(asAgent, byHand, true);
      await receive(byHand, 'Are you there?', { createdAt: new Date(Date.now() - 5_000) });
      for (const c of [byRule, byHand]) {
        expect(await mark(asAgent, c, false)).toEqual({ spam: false, reason: null, reopened: true });
        expect((await row(c)).status).toBe('open');
        expect(await listed('open')).toContain(c.id);
      }
    });
    it('leaves it closed when nothing came after a person marked it', async () => {
      const c = await chat();
      await receive(c, 'Thank you, that is all');
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.id]);
      await mark(asAgent, c, true);
      expect(await mark(asAgent, c, false)).toEqual({ spam: false, reason: null });
      expect((await row(c)).status).toBe('closed');
    });
  });

  describe('marketing senders that read the pause themselves', () => {
    it('see a spam chat as paused, and only with the switch on', async () => {
      const c = await chat();
      const paused = async () => (await withTenant({ accountId: A, role: 'owner' }, (tx) => pickConversation(tx, A, c.contact, null), getWorkerPrisma()))?.bot_paused;
      expect(await paused()).toBe(false);
      await mark(asAgent, c, true);
      expect(await paused()).toBe(true);
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
      expect(await paused()).toBe(false);
    });
    it('buttons about an order still go to a spam chat; any other bot message and an agent\'s pause do not', async () => {
      const c = await chat(), payload = { kind: 'buttons' as const, body: 'Confirm your order?', buttons: [{ id: 'y', title: 'Yes' }] };
      const send = (orderNotice?: true) => withJobScope({ accountId: A, role: 'owner' }, () =>
        engineSendInteractive({ accountId: A, userId: ownerA, conversationId: c.id, contactId: c.contact, payload, orderNotice }));
      await mark(asAgent, c, true);
      await expect(send()).rejects.toThrow(/paused/);
      expect(meta).not.toHaveBeenCalled();
      await send(true);
      expect(meta).toHaveBeenCalledTimes(1);
      await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [c.id]);
      await expect(send(true)).rejects.toThrow(/paused/);
      expect(meta).toHaveBeenCalledTimes(1);
    });
    it('an AI handoff neither assigns nor alerts', async () => {
      const c = await chat();
      const handoff = () => pauseConversationForStaff(databaseAdmin({ accountId: A, userId: ownerA, role: 'owner' }),
        { accountId: A, conversationId: c.id, contactId: c.contact, summary: 's', handoffAgentId: agentA });
      await mark(asOwner, c, true);
      await handoff();
      expect(await row(c)).toMatchObject({ assigned_agent_id: null, bot_paused: false });
      expect(await q('SELECT 1 FROM notifications WHERE conversation_id=$1', [c.id])).toEqual([]);
      await mark(asOwner, c, false);
      await handoff();
      expect(await row(c)).toMatchObject({ assigned_agent_id: agentA, bot_paused: true });
    });
  });

  describe('the list and the counts', () => {
    const NORMAL: InboxFilter[] = ['all', 'open', 'unread', 'unassigned', 'waiting', 'mine', 'closed'];
    it('hold a spam chat in the Spam view only', async () => {
      const c = await chat({ unread: 1 }), normal = await chat({ unread: 1 });
      await q("UPDATE conversations SET spam_at=now(),spam_reason='link' WHERE id=$1", [c.id]);
      for (const filter of NORMAL) expect(await listed(filter), filter).not.toContain(c.id);
      expect(await listed('all')).toContain(normal.id);
      expect(await listed('spam')).toEqual([c.id]);
      const page = await listInboxConversations(asOwner, query('all'), { limit: 10 });
      expect(page.counts).toMatchObject({ views: { all: 1, unread: 1 }, total: 1, spam: 1 });
      expect(page.features).toEqual({ spam: true, whatsapp_block: false });
      const match = async (filter: InboxFilter) => (await matchInboxConversations(asOwner, query(filter), { ids: [c.id] })).conversations.map((m) => m.id);
      expect([await match('spam'), await match('all')]).toEqual([[c.id], []]);
    });
    it('show an agent only the spam chats they may see', async () => {
      const mine = await chat({ assigned: agentA }), hidden = await chat({ assigned: ownerA });
      await q("UPDATE conversations SET spam_at=now(),spam_reason='link' WHERE id=ANY($1::uuid[])", [[mine.id, hidden.id]]);
      await visibility('assigned_or_team');
      try { expect(await listed('spam', asAgent)).toEqual([mine.id]); } finally { await visibility('all'); }
    });
    it('workload, dashboard, insights and reply-target alerts leave it out', async () => {
      const c = await chat({ assigned: agentA, unread: 1 }), free = await chat();
      await q("UPDATE conversations SET first_response_due_at=now()-interval '1 minute',first_responded_at=NULL,lifecycle_state='requesting' WHERE id=ANY($1::uuid[])", [[c.id, free.id]]);
      await q('UPDATE account_memberships SET max_open_conversations=1 WHERE account_id=$1 AND user_id=$2', [A, agentA]);
      const read = () => withTenant({ accountId: A, role: 'owner' }, async (tx) => ({
        room: (await withinCapacity(tx, A, new Set([agentA]))).size, attention: await attentionCounts(tx, A, 'UTC') }), getWorkerPrisma());
      const before = { ...(await read()), open: (await loadDashboardOperations(asOwner)).attention.unassigned };
      expect(before).toMatchObject({ room: 0, open: 1, attention: { unowned: 1, unread: 1 } });
      await q("UPDATE conversations SET spam_at=now(),spam_reason='link' WHERE account_id=$1", [A]);
      expect({ ...(await read()), open: (await loadDashboardOperations(asOwner)).attention.unassigned })
        .toMatchObject({ room: 1, open: 0, attention: { unowned: 0, unread: 0 } });
      expect(await withTenant({ accountId: A, role: 'owner' }, (tx) => notifySlaBreaches(tx, A), getWorkerPrisma())).toBe(0);
      await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1', [A]);
    });
  });

  describe('tenancy', () => {
    it('keeps the rules in their workspace, written by admins, read by the worker', async () => {
      const read = (ctx: TenantContext, prisma?: ReturnType<typeof getWorkerPrisma>) => withTenant(ctx, (tx) => readSpamSettings(tx, A), prisma);
      expect((await read(asOwnerB)).blocked_words).toEqual([]);
      expect((await read({ accountId: A, role: 'owner' }, getWorkerPrisma())).blocked_words).toContain(WORD);
      const input = { detect_links: true, detect_repeats: true, blocked_words: ['changed'] };
      await expect(withTenant(asAgent, (tx) => saveSpamSettings(tx, asAgent, input))).rejects.toThrow();
      await expect(withTenant(asOwnerB, (tx) => saveSpamSettings(tx, { ...asOwnerB, accountId: A }, input))).rejects.toThrow();
      expect((await read(asOwner)).blocked_words).toContain(WORD);
      await withTenant(asOwner, (tx) => saveSpamSettings(tx, asOwner, input));
      const [audit] = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='spam.settings_updated'", [A]);
      expect(audit.metadata).toEqual({ detect_links: true, detect_repeats: true, blocked_words_count: 1 });
    });
  });

  describe('with the switch off', () => {
    it('a message that breaks every rule is stored and answered as before', async () => {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
      const c = await chat({ status: 'closed', assigned: agentA });
      const job = await receive(c, `${LINK} ${WORD}`);
      expect(job).not.toHaveProperty('spam');
      expect(await row(c)).toMatchObject({ spam_at: null, unread_count: 1, status: 'open' });
      await processInboundActions(job);
      expect(h.ran).toEqual(expect.arrayContaining(['flow', 'automations', 'assess', 'routing', 'webhook', 'alerts']));
    });
    it('a chat marked earlier is back in every view, and the list says nothing about spam', async () => {
      const c = await chat({ unread: 1 });
      await q("UPDATE conversations SET spam_at=now(),spam_reason='link' WHERE id=$1", [c.id]);
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
      for (const filter of ['all', 'open', 'unread', 'unassigned'] as const) expect(await listed(filter), filter).toContain(c.id);
      expect(await listed('spam')).toEqual([]);
      expect(JSON.stringify(await listInboxConversations(asOwner, query('all'), { limit: 10 }))).not.toMatch(/spam_|"spam"|"features"/);
      expect(await botRepliesPaused(A, c.id)).toBe(false);
    });
  });
});
