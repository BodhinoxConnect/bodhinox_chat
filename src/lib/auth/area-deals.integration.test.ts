// Figures and names of deals follow the area Deals of a member's custom role, also in the answers of other areas; which
// WhatsApp numbers a member may work on follows the area Chats. Through the real routes, on PostgreSQL as the app role.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { AREAS } from './route-areas';
import { setRouteHeader } from './route-header';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

const TITLE = 'Kitchen for Asha';
const STAGE = 'Quote sent';
const AD = '120330001';
const CAMPAIGN = '120330000';
const CARDS = [
  { id: 'deals', measures: ['deals.created', 'deals.value'], group: 'pipeline' },
  { id: 'both', measures: ['contacts.new', 'deals.created'], group: 'time' },
  { id: 'contacts', measures: ['contacts.new'], group: 'time' },
];

describe.skipIf(!fixtureDatabaseUrls())('the area Deals in the answers of other areas, on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  /** `admin` keeps the built-in role; `member` is given the custom roles. */
  let admin: FixtureUser, member: FixtureUser;
  let a: string, contact: string, deal: string, other: string, booking: string, second: string, task: string;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  /** Manage everywhere, except what is named. */
  const give = (but: Record<string, string>, base: 'admin' | 'agent' = 'admin') =>
    setCustomRole(member, { base, access: { ...Object.fromEntries(AREAS.map((area) => [area, base])), ...but } });

  const ROUTES: Record<string, () => Promise<object>> = {
    explore: () => import('@/app/api/analytics/explore/route'),
    charts: () => import('@/app/api/dashboard/charts/route'),
    operations: () => import('@/app/api/dashboard/operations/route'),
    ads: () => import('@/app/api/meta-ads/ads/route'),
    conversions: () => import('@/app/api/meta-ads/conversions/route'),
    resolve: () => import('@/app/api/meta-ads/conversions/[id]/resolve/route'),
    merge: () => import('@/app/api/contacts/merge/route'),
    settings: () => import('@/app/api/appointments/settings/route'),
    booking: () => import('@/app/api/appointments/[id]/route'),
    bookingDeals: () => import('@/app/api/appointments/[id]/deals/route'),
    dealStages: () => import('@/app/api/appointments/deal-stages/route'),
    bookingTasks: () => import('@/app/api/appointments/tasks/route'),
    tasks: () => import('@/app/api/tasks/route'),
    task: () => import('@/app/api/tasks/[id]/route'),
    bookingTask: () => import('@/app/api/appointments/tasks/[id]/route'),
    summary: () => import('@/app/api/contacts/[id]/summary/route'),
    timeline: () => import('@/app/api/contacts/[id]/timeline/route'),
    numbers: () => import('@/app/api/whatsapp/numbers/route'),
    number: () => import('@/app/api/whatsapp/numbers/[id]/route'),
  };
  async function call(user: FixtureUser, route: keyof typeof ROUTES, url: string, params: Record<string, string> = {}, method = 'GET', body?: unknown) {
    const request = await signedRequest(user, method, url, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((await ROUTES[route]() as Record<string, never>)[method], request, params);
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text || 'null') };
  }
  /** The same question for the built-in admin, a custom role with View in Deals and one without Deals. */
  async function ask(route: keyof typeof ROUTES, url: string, params: Record<string, string> = {}) {
    const builtIn = await call(admin, route, url, params);
    await give({ deals: 'viewer' });
    const withDeals = await call(member, route, url, params);
    await give({ deals: 'none' });
    const without = await call(member, route, url, params);
    return { builtIn, withDeals, without };
  }
  const linked = async () => (await q('SELECT deal_id::text AS id FROM appointments WHERE id=$1', [booking]))[0].id;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'area-deals' });
    ({ admin, agent: member } = pair.a.users);
    ({ accountId: a, contactId: contact, appointmentId: booking } = pair.a);
    const by = pair.a.users.owner.userId;
    const { deals, pipelines, pipeline_stages: stage } = pair.a.ids;
    deal = deals;
    await q('UPDATE pipeline_stages SET name=$2 WHERE id=$1', [stage, STAGE]);
    await q("UPDATE deals SET title=$2,value=700,currency='INR',status='open' WHERE id=$1", [deal, TITLE]);
    other = await id(`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,value,currency,status) VALUES($1,$2,$3,$4,$5,'Another kitchen',50,'INR','open')`,
      [a, by, pipelines, stage, contact]);
    await q('UPDATE appointments SET deal_id=$2 WHERE id=$1', [booking, deal]);
    task = await id(`INSERT INTO tasks(account_id,contact_id,deal_id,kind,title,closing_date,assigned_to) VALUES($1,$2,$3,'deal_closing',$4,current_date,$5)`,
      [a, contact, deal, TITLE, member.userId]);
    await q(`INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data) VALUES($1,'deal.stage_changed','deal',$2,$3,$4)`,
      [a, deal, contact, JSON.stringify({ to_stage_id: stage })]);
    const referral = await id(`INSERT INTO ad_referrals(account_id,contact_id,conversation_id,wa_message_id,source_type,source_id) VALUES($1,$2,$3,$4,'ad',$5)`,
      [a, contact, pair.a.conversationId, `wamid.${randomUUID()}`, AD]);
    for (const [source, value] of [['deal', 700], ['order', 90]])
      await q(`INSERT INTO capi_events(account_id,event_name,event_id,source,source_id,contact_id,ad_referral_id,value,currency,event_time,status)
        VALUES($1,'Purchase',$2,$3,$2,$4,$5,$6,'INR',now(),'sent')`, [a, `${source}:${randomUUID()}`, source, contact, referral, value]);
    await q("UPDATE whatsapp_config SET display_name='Front desk',display_phone_number='919876543210' WHERE id=$1", [pair.a.whatsappConfigId]);
    second = await id(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,display_phone_number)
      VALUES($1,$2,$3,'unused','connected','Showroom','919876500000')`, [a, by, `p-${randomUUID()}`]);
  }, 120_000);
  beforeEach(() => {
    for (const [key, value] of Object.entries({ META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '1',
      TASKS_ON_LEADS_ENABLED: 'true' })) vi.stubEnv(key, value);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('custom charts: a card with deals needs the area Deals, the other cards of the request do not', async () => {
    const { builtIn, withDeals, without } = await ask('explore', `/api/analytics/explore?preset=30d&cards=${encodeURIComponent(JSON.stringify(CARDS))}`);
    expect(builtIn.body.cards.map((c: { status: string }) => c.status)).toEqual(['ok', 'ok', 'ok']);
    expect(builtIn.body.cards[0].totals).toEqual([2, 75000]);
    expect(withDeals.body.cards).toEqual(builtIn.body.cards);
    expect(without.status).toBe(200);
    expect(without.body.cards.map((c: { status: string }) => c.status)).toEqual(['role', 'role', 'ok']);
    expect(without.body.cards[0]).toMatchObject({ rows: [], totals: [], columns: [], currency: null });
    expect(without.body.cards[2]).toEqual(builtIn.body.cards[2]);
  });

  it('dashboard: open deals per stage and the pipelines', async () => {
    const charts = await ask('charts', '/api/dashboard/charts?days=7');
    expect(charts.builtIn.body.dealsByStage).toEqual([{ stageId: pair.a.ids.pipeline_stages, count: 2, value: 750 }]);
    expect(charts.withDeals.body).toEqual(charts.builtIn.body);
    const { dealsByStage: _stages, ...rest } = charts.builtIn.body;
    void _stages;
    expect(charts.without).toMatchObject({ status: 200 });
    expect(charts.without.body).toEqual(rest);

    const operations = await ask('operations', '/api/dashboard/operations?days=7');
    expect(operations.builtIn.body.pipelines).toEqual([expect.objectContaining({ name: 'Pipeline', open: 2, won: 0, lost: 0 })]);
    expect(operations.withDeals.body).toEqual(operations.builtIn.body);
    const { pipelines: _pipelines, ...others } = operations.builtIn.body;
    void _pipelines;
    expect(operations.without).toMatchObject({ status: 200 });
    expect(operations.without.body).toEqual(others);
  });

  it('ads: the purchases that come from deals, and their amounts', async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const ads = await ask('ads', `/api/meta-ads/ads?level=ad&from=${day(-2)}&to=${day(1)}`);
    expect(ads.builtIn.body.rows).toEqual([expect.objectContaining({ id: AD, purchases: 2, conversationsInBodhinox: 1 })]);
    expect(ads.withDeals.body).toEqual(ads.builtIn.body);
    expect(ads.without.body.rows).toEqual([{ ...ads.builtIn.body.rows[0], purchases: 1 }]);

    const amounts = (body: { events: { source: string; value: number | null; currency: string | null }[] }) =>
      Object.fromEntries(body.events.map((e) => [e.source, [e.value, e.currency]]));
    const events = await ask('conversions', '/api/meta-ads/conversions');
    expect(amounts(events.builtIn.body)).toEqual({ deal: [700, 'INR'], order: [90, 'INR'] });
    expect(events.withDeals.body).toEqual(events.builtIn.body);
    expect(amounts(events.without.body)).toEqual({ deal: [null, null], order: [90, 'INR'] });
  });

  it('ads: a campaign counts the purchases of its ads, and a settled event has no amount without the area', async () => {
    const connection = await id('INSERT INTO meta_ad_connections(account_id,connected_by) VALUES($1,$2)', [a, admin.userId]);
    for (const [level, object] of [['campaign', CAMPAIGN], ['ad', AD]])
      await q(`INSERT INTO meta_ad_insights(account_id,connection_id,level,object_id,campaign_id,name,day,currency,spend,impressions,clicks,leads)
        VALUES($1,$2,$3,$4,$5,'Kitchens',current_date,'INR',50,1,1,1)`, [a, connection, level, object, CAMPAIGN]);
    try {
      const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const ads = await ask('ads', `/api/meta-ads/ads?level=campaign&from=${day(-2)}&to=${day(1)}`);
      expect(ads.builtIn.body.rows).toEqual([expect.objectContaining({ id: CAMPAIGN, purchases: 2 })]);
      expect(ads.withDeals.body).toEqual(ads.builtIn.body);
      expect(ads.without.body.rows).toEqual([{ ...ads.builtIn.body.rows[0], purchases: 1 }]);
    } finally {
      await q('DELETE FROM meta_ad_insights WHERE account_id=$1', [a]);
      await q('DELETE FROM meta_ad_connections WHERE account_id=$1', [a]);
    }

    const settle = async (user: FixtureUser, source = 'deal') => {
      const event = await id(`INSERT INTO capi_events(account_id,event_name,event_id,source,source_id,contact_id,value,currency,event_time,status)
        VALUES($1,'Purchase',$2,$3,$2,$4,55,'INR',now(),'unknown')`, [a, `${source}:${randomUUID()}`, source, contact]);
      const { status, body } = await call(user, 'resolve', `/api/meta-ads/conversions/${event}/resolve`, { id: event }, 'POST', { resolution: 'confirmed_sent' });
      await q('DELETE FROM capi_events WHERE id=$1', [event]);
      return [status, body.event.resolution, body.event.value, body.event.currency];
    };
    expect(await settle(admin)).toEqual([200, 'confirmed_sent', 55, 'INR']);
    await give({ deals: 'viewer' });
    expect(await settle(member)).toEqual([200, 'confirmed_sent', 55, 'INR']);
    await give({ deals: 'none' });
    expect(await settle(member)).toEqual([200, 'confirmed_sent', null, null]);
    expect(await settle(member, 'order')).toEqual([200, 'confirmed_sent', 55, 'INR']);
  });

  it('booking settings: the stage for completed bookings follows the area Deals, the other settings do not', async () => {
    const save = (user: FixtureUser, body: object) => call(user, 'settings', '/api/appointments/settings', {}, 'PATCH', body);
    const stored = async () => (await q('SELECT completed_deal_stage_id::text AS stage, hold_minutes AS hold FROM appointment_settings WHERE account_id=$1', [a]))[0];
    const stage = pair.a.ids.pipeline_stages;
    expect((await save(admin, { completed_deal_stage_id: stage, hold_minutes: 20 })).status).toBe(200);
    await give({ deals: 'none' });
    for (const completed_deal_stage_id of [null, stage]) expect((await save(member, { completed_deal_stage_id, hold_minutes: 25 })).status).toBe(403);
    expect(await stored()).toEqual({ stage, hold: 20 });
    expect(await save(member, { hold_minutes: 30 })).toMatchObject({ status: 200, body: { settings: { hold_minutes: 30 } } });
    expect(await stored()).toEqual({ stage, hold: 30 });
    await give({ deals: 'viewer' });
    expect((await save(member, { completed_deal_stage_id: null })).status).toBe(200);
    expect(await stored()).toEqual({ stage: null, hold: 30 });
  });

  it('merging contacts: the number of deals follows the area Deals, and the deals always move', async () => {
    const person = (phone: string) => id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Ravi',$3)", [a, admin.userId, phone]);
    const [keep, extra] = [await person('919811100011'), await person('')];
    const moving = await id(`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,value,currency,status) VALUES($1,$2,$3,$4,$5,'Wardrobe',10,'INR','open')`,
      [a, admin.userId, pair.a.ids.pipelines, pair.a.ids.pipeline_stages, extra]);
    const preview = await ask('merge', `/api/contacts/merge?keep_id=${keep}&merge_id=${extra}`);
    expect(preview.builtIn).toMatchObject({ status: 200, body: { counts: { deals: 1 } } });
    expect(preview.withDeals.body).toEqual(preview.builtIn.body);
    const { deals: _deals, ...others } = preview.builtIn.body.counts;
    void _deals;
    expect(preview.without).toMatchObject({ status: 200 });
    expect(preview.without.body).toEqual({ counts: others });
    const merged = await call(member, 'merge', '/api/contacts/merge', {}, 'POST', { keep_id: keep, merge_id: extra });
    expect(merged).toMatchObject({ status: 200 });
    expect(merged.body).toEqual({ counts: others });
    expect((await q('SELECT contact_id::text AS id FROM deals WHERE id=$1', [moving]))[0].id).toBe(keep);
    await q('DELETE FROM deals WHERE id=$1', [moving]);
  });

  it('a custom role with nothing stored for Deals has the access that follows from its base role', async () => {
    const access = Object.fromEntries(AREAS.filter((area) => area !== 'deals').map((area) => [area, 'admin']));
    await setCustomRole(member, { base: 'admin', access });
    for (const [route, url, params] of [['charts', '/api/dashboard/charts?days=7'], ['summary', `/api/contacts/${contact}/summary`, { id: contact }],
      ['tasks', '/api/tasks?scope=all'], ['conversions', '/api/meta-ads/conversions'], ['bookingDeals', `/api/appointments/${booking}/deals`, { id: booking }]] as const) {
      const builtIn = await call(admin, route, url, params);
      expect(builtIn.status).toBe(200);
      expect((await call(member, route, url, params)).body).toEqual(builtIn.body);
    }
  });

  it('booking: the linked deal, the deals to link and the stages', async () => {
    const detail = await ask('booking', `/api/appointments/${booking}`, { id: booking });
    expect(detail.builtIn.body.links.deal).toEqual({ id: deal, title: TITLE, status: 'open', stage_name: STAGE });
    expect(detail.withDeals.body).toEqual(detail.builtIn.body);
    expect(detail.without.body).toEqual({ ...detail.builtIn.body, links: { ...detail.builtIn.body.links, deal: null } });
    const options = await ask('bookingDeals', `/api/appointments/${booking}/deals`, { id: booking });
    expect(options.builtIn.text).toContain(TITLE);
    expect(options.withDeals.body).toEqual(options.builtIn.body);
    expect(options.without.status).toBe(403);
    const stages = await ask('dealStages', '/api/appointments/deal-stages');
    expect(stages.builtIn.text).toContain(STAGE);
    expect(stages.withDeals.body).toEqual(stages.builtIn.body);
    expect(stages.without.status).toBe(403);
  });

  it('booking: linking and unlinking a deal needs the area Deals, other changes keep the link', async () => {
    const patch = (user: FixtureUser, body: object) => call(user, 'booking', `/api/appointments/${booking}`, { id: booking }, 'PATCH', body);
    await give({ deals: 'none' });
    for (const deal_id of [other, null]) expect((await patch(member, { action: 'deal', deal_id })).status).toBe(403);
    expect((await patch(member, { action: 'details', outcome_note: 'Called' })).status).toBe(200);
    expect(await linked()).toBe(deal);
    await give({ deals: 'viewer' });
    expect((await patch(member, { action: 'deal', deal_id: other })).status).toBe(200);
    expect(await linked()).toBe(other);
    expect((await patch(admin, { action: 'deal', deal_id: null })).status).toBe(200);
    expect(await linked()).toBeNull();
    expect((await patch(admin, { action: 'deal', deal_id: deal })).status).toBe(200);
    expect(await linked()).toBe(deal);
  });

  it('contact panel and tasks: the deals of a customer and their titles', async () => {
    const summary = await ask('summary', `/api/contacts/${contact}/summary`, { id: contact });
    expect(summary.builtIn.body.deals).toMatchObject({ count: 2, items: expect.arrayContaining([expect.objectContaining({ title: TITLE, value: 700 })]) });
    expect(summary.withDeals.body).toEqual(summary.builtIn.body);
    expect(summary.without.body).toEqual({ ...summary.builtIn.body, deals: null });

    const timeline = await ask('timeline', `/api/contacts/${contact}/timeline`, { id: contact });
    const kinds = (body: { events: { subject: { kind: string } }[] }) => body.events.map((e) => e.subject.kind);
    expect(kinds(timeline.builtIn.body)).toContain('deal');
    expect(timeline.withDeals.body).toEqual(timeline.builtIn.body);
    expect(kinds(timeline.without.body)).toEqual(kinds(timeline.builtIn.body).filter((kind) => kind !== 'deal'));

    for (const [route, url] of [['tasks', '/api/tasks?scope=all'], ['bookingTasks', '/api/appointments/tasks']] as const) {
      const tasks = await ask(route, url);
      expect(tasks.builtIn.text).toContain(TITLE);
      expect(tasks.withDeals.body).toEqual(tasks.builtIn.body);
      expect(tasks.without.text).not.toContain(TITLE);
      expect(tasks.without.body.tasks).toEqual([expect.objectContaining({ id: task, title: 'Deal' })]);
    }
    await give({ deals: 'none' });
    const done = await call(member, 'task', `/api/tasks/${task}`, { id: task }, 'PATCH', { note: 'Ask about the tiles' });
    expect(done).toMatchObject({ status: 200, body: { item: { id: task, title: 'Deal', note: 'Ask about the tiles' } } });
    const moved = (user: FixtureUser) => call(user, 'bookingTask', `/api/appointments/tasks/${task}`, { id: task }, 'PATCH', { status: 'open' });
    expect((await moved(member)).text).not.toContain(TITLE);
    expect((await moved(admin)).text).toContain(TITLE);
    expect((await q('SELECT title FROM tasks WHERE id=$1', [task]))[0].title).toBe(TITLE);
  });

  it.each([['task', '/api/tasks'], ['bookingTask', '/api/appointments/tasks']] as const)('the title of a closing reminder (%s): only a member with the area Deals changes it, every other field is saved', async (route, path) => {
    const stored = async () => (await q('SELECT title FROM tasks WHERE id=$1', [task]))[0].title;
    const own = await id("INSERT INTO tasks(account_id,contact_id,kind,title,assigned_to) VALUES($1,$2,'manual','Call back',$3)", [a, contact, member.userId]);
    try {
      const patch = (user: FixtureUser, body: object, which = task) => call(user, route, `${path}/${which}`, { id: which }, 'PATCH', body);
      await give({ deals: 'none' });
      const due = '2027-03-05T00:00:00.000Z';
      expect(await patch(member, { title: 'Deal', due_at: due })).toMatchObject({ status: 200, body: { item: { title: 'Deal', due_at: due } } });
      expect(await stored()).toBe(TITLE);
      expect((await patch(member, { title: 'Something else' })).status).toBe(200);
      expect(await stored()).toBe(TITLE);
      expect(await patch(member, { title: 'Call today' }, own)).toMatchObject({ status: 200, body: { item: { title: 'Call today' } } });
      await give({ deals: 'viewer' });
      for (const [user, title] of [[member, 'Kitchen, by the member'], [admin, TITLE]] as const) {
        expect(await patch(user, { title })).toMatchObject({ status: 200, body: { item: { title } } });
        expect(await stored()).toBe(title);
      }
    } finally {
      await q('DELETE FROM tasks WHERE id=$1', [own]);
      await q('UPDATE tasks SET title=$2,due_at=NULL WHERE id=$1', [task, TITLE]);
    }
  });

  it('numbers: which ones a custom role may work on follows Chats, and Manage in Channels still manages all of them', async () => {
    const list = async (user: FixtureUser) => Object.fromEntries((await call(user, 'numbers', '/api/whatsapp/numbers')).body.numbers
      .map((n: { id: string; display_name: string; accessible: boolean; display_phone_number: string | null }) => [n.id, [n.display_name, n.accessible, n.display_phone_number]]));
    const main = pair.a.whatsappConfigId;
    const all = { [main]: ['Front desk', true, '919876543210'], [second]: ['Showroom', true, '919876500000'] };
    const limited = { ...all, [main]: ['Front desk', false, null] };
    await q('INSERT INTO member_channel_scopes(account_id,user_id) SELECT $1,x FROM unnest($2::uuid[]) x', [a, [admin.userId, member.userId]]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) SELECT $1,x,$3 FROM unnest($2::uuid[]) x', [a, [admin.userId, member.userId], second]);
    try {
      await setCustomRole(member, null);
      expect(await list(admin)).toEqual(all);
      expect(await list(member)).toEqual(limited);
      await give({ chats: 'admin', channels: 'viewer' });
      expect(await list(member)).toEqual(all);
      await give({ chats: 'agent' });
      expect(await list(member)).toEqual(limited);
      const renamed = await call(member, 'number', `/api/whatsapp/numbers/${main}`, { id: main }, 'PATCH', { display_name: 'Reception' });
      expect(renamed).toMatchObject({ status: 200, body: { number: { id: main, display_name: 'Reception' } } });
    } finally {
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a]);
    }
  });
});
