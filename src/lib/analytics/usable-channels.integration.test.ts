/// <reference types="vite/client" />
// Every report that takes a number, an Instagram account or a widget, on PostgreSQL as the app role: one shared check of the filter,
// the lists the filters are made of, and jobs without a member.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { assertChannelUsable, reportNumbers } from './usable-channels';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/instagram/config', async (original) => ({ ...(await original<typeof import('@/lib/instagram/config')>()), instagramConfig: () => ({}), instagramStatus: () => ({ enabled: true }) }));

const CARDS = encodeURIComponent(JSON.stringify([{ id: 'a', measures: ['chats.new'], group: 'channel' }]));
type Handler = (request: Request) => Promise<Response>;
const at = (load: () => Promise<{ GET: Handler }>, path: string) => ({ load, path });
const api = '/api/analytics';
/** The reports that read ?number=. The team member of the detail is filled in below. */
const NUMBER_REPORTS = {
  overview: at(() => import('@/app/api/analytics/overview/route'), `${api}/overview?preset=30d`),
  trends: at(() => import('@/app/api/analytics/trends/route'), `${api}/trends?preset=30d`),
  attention: at(() => import('@/app/api/analytics/attention/route'), `${api}/attention?preset=30d`),
  automations: at(() => import('@/app/api/analytics/automations/route'), `${api}/automations?preset=30d`),
  calls: at(() => import('@/app/api/analytics/calls/route'), `${api}/calls?preset=30d`),
  explore: at(() => import('@/app/api/analytics/explore/route'), `${api}/explore?preset=30d&cards=${CARDS}`),
  point: at(() => import('@/app/api/analytics/point/route'), `${api}/point?preset=30d&metric=new&group=channel&key=whatsapp`),
  failures: at(() => import('@/app/api/analytics/failures/route'), `${api}/failures?preset=30d`),
  'failures export': at(() => import('@/app/api/analytics/failures/export/route'), `${api}/failures/export?preset=30d`),
  'inbox reports': at(() => import('@/app/api/analytics/inbox-reports/route'), `${api}/inbox-reports?preset=30d`),
  'chats without an answer': at(() => import('@/app/api/analytics/inbox-reports/unanswered/route'), `${api}/inbox-reports/unanswered?preset=30d`),
  'message log': at(() => import('@/app/api/analytics/message-log/route'), `${api}/message-log?preset=30d`),
  team: at(() => import('@/app/api/analytics/team/route'), `${api}/team?preset=30d`),
  'team member': at(() => import('@/app/api/analytics/team/route'), `${api}/team?preset=30d&member=MEMBER`),
};
const ACCOUNT_REPORTS = {
  'Instagram insights': at(() => import('@/app/api/analytics/instagram/route'), `${api}/instagram?preset=30d`),
  'Instagram account': at(() => import('@/app/api/analytics/instagram-account/route'), `${api}/instagram-account?preset=30d`),
  'Instagram home': at(() => import('@/app/api/instagram/home/route'), '/api/instagram/home?'),
};
const WIDGET_REPORTS = {
  'website chat': at(() => import('@/app/api/analytics/webchat/route'), `${api}/webchat?preset=30d`),
  'website chat export': at(() => import('@/app/api/analytics/webchat/export/route'), `${api}/webchat/export?preset=30d`),
};
const MALFORMED = ['nope', "' OR 1=1 --", '11111111-1111-4111-8111-11111111111'];

