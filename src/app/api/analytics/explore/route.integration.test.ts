// The questions of a custom dashboard on PostgreSQL, through the route and the constrained app role: every figure with
// every grouping, split and filter of the catalogue runs, counts this workspace only, and keeps its role and range limits.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const h = vi.hoisted(() => ({ session: null as null | { accountId: string; userId: string; role: string } }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ ...h.session, sessionId: 's', user: { id: h.session!.userId, email: 'x@example.invalid', user_metadata: {} } }),
}));
// The whole catalogue is more requests than a member may send in a minute.
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: () => ({ success: true }) }));

import {
  filtersFor, groupsFor, MAX_CARDS, MAX_MEASURES, MEASURE_IDS, MEASURES, SOURCES, splitsFor, type MeasureId, type SourceId,
} from '@/lib/analytics/explore/catalogue';
import { runExplore } from '@/lib/analytics/explore/engine';
import type { ExploreAnswer, ExploreQuery } from '@/lib/analytics/explore/types';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { GET } from './route';

const [A, B, userA, agentA, userB] = Array.from({ length: 5 }, () => randomUUID());
const seed = `${Date.now()}`.slice(-8);
const AT = '2026-10-06T05:00:00Z';
const WEEK = 'from=2026-10-01&to=2026-10-07';
const SOURCE_IDS = Object.keys(SOURCES) as SourceId[];
const of = (source: SourceId) => MEASURE_IDS.filter((m) => MEASURES[m].source === source);

/** What workspace A holds; B holds two of everything, so one foreign row changes a figure. */
const TOTALS: Record<MeasureId, number> = {
  'chats.new': 1, 'chats.resolved': 1, 'chats.messages': 1, 'chats.failed': 1, 'chats.firstReply': 240, 'chats.resolution': 1200,
  'sales.revenue': 10000, 'sales.orders': 1, 'sales.average': 10000, 'sales.buyers': 1,
  'ads.spend': 5000, 'ads.revenue': 10000, 'ads.return': 2, 'ads.impressions': 1, 'ads.clicks': 1, 'ads.leads': 1, 'ads.chats': 1, 'ads.costPerLead': 5000,
  'campaigns.sent': 1, 'campaigns.delivered': 1, 'campaigns.read': 1, 'campaigns.replied': 1, 'campaigns.failed': 0, 'campaigns.readRate': 100,
  'contacts.new': 1, 'deals.created': 1, 'deals.value': 700, 'calls.total': 1, 'calls.minutes': 60, 'bookings.total': 1,
  'webchat.sessions': 1, 'webchat.leads': 1, 'flows.runs': 1, 'ai.replies': 1,
};

