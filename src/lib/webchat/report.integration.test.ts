// Website chat report (v1.2-w8) on PostgreSQL, as the app role: counts per local day, tenancy and RLS,
// limited members, chats and leads, first reply over web chats only, source keys, capped lists, the
// previous period and the widget filter.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { previousRange } from '@/lib/analytics/http';
import { parseRange } from '@/lib/analytics/range';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { webchatReport, webchatReportAvailable, webchatTotals, type WebchatReport } from './report';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const NOW = new Date('2026-12-15T00:00:00Z');
const days = (from: string, to: string, tz = 'UTC') => parseRange({ from, to }, tz, NOW);
const OCTOBER = days('2026-10-01', '2026-10-31');

let a: TenantFixture, b: TenantFixture;
let w1 = '', w2 = '', wB = '';

interface Chat { contactId: string; conversationId: string }
async function widget(t: TenantFixture): Promise<string> {
  const [row] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
    [t.accountId, `W ${randomUUID().slice(0, 8)}`, `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]);
  return row.id;
}
async function conversation(t: TenantFixture, widgetId: string | null): Promise<Chat> {
  const owner = t.users.owner.userId;
  const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Visitor') RETURNING id",
    [t.accountId, owner, widgetId ? '' : `9177${randomBytes(4).readUInt32BE(0)}`.slice(0, 12)]);
  const [row] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id,whatsapp_config_id)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [t.accountId, owner, contact.id, widgetId ? 'webchat' : 'whatsapp', widgetId, widgetId ? null : t.whatsappConfigId]);
  return { contactId: contact.id, conversationId: row.id };
}
async function visit(t: TenantFixture, widgetId: string, startedAt: string, o: {
  page?: string; referrer?: string; utm?: string; chat?: Chat; lead?: boolean; device?: string; browser?: string; country?: string; count?: number;
} = {}) {
  for (let i = 0; i < (o.count ?? 1); i += 1) {
    const [visitor] = await q<{ id: string }>('INSERT INTO web_visitors(account_id,web_widget_id,token_hash) VALUES($1,$2,$3) RETURNING id',
      [t.accountId, widgetId, createHash('sha256').update(randomUUID()).digest('hex')]);
    await q(`INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,page_url,referrer_host,utm_source,contact_id,conversation_id,
        became_lead,lead_at,device,browser,country,started_at,last_seen_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $9 THEN $13::timestamptz END,$10,$11,$12,$13,$13)`,
    [t.accountId, widgetId, visitor.id, o.page ?? 'https://shop.example.com/', o.referrer ?? null, o.utm ?? null, o.chat?.contactId ?? null,
      o.chat?.conversationId ?? null, o.lead ?? false, o.device ?? null, o.browser ?? null, o.country ?? null, startedAt]);
  }
}
const say = (t: TenantFixture, chat: Chat, sender: 'customer' | 'agent', at: string) =>
  q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
    VALUES($1,$2,$3,'text','hello','sent',$4)`, [t.accountId, chat.conversationId, sender, at]);

const report = (role: AccountRole, range = OCTOBER, o: { widgetId?: string; accountId?: string; now?: Date; userId?: string } = {}): Promise<WebchatReport> =>
  withTenant({ accountId: a.accountId, userId: o.userId ?? a.users[role as 'owner'].userId, role },
    (tx) => webchatReport(tx, o.accountId ?? a.accountId, range, previousRange(range), { widgetId: o.widgetId }, o.now ?? NOW));
const sessionsOf = (rows: { key: string; sessions: number }[]) => Object.fromEntries(rows.map((r) => [r.key, r.sessions]));