describe.skipIf(!fixtureDatabaseUrls())('reports use one shared check for the channel filter, on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let A = '', B = '', main = '', second = '', shop = '', studio = '', widget = '', foreignShop = '', foreignWidget = '';
  let agent: FixtureUser, viewer: FixtureUser, admin: FixtureUser, owner: FixtureUser;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  /** Limits a member to these channels; null takes the limit away. */
  const limitTo = async (user: FixtureUser, to: { numbers?: string[]; accounts?: string[]; webchat?: boolean } | null) => {
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [A, user.userId]);
    if (!to) return;
    await q('INSERT INTO member_channel_scopes(account_id,user_id,webchat) VALUES($1,$2,$3)', [A, user.userId, to.webchat ?? false]);
    for (const number of to.numbers ?? []) await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, user.userId, number]);
    for (const account of to.accounts ?? []) await q('INSERT INTO member_channel_grants(account_id,user_id,instagram_account_id) VALUES($1,$2,$3)', [A, user.userId, account]);
  };
  const get = async (user: FixtureUser, report: { load: () => Promise<{ GET: Handler }>; path: string }, filter = '') => {
    const { GET } = await report.load();
    const request = await signedRequest(user, 'GET', `${report.path.replace('MEMBER', agent.userId)}${filter && `&${filter}`}`);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute(GET, request);
    // The Instagram home says when it was read.
    return { status: response.status, body: (await response.text()).replace(/"since":"[^"]+",/, '') };
  };
  const listed = async (user: FixtureUser, report = NUMBER_REPORTS.overview) => JSON.parse((await get(user, report)).body).numbers;
  const everyNumber = () => [{ id: main, label: 'Main', isDefault: true }, { id: second, label: 'Second', isDefault: false }];

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'reports' });
    [A, B] = [pair.a.accountId, pair.b.accountId];
    main = pair.a.whatsappConfigId;
    ({ agent, viewer, admin, owner } = pair.a.users);
    await q("UPDATE whatsapp_config SET display_name='Main', is_default=true WHERE id=$1", [main]);
    second = await id(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name)
      VALUES($1,$2,$3,$4,'x','disconnected','Second')`, [A, owner.userId, `reports-${randomUUID()}`, `reports-waba-${randomUUID()}`]);
    const account = (workspace: string, user: string, name: string, created: string) => id(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id,created_at)
      VALUES($1,$2,$3,'x',ARRAY['instagram_business_basic'],$4,$5)`, [workspace, String(Math.floor(Math.random() * 1e15)), name, user, created]);
    shop = await account(A, owner.userId, 'shop', '2020-01-01');
    studio = await account(A, owner.userId, 'studio', '2020-01-02');
    foreignShop = await account(B, pair.b.users.owner.userId, 'elsewhere', '2020-01-01');
    const site = (workspace: string) => id('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3)', [workspace, 'Site', `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]);
    [widget, foreignWidget] = [await site(A), await site(B)];
    for (const workspace of [A, B]) await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
      VALUES($1,'{"web_chat":true,"advanced_reports":true,"contact_export":true}','{}','report filters test','ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features=EXCLUDED.features`, [workspace]);
  }, 180_000);
  beforeEach(() => {
    for (const name of ['WHATSAPP_CALLING_ENABLED', 'INBOX_REPORTS_ENABLED', 'MESSAGE_LOG_ENABLED', 'FAILURE_REPORT_ENABLED', 'WEBCHAT_ENABLED', 'INSTAGRAM_ENABLED', 'IG_INSIGHTS_ENABLED'])
      vi.stubEnv(name, 'true');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const user of [agent, viewer, admin]) await limitTo(user, null);
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([A, B]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  /** One kind of filter on one report, for every kind of member. */
  const check = async (report: { load: () => Promise<{ GET: Handler }>; path: string }, key: string, ids: { mine: string; other: string; foreign: string },
    limit: Parameters<typeof limitTo>[1], none: Parameters<typeof limitTo>[1]) => {
    const ask = async (user: FixtureUser, value: string) => get(user, report, `${key}=${encodeURIComponent(value)}`);
    const nowhere = randomUUID();
    // Without a limit: every channel, and an id of nobody's or of another workspace gives the same empty report.
    for (const user of [owner, admin, agent]) {
      for (const value of [ids.mine, ids.other]) expect((await ask(user, value)).status).toBe(200);
      const [unknown, foreign] = [await ask(user, nowhere), await ask(user, ids.foreign)];
      expect(unknown.status).toBe(200);
      expect(foreign).toEqual(unknown);
    }
    // With a limit: their own channel, in either spelling, and one answer for everything else.
    await limitTo(agent, limit);
    for (const value of [ids.mine, ids.mine.toUpperCase()]) expect((await ask(agent, value)).status).toBe(200);
    expect((await get(agent, report)).status).toBe(200);
    await limitTo(agent, none);
    const refused = await ask(agent, ids.other);
    expect(refused.status).toBe(403);
    for (const value of [ids.other.toUpperCase(), ids.foreign, nowhere]) expect(await ask(agent, value)).toEqual(refused);
    // A limit left on an admin's row does not count.
    await limitTo(admin, none);
    expect((await ask(admin, ids.other)).status).toBe(200);
  };

  it.each(Object.entries(NUMBER_REPORTS))('%s: the number', async (_name, report) => {
    const limit = { numbers: [second] };
    await check(report, 'number', { mine: second, other: main, foreign: pair.b.whatsappConfigId }, limit, limit);
    for (const user of [admin, agent])
      for (const value of MALFORMED) expect((await get(user, report, `number=${encodeURIComponent(value)}`)).status).toBe(400);
  });

  it.each(Object.entries(ACCOUNT_REPORTS))('%s: the account', async (_name, report) => {
    const limit = { accounts: [studio] };
    await check(report, 'account', { mine: studio, other: shop, foreign: foreignShop }, limit, limit);
    expect((await get(agent, report, `account=${encodeURIComponent(` ${shop} `)}`)).status).toBe(403);
    // Not an id: every account, as before.
    for (const value of MALFORMED) expect((await get(agent, report, `account=${encodeURIComponent(value)}`)).status).toBe(200);
  });

  it.each(Object.entries(WIDGET_REPORTS))('%s: the widget', async (_name, report) => {
    await check(report, 'widget', { mine: widget, other: widget, foreign: foreignWidget }, { webchat: true }, { numbers: [main] });
    for (const value of MALFORMED) expect((await get(agent, report, `widget=${encodeURIComponent(value)}`)).status).toBe(400);
  });

  it('follows the Chats level of a custom role, not its Reports level, on every report', async () => {
    const doors = [...Object.values(NUMBER_REPORTS).map((report) => ({ report, mine: `number=${second}`, other: `number=${main}` })),
      ...Object.values(ACCOUNT_REPORTS).map((report) => ({ report, mine: `account=${studio}`, other: `account=${shop}` }))];
    const widgets = Object.values(WIDGET_REPORTS).map((report) => ({ report, mine: '', other: `widget=${widget}` }));
    const answers = async (which: 'mine' | 'other') => {
      const seen = new Set<number>();
      for (const door of [...doors, ...widgets]) seen.add((await get(viewer, door.report, door[which])).status);
      return [...seen];
    };
    // `channels`: Instagram home belongs to that area.
    const role = (chats: string) => setCustomRole(viewer, { base: 'admin', access: { reports: 'admin', channels: 'admin', chats } });
    try {
      await limitTo(viewer, { numbers: [second], accounts: [studio] });
      await role('agent');
      expect(await listed(viewer)).toEqual([{ ...everyNumber()[1], oneOfSeveral: true }]);
      expect(await answers('mine')).toEqual([200]);
      expect(await answers('other')).toEqual([403]);
      await role('admin');
      expect(await listed(viewer)).toEqual(everyNumber());
      expect(await answers('other')).toEqual([200]);
    } finally {
      await setCustomRole(viewer, null);
    }
  });

  it('keeps the filters of the counts for a role with Reports and without Chats, and the lists of chats empty', async () => {
    const { 'chats without an answer': unanswered, 'message log': log, point, ...counts } = NUMBER_REPORTS;
    const read = async (report: { load: () => Promise<{ GET: Handler }>; path: string }, filter = '') => JSON.parse((await get(viewer, report, filter)).body);
    const call = await id(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,started_at,last_event_at)
      VALUES($1,$2,$3,'inbound','missed',now(),now())`, [A, main, `wacid.${randomUUID()}`]);
    const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Point','15550001122')", [A, owner.userId]);
    const chat = await id('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)', [A, owner.userId, contact, main]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,'agent','text','hi','delivered')", [A, chat]);
    const chats = async (user: FixtureUser) => JSON.parse((await get(user, point, `number=${main}`)).body).rows.map((r: { id: string }) => r.id);
    try {
      await setCustomRole(viewer, { base: 'admin', access: { reports: 'admin', channels: 'admin', chats: 'none' } });
      for (const report of [NUMBER_REPORTS.overview, NUMBER_REPORTS.calls]) expect(await listed(viewer, report)).toEqual(everyNumber());
      for (const report of Object.values(counts)) for (const number of [main, second]) expect((await get(viewer, report, `number=${number}`)).status).toBe(200);
      for (const report of Object.values(ACCOUNT_REPORTS)) expect((await get(viewer, report, `account=${studio}`)).status).toBe(200);
      for (const report of Object.values(WIDGET_REPORTS)) expect((await get(viewer, report, `widget=${widget}`)).status).toBe(200);
      expect((await read(NUMBER_REPORTS.calls, `number=${main}`)).calls.numbers).toMatchObject([{ id: main, missed: 1 }]);
      expect((await read(WIDGET_REPORTS['website chat'])).widgets).toMatchObject([{ id: widget }]);
      expect((await read(ACCOUNT_REPORTS['Instagram account'])).account).toMatchObject({ username: 'shop' });
      // One chat after another stays with Chats.
      expect(await chats(owner)).toContain(chat);
      expect(await chats(viewer)).toEqual([]);
      expect((await get(viewer, unanswered)).status).toBe(403);
      expect(JSON.parse((await get(owner, log)).body).messages).toMatchObject([{ conversation_id: chat }]);
      expect((await read(log)).messages).toEqual([]);
      // Their own list of channels still counts.
      await limitTo(viewer, { numbers: [second], accounts: [studio] });
      expect(await listed(viewer)).toEqual([{ ...everyNumber()[1], oneOfSeveral: true }]);
      for (const report of Object.values(counts)) {
        expect((await get(viewer, report, `number=${second}`)).status).toBe(200);
        expect((await get(viewer, report, `number=${main}`)).status).toBe(403);
      }
      for (const report of Object.values(ACCOUNT_REPORTS)) expect((await get(viewer, report, `account=${shop}`)).status).toBe(403);
      expect((await read(NUMBER_REPORTS.calls)).calls.numbers).toEqual([]);
      expect((await read(WIDGET_REPORTS['website chat'])).widgets).toEqual([]);
      expect((await read(ACCOUNT_REPORTS['Instagram account'])).account).toMatchObject({ username: 'studio' });
    } finally {
      await setCustomRole(viewer, null);
      await q('DELETE FROM whatsapp_calls WHERE id=$1', [call]);
      await q('DELETE FROM contacts WHERE id=$1', [contact]);
    }
  });

  it('answers for a campaign on another channel as for an unknown one', async () => {
    const campaign = (number: string | null, channel = 'whatsapp') => id(`INSERT INTO broadcasts(account_id,user_id,name,template_name,message_text,channel,status,whatsapp_config_id)
      VALUES($1,$2,'Campaign','promo',$3,$4,'sent',$5)`, [A, owner.userId, channel === 'instagram' ? 'hi' : null, channel, number]);
    const [onMain, onSecond, open, onShop] = [await campaign(main), await campaign(second), await campaign(null), await campaign(null, 'instagram')];
    const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Follower','15550001123')", [A, owner.userId]);
    const chat = await id(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4)`, [A, owner.userId, contact, shop]);
    await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,conversation_id) VALUES($1,$2,$3,'sent',$4)", [A, onShop, contact, chat]);
    const one = at(() => import('@/app/api/analytics/campaigns/route'), `${api}/campaigns?preset=30d`);
    const several = at(() => import('@/app/api/analytics/compare/campaigns/route'), `${api}/compare/campaigns?`);
    const compared = async (user: FixtureUser, ids: string[]) => (JSON.parse((await get(user, several, `ids=${ids.join(',')}`)).body).campaigns as { id: string }[]).map((c) => c.id).sort();
    const all = [onMain, onSecond, open, onShop];
    const ofRange = async (user: FixtureUser) => {
      const { totals, broadcasts } = JSON.parse((await get(user, one, '')).body).funnel as { totals: { recipients: number }; broadcasts: { id: string }[] };
      return [totals.recipients, broadcasts.map((c) => c.id).filter((c) => all.includes(c)).sort()];
    };
    try {
      const [recipients, rows] = await ofRange(agent);
      expect(rows).toEqual([...all].sort());
      expect(await compared(agent, all)).toEqual([...all].sort());
      await limitTo(agent, { numbers: [second], accounts: [studio] });
      const unknown = await get(agent, one, `broadcast=${randomUUID()}`);
      for (const hidden of [onMain, onShop]) expect(await get(agent, one, `broadcast=${hidden}`)).toEqual(unknown);
      // One from before numbers were kept is for everybody.
      for (const seen of [onSecond, open]) expect(JSON.parse((await get(agent, one, `broadcast=${seen}`)).body).funnel.broadcasts).toMatchObject([{ id: seen }]);
      expect(await compared(agent, all)).toEqual([onSecond, open].sort());
      // The list the comparison is chosen from names the same campaigns; the totals stay the workspace's.
      expect(await ofRange(agent)).toEqual([recipients, [onSecond, open].sort()]);
      expect(await ofRange(owner)).toEqual([recipients, [...all].sort()]);
      await limitTo(agent, { accounts: [shop] });
      expect(await compared(agent, all)).toEqual([open, onShop].sort());
      expect(await compared(owner, all)).toEqual([...all].sort());
    } finally {
      await q('DELETE FROM broadcasts WHERE account_id=$1', [A]);
      await q('DELETE FROM contacts WHERE id=$1', [contact]);
    }
  });

  it('gives the calls file to a custom role with Manage in Chats, like the message log', async () => {
    const { requestReport, openReportDownload } = await import('./reports');
    const { createSchedule, updateSchedule, runReportSchedules } = await import('./report-schedules');
    const { createShare, openShare, peekShare } = await import('./report-shares');
    const { POST } = await import('@/app/api/analytics/reports/route');
    const { POST: schedule } = await import('@/app/api/analytics/reports/schedules/route');
    const plan = { kind: 'call_summary', format: 'csv', cadence: 'daily', recipients: [owner.userId] };
    const role = (chats: 'none' | 'agent' | 'admin') => setCustomRole(viewer, { base: 'admin', access: { reports: 'admin', chats } });
    const member = (chats: 'none' | 'agent' | 'admin') => ({ accountId: A, userId: viewer.userId, role: 'admin' as const,
      customRole: { id: A, name: 'Reports', baseRole: 'admin' as const, access: { reports: 'admin' as const, chats } } }) as Parameters<typeof openReportDownload>[0];
    const ask = async (kind: string) => (await POST(await signedRequest(viewer, 'POST', `${api}/reports`, { kind, preset: '7d' }))).status;
    const repeat = async (kind: string) => (await schedule(await signedRequest(viewer, 'POST', `${api}/reports/schedules`, { ...plan, hour_local: 8, kind }))).status;
    const run = randomUUID();
    await q(`INSERT INTO report_runs(id,account_id,kind,format,requested_by,status,object_key,params) VALUES($1::uuid,$2::uuid,'call_summary','csv',$3,'ready',
      $2::text || '/reports/' || $1::text || '.csv','{"from":"2026-10-01","to":"2026-10-07","timezone":"UTC"}')`, [run, A, owner.userId]);
    try {
      const shared = await createShare({ accountId: A, userId: owner.userId, role: 'owner' }, run, { minRole: 'admin', expiresInHours: 1 });
      for (const chats of ['none', 'agent'] as const) {
        await role(chats);
        expect([await ask('call_summary'), await repeat('call_summary')]).toEqual([403, 403]);
        // Counts of the whole workspace only.
        expect(await ask('campaign_daily')).toBe(202);
        await expect(openReportDownload(member(chats), run)).rejects.toMatchObject({ status: 403 });
        await expect(createShare(member(chats), run, { minRole: 'admin', expiresInHours: 1 })).rejects.toMatchObject({ status: 403 });
        for (const open of [openShare, peekShare]) await expect(open(member(chats), shared.id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      }
      await role('admin');
      expect([await ask('call_summary'), await repeat('call_summary')]).toEqual([202, 201]);
      expect(await openReportDownload(member('admin'), run)).toMatchObject({ format: 'csv' });
      expect(await peekShare(member('admin'), shared.id)).toMatchObject({ kind: 'call_summary' });
      expect(await requestReport({ accountId: A, userId: admin.userId, role: 'admin' }, { kind: 'call_summary', range: { preset: '7d' } })).toMatchObject({ status: 'queued' });

      // A schedule from before: paused at its next turn, without a file, and not resumed until the role is back.
      const mine = (await q('SELECT id::text AS id FROM report_schedules WHERE account_id=$1 AND created_by=$2', [A, viewer.userId]))[0].id as string;
      const theirs = await createSchedule({ accountId: A, userId: admin.userId, role: 'admin' }, plan);
      await role('agent');
      await q("UPDATE report_schedules SET next_run_at=now() - interval '1 minute' WHERE account_id=$1", [A]);
      expect((await runReportSchedules(A)).sort((a) => (a.id === mine ? -1 : 1))).toEqual([{ id: mine, outcome: 'paused' }, { id: theirs.id, outcome: 'queued' }]);
      expect(await q('SELECT pause_reason, last_run_id FROM report_schedules WHERE id=$1', [mine])).toEqual([{ pause_reason: 'creator_lost_access', last_run_id: null }]);
      expect(await q('SELECT id FROM report_runs WHERE schedule_id=$1', [mine])).toEqual([]);
      const resume = (actor: Parameters<typeof updateSchedule>[0]) => updateSchedule(actor, mine, { paused: false });
      await expect(resume(member('agent'))).rejects.toMatchObject({ status: 403 });
      await expect(resume({ accountId: A, userId: owner.userId, role: 'owner' })).rejects.toMatchObject({ code: 'creator_lost_access' });
      // Stopping one needs Reports only.
      expect(await updateSchedule(member('agent'), theirs.id, { paused: true })).toMatchObject({ id: theirs.id });
      await role('admin');
      expect(await resume({ accountId: A, userId: owner.userId, role: 'owner' })).toMatchObject({ id: mine });
    } finally {
      await setCustomRole(viewer, null);
      for (const table of ['report_schedules', 'report_runs']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [A]);
    }
  });

  it('gives the health of a number to those who may use it', async () => {
    const health = at(() => import('@/app/api/whatsapp/health/route'), '/api/whatsapp/health?');
    const unknown = await get(agent, health, `number=${randomUUID()}`);
    expect(unknown.status).toBe(404);
    expect((await get(agent, health, `number=${second}`)).status).toBe(200);
    await limitTo(agent, { accounts: [shop] });
    expect(await get(agent, health, `number=${second}`)).toEqual(unknown);
    expect((await get(admin, health, `number=${second}`)).status).toBe(200);
    // A custom role is judged by its Chats level here too, not by its level in Channels.
    try {
      await setCustomRole(viewer, { base: 'admin', access: { channels: 'admin', chats: 'agent' } });
      await limitTo(viewer, { numbers: [second] });
      expect((await get(viewer, health, `number=${second}`)).status).toBe(200);
      expect(await get(viewer, health, `number=${main}`)).toEqual(unknown);
    } finally {
      await setCustomRole(viewer, null);
    }
  });

  it.each([['overview', NUMBER_REPORTS.overview], ['calls', NUMBER_REPORTS.calls]])('%s lists the numbers for the filter', async (_name, report) => {
    // The second one is disconnected.
    for (const user of [owner, admin, agent, viewer]) expect(await listed(user, report)).toEqual(everyNumber());
    await limitTo(agent, { numbers: [main, second] });
    expect(await listed(agent, report)).toEqual(everyNumber());
    await limitTo(agent, { numbers: [second] });
    expect(await listed(agent, report)).toEqual([{ ...everyNumber()[1], oneOfSeveral: true }]);
    await limitTo(agent, { accounts: [shop] });
    expect(await listed(agent, report)).toEqual([]);
    expect((await listed(pair.b.users.admin, report)).map((n: { id: string }) => n.id)).toEqual([pair.b.whatsappConfigId]);
  });

  it('lists widgets, and picks an Instagram account, from those the member may use', async () => {
    const widgets = async (user: FixtureUser) => JSON.parse((await get(user, WIDGET_REPORTS['website chat'])).body).widgets.map((w: { id: string }) => w.id);
    const first = async (user: FixtureUser) => JSON.parse((await get(user, ACCOUNT_REPORTS['Instagram account'])).body).account?.username ?? null;
    for (const user of [admin, agent]) {
      expect(await widgets(user)).toEqual([widget]);
      expect(await first(user)).toBe('shop');
    }
    await limitTo(agent, { accounts: [studio] });
    expect(await widgets(agent)).toEqual([]);
    expect(await first(agent)).toBe('studio');
    await limitTo(agent, { webchat: true });
    expect(await widgets(agent)).toEqual([widget]);
    const status = async (user: FixtureUser) => JSON.parse((await get(user, ACCOUNT_REPORTS['Instagram account'])).body).status;
    expect(await first(agent)).toBeNull();
    expect(await status(agent)).toBe('no_access');
    expect(await status(pair.b.users.agent)).toBe('none');
  });

  it('marks the Instagram accounts the member may use', async () => {
    const { GET } = await import('@/app/api/instagram/status/route');
    const marks = async (user: FixtureUser) => Object.fromEntries((await (await GET(await signedRequest(user, 'GET', '/api/instagram/status'))).json())
      .accounts.map((a: { id: string; accessible: boolean }) => [a.id, a.accessible]));
    for (const user of [owner, agent]) expect(await marks(user)).toEqual({ [shop]: true, [studio]: true });
    await limitTo(agent, { accounts: [studio] });
    expect(await marks(agent)).toEqual({ [shop]: false, [studio]: true });
  });

  it('leaves the message log file to those who may ask for it', async () => {
    const { POST } = await import('@/app/api/analytics/message-log/export/route');
    const post = async (user: FixtureUser, number: string) =>
      (await POST(await signedRequest(user, 'POST', `${api}/message-log/export`, { preset: '7d', number }))).status;
    expect(await post(admin, main)).toBe(202);
    expect(await post(admin, 'nope')).toBe(400);
    expect(await post(agent, main)).toBe(403);
  });

  it('limits nothing without a member', async () => {
    await withTenant({ accountId: A }, async (tx) => {
      await assertChannelUsable(tx, A, 'whatsapp', main);
      await assertChannelUsable(tx, A, 'instagram', shop);
      await assertChannelUsable(tx, A, 'webchat', widget);
      expect(await reportNumbers(tx, A)).toEqual(everyNumber());
    });
  });
});