let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const put = async (table: string, row: Record<string, unknown>) => {
  const id = randomUUID();
  const all = ['conversation_label_links', 'meta_ad_insights'].includes(table) ? row : { id, ...row };
  await q(`INSERT INTO ${table}(${Object.keys(all)}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`)})`, Object.values(all));
  return id;
};

/** One of everything the catalogue counts. `n` keeps unique values apart, `name` marks whose they are. */
async function fill(account: string, user: string, name: string, n: number) {
  const own = { account_id: account };
  const by = { ...own, user_id: user };
  const label = `${name} ${n}`;
  const ad = `77${n}${seed}`;
  const number = await put('whatsapp_config', { ...by, phone_number_id: `9${n}${seed}`, access_token: 'unused', status: 'disconnected', is_default: n !== 3 });
  const contact = await put('contacts', { ...by, name: label, phone: `918${n}${seed}`, created_at: AT });
  const chat = await put('conversations', { ...by, contact_id: contact, whatsapp_config_id: number, status: 'open', created_at: AT, last_message_at: AT, assigned_agent_id: user });
  const say = (sender: string, at: string, more = {}) => put('messages', { ...own, conversation_id: chat, sender_type: sender, content_type: 'text',
    content_text: 'body', status: 'delivered', created_at: at, ...(sender === 'agent' && { sender_id: user }), ...more });
  await say('customer', AT);
  await say('agent', '2026-10-06T05:04:00Z', { ai_generated: true });
  await say('agent', '2026-10-06T05:05:00Z', { status: 'failed' });
  await put('conversation_label_links', { ...own, conversation_id: chat, label_id: await put('conversation_labels', { ...own, name: label }) });
  // The lifecycle trigger stamps resolved_at with now(); set the real time.
  await q("UPDATE conversations SET status='closed' WHERE id=$1", [chat]);
  await q("UPDATE conversations SET resolved_at='2026-10-06T05:20:00Z' WHERE id=$1", [chat]);
  await put('contact_tags', { ...own, contact_id: contact, tag_id: await put('tags', { ...by, name: label }) });

  const pipeline = await put('pipelines', { ...by, name: label });
  await put('deals', { ...by, pipeline_id: pipeline, stage_id: await put('pipeline_stages', { ...own, pipeline_id: pipeline, name: label }), contact_id: contact,
    title: label, value: 7, currency: 'INR', created_at: AT });
  await put('ai_reply_events', { ...own, outcome: 'replied', reason: 'ok', created_at: AT });
  await put('flow_runs', { ...by, flow_id: await put('flows', { ...by, name: label, trigger_type: 'keyword', status: 'active' }), contact_id: contact, status: 'completed', started_at: AT });
  await put('whatsapp_calls', { ...own, whatsapp_config_id: number, meta_call_id: `call-${n}${seed}`, direction: 'inbound', status: 'completed', started_at: AT,
    accepted_at: AT, ended_at: '2026-10-06T05:01:00Z', duration_seconds: 60, last_event_at: AT });
  const service = await put('appointment_services', { ...own, name: label, mode: 'offline', duration_minutes: 30 });
  await put('appointments', { ...own, service_id: service, location_id: await put('appointment_locations', { ...own, name: label, timezone: 'Asia/Kolkata' }),
    start_at: AT, end_at: '2026-10-06T05:30:00Z', timezone: 'Asia/Kolkata', status: 'confirmed', source: 'staff', service_name: label });
  const widget = await put('web_widgets', { ...own, name: label, public_key: `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}` });
  await put('web_chat_sessions', { ...own, web_widget_id: widget, web_visitor_id: await put('web_visitors', { ...own, web_widget_id: widget, token_hash: randomUUID().replaceAll('-', '').repeat(2) }),
    started_at: AT, became_lead: true, utm_source: label });

  const campaign = await put('broadcasts', { ...by, name: label, template_name: 'hello', status: 'sent', whatsapp_config_id: number, created_at: '2026-10-05T05:00:00Z' });
  await put('broadcast_recipients', { ...own, broadcast_id: campaign, contact_id: contact, status: 'read', sent_at: '2026-10-06T04:00:00Z', delivered_at: '2026-10-06T04:00:00Z', read_at: '2026-10-06T04:30:00Z' });
  const connection = (await q('SELECT id FROM meta_ad_connections WHERE account_id=$1', [account])).rows[0]?.id ?? await put('meta_ad_connections', { ...own, connected_by: user });
  for (const level of ['campaign', 'ad'])
    await put('meta_ad_insights', { ...own, connection_id: connection, level, object_id: level === 'ad' ? ad : `5${ad}`, campaign_id: `5${ad}`, name: label, day: '2026-10-06',
      currency: 'INR', spend: 50, impressions: 1, clicks: 1, leads: 1 });
  await put('ad_referrals', { ...own, contact_id: contact, wa_message_id: `wamid-${n}${seed}`, source_type: 'ad', source_id: ad, created_at: AT });
  const product = await put('shop_products', { ...own, name: label });
  const variant = await put('shop_variants', { ...own, product_id: product, sku: `SKU-${n}` });
  const order = await put('orders', { ...own, source: 'manual', contact_id: contact, currency: 'INR', subtotal_minor: 10000, total_minor: 10000, amount_paid_minor: 10000,
    status: 'paid', payment_method: 'online', shipping_address: JSON.stringify({ state: label }), created_at: '2026-10-06T06:00:00Z', paid_at: '2026-10-06T06:00:00Z' });
  await put('order_items', { ...own, order_id: order, variant_id: variant, sku: `SKU-${n}`, name: label, quantity: 1, unit_price_minor: 10000, currency: 'INR', line_total_minor: 10000 });
}

const as = (role: AccountRole, userId = userA, accountId = A) => { h.session = { accountId, userId, role }; };
type Card = Omit<Partial<ExploreQuery>, 'measures' | 'group'> & Pick<ExploreQuery, 'measures' | 'group'>;
const request = (cards: Card[], range = WEEK) =>
  GET(new Request(`http://x/api/analytics/explore?${range}&compare=1&cards=${encodeURIComponent(JSON.stringify(cards.map((c, i) => ({ id: `c${i}`, ...c }))))}`));