describe.skipIf(!databases)('website chat report on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'webchat-report' }));
    [w1, w2, wB] = [await widget(a), await widget(a), await widget(b)];

    // October, workspace A: 8 visits on widget 1 and 1 on widget 2; two chats, one of them a lead, one lead without a chat.
    const c1 = await conversation(a, w1), c2 = await conversation(a, w2), wa = await conversation(a, null);
    await visit(a, w1, '2026-10-10T10:00:00Z', { chat: c1, lead: true, utm: ' Newsletter ', referrer: 'google.com', device: 'mobile', browser: 'chrome', country: 'IN' });
    await visit(a, w1, '2026-10-10T11:00:00Z', { lead: true, utm: 'newsletter', device: 'mobile', browser: 'safari', country: 'IN' });
    await visit(a, w1, '2026-10-11T10:00:00Z', { referrer: 'www.google.com', page: 'https://shop.example.com/pricing', device: 'desktop', browser: 'chrome', country: 'US' });
    await visit(a, w1, '2026-10-11T11:00:00Z', { referrer: 'google.com', page: 'https://shop.example.com/pricing' });
    await visit(a, w1, '2026-10-12T10:00:00Z', { referrer: 'shop.example.com' });
    await visit(a, w1, '2026-10-12T11:00:00Z', { referrer: 'www.shop.example.com', page: 'https://shop.example.com:8443/a' });
    await visit(a, w1, '2026-10-12T12:00:00Z', { referrer: 'blog.example.com' });
    await visit(a, w1, '2026-10-12T13:00:00Z');
    await visit(a, w2, '2026-10-13T10:00:00Z', { chat: c2 });
    // First replies: 60 s and 180 s on c1, none on c2; the WhatsApp chat's 5 s must not count.
    await say(a, c1, 'customer', '2026-10-10T10:00:00Z');
    await say(a, c1, 'agent', '2026-10-10T10:01:00Z');
    await say(a, c1, 'customer', '2026-10-10T12:00:00Z');
    await say(a, c1, 'agent', '2026-10-10T12:03:00Z');
    await say(a, c2, 'customer', '2026-10-13T10:00:00Z');
    await say(a, wa, 'customer', '2026-10-14T10:00:00Z');
    await say(a, wa, 'agent', '2026-10-14T10:00:05Z');

    // Either side of midnight UTC, and of a range's edges.
    await visit(a, w1, '2026-11-09T23:30:00Z');
    await visit(a, w1, '2026-11-10T00:30:00Z');
    await visit(a, w1, '2026-11-11T00:00:00Z');

    // Twelve pages for the capped list, September (the period before October) and workspace B.
    for (let i = 1; i <= 12; i += 1) await visit(a, w1, '2026-08-05T10:00:00Z', { page: `https://shop.example.com/p${String(i).padStart(2, '0')}`, count: i === 7 ? 3 : 1 });
    await visit(a, w1, '2026-09-20T10:00:00Z', { count: 2 });
    const cB = await conversation(b, wB);
    await visit(b, wB, '2026-10-10T10:00:00Z', { chat: cB, lead: true, page: 'https://b.example.com/' });
    await say(b, cB, 'customer', '2026-10-10T10:00:00Z');
    await say(b, cB, 'agent', '2026-10-10T10:10:00Z');
  });

  afterAll(async () => {
    if (databases) {
      await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean) as string[]);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('counts visits, chats and leads, and first replies of web chats only', async () => {
    const [{ role }] = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user::text AS role`;
    expect(role).toBe('bodhinox_app');
    const r = await report('owner');
    expect(r.totals).toEqual({ sessions: 9, chats: 2, leads: 2, leadRate: 2 / 9, firstReplyMedianSeconds: 120, firstReplyAnswered: 2, firstReplyUnanswered: 1 });
    expect(r.series.length).toBe(31);
    expect(r.series.find((p) => p.key === '2026-10-10')).toEqual({ key: '2026-10-10', sessions: 2, chats: 1, leads: 2 });
    expect(r.series.reduce((sum, p) => sum + p.sessions, 0)).toBe(9);
    expect(sessionsOf(r.countries)).toEqual({ '': 6, IN: 2, US: 1 });
    expect(sessionsOf(r.devices)).toEqual({ '': 6, mobile: 2, desktop: 1 });
    expect(sessionsOf(r.browsers)).toEqual({ '': 6, chrome: 2, safari: 1 });
  });

  it('reads the source: utm first, the site itself is direct, www. is dropped', async () => {
    const r = await report('owner', OCTOBER, { widgetId: w1 });
    expect(r.sources.map((s) => [s.key, s.kind, s.sessions])).toEqual([
      ['', 'direct', 3], ['google.com', 'search', 2], ['utm:newsletter', 'campaign', 2], ['blog.example.com', 'referral', 1]]);
  });

  it('puts a visit on its local day, with half-open range edges', async () => {
    const at = async (from: string, to: string, tz: string) =>
      sessionsOf((await report('owner', days(from, to, tz))).series.filter((p) => p.sessions));
    expect(await at('2026-11-08', '2026-11-12', 'UTC')).toEqual({ '2026-11-09': 1, '2026-11-10': 1, '2026-11-11': 1 });
    expect(await at('2026-11-08', '2026-11-12', 'Asia/Kolkata')).toEqual({ '2026-11-10': 2, '2026-11-11': 1 });
    expect(await at('2026-11-08', '2026-11-12', 'America/Los_Angeles')).toEqual({ '2026-11-09': 2, '2026-11-10': 1 });
    expect(await at('2026-11-10', '2026-11-10', 'UTC')).toEqual({ '2026-11-10': 1 });
  });

  it("[TEN-01] never shows another workspace's visits, widgets or replies", async () => {
    const mine = await report('owner');
    expect(mine.pages.some((p) => p.key.includes('b.example.com'))).toBe(false);
    const foreignWidget = await report('owner', OCTOBER, { widgetId: wB });
    expect(foreignWidget.totals).toMatchObject({ sessions: 0, chats: 0, leads: 0, firstReplyAnswered: 0, firstReplyUnanswered: 0 });
    // Even a wrong account id in the query finds nothing: RLS hides B's rows from A's transaction.
    const foreignAccount = await report('owner', OCTOBER, { accountId: b.accountId });
    expect(foreignAccount.totals).toMatchObject({ sessions: 0, chats: 0, firstReplyAnswered: 0 });
    expect(foreignAccount.pages).toEqual([]);
  });

  it('shows a channel-limited member figures only when the scope includes website chat', async () => {
    expect((await report('agent')).totals).toMatchObject({ sessions: 9, firstReplyAnswered: 2 });
    await q('INSERT INTO member_channel_scopes(account_id,user_id,webchat) VALUES($1,$2,false),($1,$3,false)',
      [a.accountId, a.users.agent.userId, a.users.admin.userId]);
    const limited = await report('agent');
    expect(limited.totals).toMatchObject({ sessions: 0, chats: 0, leads: 0, leadRate: null, firstReplyAnswered: 0, firstReplyUnanswered: 0 });
    expect(limited.pages).toEqual([]);
    expect((await report('admin')).totals.sessions).toBe(9);
    await q('UPDATE member_channel_scopes SET webchat=true WHERE account_id=$1 AND user_id=$2', [a.accountId, a.users.agent.userId]);
    expect((await report('agent')).totals).toMatchObject({ sessions: 9, firstReplyAnswered: 2 });
  });

  it('keeps the ten busiest pages, busiest first', async () => {
    const { pages } = await report('owner', days('2026-08-01', '2026-08-31'));
    expect(pages).toHaveLength(10);
    expect(pages.map((p) => p.key.slice(-3))).toEqual(['p07', 'p01', 'p02', 'p03', 'p04', 'p05', 'p06', 'p08', 'p09', 'p10']);
    expect(pages[0].sessions).toBe(3);
  });

  it('compares with the previous period only when all its visits are still stored', async () => {
    const old = await report('owner');
    expect(old.previous).toBeNull();
    expect(old.completeFromDay).toBe('2026-11-16');
    // Seen from early October, the period before 10-12 October (7-9 October) is complete.
    const recent = await report('owner', days('2026-10-10', '2026-10-12'), { now: new Date('2026-10-13T00:00:00Z') });
    expect(recent.previous).toMatchObject({ sessions: 0 });
    expect((await report('owner', days('2026-09-25', '2026-09-30'), { now: new Date('2026-10-01T00:00:00Z') })).previous).toMatchObject({ sessions: 2 });
  });

  it('narrows everything to one widget', async () => {
    const two = await report('owner', OCTOBER, { widgetId: w2 });
    expect(two.totals).toEqual({ sessions: 1, chats: 1, leads: 0, leadRate: 0, firstReplyMedianSeconds: null, firstReplyAnswered: 0, firstReplyUnanswered: 1 });
    const one = await withTenant(a.context, (tx) => webchatTotals(tx, a.accountId, OCTOBER, { widgetId: w1 }));
    expect(one).toMatchObject({ sessions: 8, chats: 1, firstReplyAnswered: 2, firstReplyUnanswered: 0 });
  });

  it('is offered on the Overview only with the switch, the plan feature and a widget', async () => {
    const available = (t: TenantFixture) => withTenant(t.context, (tx) => webchatReportAvailable(tx, t.accountId));
    const feature = (on: boolean) => q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, $2::jsonb, '{}'::jsonb, 'web chat report test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [a.accountId, JSON.stringify({ web_chat: on })]);
    const before = process.env.WEBCHAT_ENABLED;
    try {
      await feature(true);
      delete process.env.WEBCHAT_ENABLED;
      expect(await available(a)).toBe(false);
      process.env.WEBCHAT_ENABLED = 'true';
      expect(await available(a)).toBe(true);
      await feature(false);
      expect(await available(a)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.WEBCHAT_ENABLED; else process.env.WEBCHAT_ENABLED = before;
    }
  });
});