/** Every card's answer, as many to a request as the route takes. */
async function ask(cards: Card[]): Promise<{ card: Card; answer: ExploreAnswer }[]> {
  const out: { card: Card; answer: ExploreAnswer }[] = [];
  for (let i = 0; i < cards.length; i += MAX_CARDS) {
    const some = cards.slice(i, i + MAX_CARDS);
    const res = await request(some);
    expect(res.status).toBe(200);
    const { cards: answers } = await res.json() as { cards: ExploreAnswer[] };
    out.push(...some.map((card, j) => ({ card, answer: answers[j] })));
  }
  return out;
}
const chunks = (ids: MeasureId[]) => Array.from({ length: Math.ceil(ids.length / MAX_MEASURES) }, (_, i) => ids.slice(i * MAX_MEASURES, (i + 1) * MAX_MEASURES));
const wrong = (answers: { card: Card; answer: ExploreAnswer }[], ok: (card: Card, answer: ExploreAnswer) => boolean) =>
  answers.filter(({ card, answer }) => !ok(card, answer)).map(({ card, answer }) => ({ ...card, status: answer.status, totals: answer.totals })).map((c) => JSON.stringify(c));

describe.skipIf(!ownerUrl || !appUrl)('custom dashboard questions on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    for (const [key, value] of Object.entries({ META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '1' })) vi.stubEnv(key, value);
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Explore', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, agentA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Explore A',$2),($3,'Explore B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, userA, agentA, B, userB]);
    // Website chat is switched on per workspace, on top of the plan.
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
      SELECT x, '{"web_chat":true}', '{}', 'test', 'x@example.invalid' FROM unnest($1::uuid[]) x`, [[A, B]]);
    await fill(A, userA, 'Own', 1);
    await fill(B, userB, 'Foreign', 2);
    await fill(B, userB, 'Foreign', 3);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, agentA, userB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it.each(SOURCE_IDS)('answers every figure, grouping, split and filter of %s with this workspace only', async (source) => {
    as('owner');
    const ids = of(source);
    const right = (card: Card, answer: ExploreAnswer) => answer.status === 'ok' && answer.previousTotals !== undefined
      && card.measures.every((m) => answer.columns.reduce((sum, c, i) => sum + (c.measure === m ? answer.totals[i] ?? 0 : 0), 0) === TOTALS[m]);
    const plain = await ask(chunks(ids).flatMap((measures) => groupsFor(measures).map((group) => ({ measures, group }))));
    expect(wrong(plain, right)).toEqual([]);
    const split = await ask(ids.flatMap((m) => groupsFor([m]).flatMap((group) => splitsFor([m], group).map((part) => ({ measures: [m], group, split: part })))));
    expect(wrong(split, right)).toEqual([]);
    // Filtering by the group the figures came from keeps them all.
    const filtered = await ask(plain.flatMap(({ card, answer }) => {
      const row = answer.rows.find((r) => r.values.some(Boolean));
      return card.group === 'time' || !row ? [] : groupsFor(card.measures)
        .filter((group) => filtersFor(card.measures, group).includes(card.group)).map((group) => ({ measures: card.measures, group, where: [{ group: card.group, keys: [row.key] }] }));
    }));
    expect(filtered.length).toBeGreaterThan(0);
    expect(wrong(filtered, right)).toEqual([]);
    expect(JSON.stringify([plain, split, filtered])).not.toMatch(/foreign/i);
  });

  it('finds nothing of another workspace, whatever account a query names', async () => {
    const range = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata', new Date('2026-11-03T00:00:00Z'));
    for (const source of SOURCE_IDS) {
      const queries = chunks(of(source)).map((measures, i): ExploreQuery => ({ id: `c${i}`, measures, group: 'day', split: null, channel: null, where: [], outlook: false }));
      const answers = await withTenant({ accountId: A, userId: userA, role: 'owner' }, (tx) => runExplore({ tx, accountId: B, role: 'owner', range, filters: {} }, queries));
      expect(answers.map((a) => a.status), source).toEqual(answers.map(() => 'ok'));
      expect(answers.flatMap((a) => a.totals).filter(Boolean), source).toEqual([]);
    }
  });

  it('refuses sales and AI figures to an agent and gives them the others', async () => {
    as('agent', agentA);
    const sales = await ask(groupsFor(of('sales').slice(0, 1)).map((group) => ({ measures: of('sales').slice(0, 3), group })));
    const [ai, mixed, chats] = await ask([{ measures: ['ai.replies'], group: 'day' }, { measures: ['chats.new', 'sales.orders'], group: 'day' }, { measures: ['chats.new'], group: 'day' }]);
    expect(wrong([...sales, ai, mixed], (_, a) => a.status === 'role' && !a.rows.length && !a.totals.length && !a.columns.length)).toEqual([]);
    expect(chats.answer).toMatchObject({ status: 'ok', totals: [1] });
  });

  it('never reads more than 366 days', async () => {
    as('owner');
    const { range, cards } = await (await request([{ measures: ['chats.new'], group: 'day' }], 'from=2024-01-01&to=2026-10-07')).json();
    expect(range).toMatchObject({ startDay: '2025-10-07', endDay: '2026-10-07', days: 366 });
    expect(cards[0].rows).toHaveLength(366);
  });
});
