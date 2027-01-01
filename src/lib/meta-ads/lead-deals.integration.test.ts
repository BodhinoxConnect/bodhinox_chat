// Deals on the Ads > Leads lists (backlog 57) through the real routes, on PostgreSQL as the app role: which deal counts, the
// stage filter with paging, custom roles without Deals, masked members, the two exports, one deal from two clicks, and
// nothing new while AD_LEAD_DEALS_ENABLED is off.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AREAS } from '@/lib/auth/route-areas';
import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));
const limit = vi.hoisted(() => ({ rows: 50_000 }));
vi.mock('@/lib/audience/export', async (original) => ({ ...(await original<typeof import('@/lib/audience/export')>()), get MAX_EXPORT_ROWS() { return limit.rows; } }));

const ROUTES = {
  forms: () => import('@/app/api/meta-ads/leads/route'),
  chats: () => import('@/app/api/meta-ads/referrals/people/route'),
  formsCsv: () => import('@/app/api/meta-ads/leads/export/route'),
  chatsCsv: () => import('@/app/api/meta-ads/referrals/people/export/route'),
  byAd: () => import('@/app/api/meta-ads/leads/by-ad/route'),
  deal: () => import('@/app/api/meta-ads/leads/deal/route'),
};
const PATHS: Record<keyof typeof ROUTES, string> = {
  forms: 'leads', chats: 'referrals/people', formsCsv: 'leads/export', chatsCsv: 'referrals/people/export', byAd: 'leads/by-ad', deal: 'leads/deal',
};
const META = { META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 's', META_ADS_LOGIN_CONFIG_ID: '2' };
const AD = '120000000071';
const EXTRA = 60; // more than a page

describe.skipIf(!fixtureDatabaseUrls())('deals on the lead lists, on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: string, b: string, pipeline: string, second: string;
  const stage: Record<string, string> = {};
  const contact: Record<string, string> = {};
  const deal: Record<string, string> = {};
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  const seed = String(Date.now()).slice(-7);

  async function call(user: FixtureUser, route: keyof typeof ROUTES, query = '', body?: unknown) {
    const method = body === undefined ? 'GET' : 'POST';
    const request = await signedRequest(user, method, `/api/meta-ads/${PATHS[route]}${query}`, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((await ROUTES[route]() as unknown as Record<string, never>)[method], request, {});
    const text = await response.text();
    return { status: response.status, text, body: route.endsWith('Csv') && response.ok ? null : JSON.parse(text || 'null') };
  }
  /** Every page of a list; the ids of its contacts in order. */
  async function all(user: FixtureUser, route: 'forms' | 'chats', stageId: string) {
    const found: string[] = [];
    let cursor: string | null = null, pages = 0;
    do {
      const { status, body } = await call(user, route, `?stage=${stageId}${cursor ? `&cursor=${cursor}` : ''}`);
      expect(status).toBe(200);
      for (const row of route === 'forms' ? body.leads : body.people) found.push(row.contactId);
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    return { found, pages };
  }
  const custom = (but: Record<string, string>, base: 'admin' | 'agent' = 'admin') =>
    setCustomRole(pair.a.users.agent, { base, access: { ...Object.fromEntries(AREAS.map((area) => [area, base])), ...but } });
  const dealsOf = (contactId: string) => q('SELECT pipeline_id::text AS pipeline, stage_id::text AS stage, title, assigned_to::text AS owner, user_id::text AS maker FROM deals WHERE contact_id=$1', [contactId]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'lead-deals' });
    a = pair.a.accountId;
    b = pair.b.accountId;
    const user = pair.a.users.owner.userId;
    // The fixture's own leads and clicks would mix with those below.
    await q('DELETE FROM meta_leads WHERE account_id=ANY($1::uuid[])', [[a, b]]);
    await q('DELETE FROM ad_referrals WHERE account_id=ANY($1::uuid[])', [[a, b]]);
    pipeline = await id("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Sales')", [a, user]);
    second = await id("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Service')", [a, user]);
    for (const [name, of] of [['Fresh', pipeline], ['Quoted', pipeline], ['Visit', second]] as const)
      stage[name] = await id('INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1,$2,$3)', [a, of, name]);
    const connection: Record<string, string> = {};
    for (const [account, by, page] of [[a, user, '71'], [b, pair.b.users.owner.userId, '72']])
      connection[account] = await id("INSERT INTO meta_ad_connections(account_id,connected_by,status,page_id,page_token_enc,scopes) VALUES($1,$2,'active',$3,'x','{}')",
        [account, by, `${seed}${page}`]);
    let n = 0;
    const lead = async (key: string, minutesAgo: number, name: string | null = key, account = a, by = user) => {
      n++;
      contact[key] = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [account, by, name, `+9198${seed}${String(n).padStart(3, '0')}`]);
      const at = [`${minutesAgo} minutes`];
      await q(`INSERT INTO meta_leads(account_id,connection_id,leadgen_id,form_id,ad_id,status,field_data,contact_id,received_at)
        VALUES($1,$2,$3,'555',$4,'fetched','[]',$5, now() - $6::interval)`, [account, connection[account], `${seed}${n}`, AD, contact[key], ...at]);
      await q(`INSERT INTO ad_referrals(account_id,contact_id,wa_message_id,source_id,source_type,created_at)
        VALUES($1,$2,$3,$4,'ad', now() - $5::interval)`, [account, contact[key], `wamid.${seed}.${n}`, AD, ...at]);
    };
    const addDeal = async (key: string, stageName: string, status: string, daysAgo: number) => id(
      `INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,status,created_at) VALUES($1,$2,$3,$4,$5,'Old deal',$6, now() - make_interval(days => $7))`,
      [a, user, stageName === 'Visit' ? second : pipeline, stage[stageName], contact[key], status, daysAgo]);
    await lead('several', 1);
    await addDeal('several', 'Fresh', 'open', 9);
    deal.several = await addDeal('several', 'Quoted', 'open', 5);
    await addDeal('several', 'Visit', 'won', 1);
    await lead('closed', 2);
    await addDeal('closed', 'Fresh', 'lost', 9);
    deal.closed = await addDeal('closed', 'Visit', 'won', 1);
    await lead('nothing', 3);
    await lead('clicker', 4);
    await lead('phone', 5, `+9198${seed}999`);
    await lead('foreign', 1, 'foreign', b, pair.b.users.owner.userId);
    for (let i = 0; i < EXTRA; i++) {
      await lead(`extra${i}`, 10 + i);
      if (i % 5) await addDeal(`extra${i}`, 'Fresh', 'open', 1);
    }
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([a, b]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ ...META, AD_LEAD_DEALS_ENABLED: 'true', AD_LEAD_FOLLOWUP_ENABLED: 'true' })) vi.stubEnv(key, value);
    await setCustomRole(pair.a.users.agent, null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('shows the newest open deal, else the newest, and none as null, on both lists', async () => {
    for (const [route, rows] of [['forms', 'leads'], ['chats', 'people']] as const) {
      const { body } = await call(pair.a.users.viewer, route);
      const of = (key: string) => body[rows].find((row: { contactId: string }) => row.contactId === contact[key]);
      expect(of('several').deal).toEqual({ id: deal.several, pipeline: 'Sales', stage: 'Quoted', status: 'open' });
      expect(of('closed').deal).toEqual({ id: deal.closed, pipeline: 'Service', stage: 'Visit', status: 'won' });
      expect(of('nothing').deal).toBeNull();
      expect(of('foreign')).toBeUndefined();
    }
  });

  it('filters by the deal that counts, over every page, each lead once and newest first', async () => {
    const fresh = Array.from({ length: EXTRA }, (_, i) => i).filter((i) => i % 5).map((i) => contact[`extra${i}`]);
    for (const route of ['forms', 'chats'] as const) {
      expect(await all(pair.a.users.owner, route, stage.Fresh)).toEqual({ found: fresh, pages: 1 });
      expect((await all(pair.a.users.owner, route, stage.Quoted)).found).toEqual([contact.several]);
      expect((await all(pair.a.users.owner, route, stage.Visit)).found).toEqual([contact.closed]);
      expect((await all(pair.a.users.owner, route, 'none')).found).toEqual(
        ['nothing', 'clicker', 'phone', ...Array.from({ length: EXTRA / 5 }, (_, i) => `extra${i * 5}`)].map((key) => contact[key]));
    }
  });

  it('pages a filtered list without a gap or a repeat', async () => {
    const [{ stage: own }] = await q('SELECT stage_id::text AS stage FROM deals WHERE contact_id=$1', [contact.extra1]);
    // Everyone without a deal joins the stage for this test: 60 + 3 leads make two pages.
    const added = await q(`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title) SELECT $1,$2,$3,$4,c.id,'More' FROM contacts c
      WHERE c.account_id=$1 AND c.id=ANY($5::uuid[]) AND NOT EXISTS(SELECT 1 FROM deals d WHERE d.contact_id=c.id) RETURNING id`,
      [a, pair.a.users.owner.userId, pipeline, own, Object.values(contact)]);
    try {
      for (const route of ['forms', 'chats'] as const) {
        const { found, pages } = await all(pair.a.users.owner, route, own);
        expect(pages).toBe(2);
        expect(found).toEqual(['nothing', 'clicker', 'phone', ...Array.from({ length: EXTRA }, (_, i) => `extra${i}`)].map((key) => contact[key]));
      }
    } finally {
      await q('DELETE FROM deals WHERE id=ANY($1::uuid[])', [added.map((row) => row.id)]);
    }
  });

  it('gives a custom role without Deals no stage, no filter and no deal, and lets View in Deals only look', async () => {
    const member = pair.a.users.agent;
    await custom({ deals: 'none' });
    for (const route of ['forms', 'chats'] as const) {
      const { status, text } = await call(member, route);
      expect(status).toBe(200);
      expect(text).not.toMatch(/"deal"|Quoted/);
    }
    for (const route of ['formsCsv', 'chatsCsv'] as const) {
      const { status, text } = await call(member, route);
      expect(status).toBe(200);
      expect(text).not.toMatch(/"Stage"|Quoted/);
    }
    for (const route of ['forms', 'chats', 'formsCsv', 'chatsCsv'] as const)
      for (const value of ['none', stage.Quoted]) expect((await call(member, route, `?stage=${value}`)).status).toBe(403);
    // The count per ad never knows a stage.
    expect((await call(member, 'byAd', `?stage=${stage.Quoted}`)).body.ads).toEqual((await call(member, 'byAd')).body.ads);
    const body = { contactId: contact.nothing, pipelineId: pipeline, stageId: stage.Fresh };
    expect((await call(member, 'deal', '', body)).status).toBe(403);
    await custom({ deals: 'viewer' });
    expect((await call(member, 'forms', `?stage=${stage.Quoted}`)).body.leads).toHaveLength(1);
    expect((await call(member, 'deal', '', body)).status).toBe(403);
    expect((await call(pair.a.users.viewer, 'deal', '', body)).status).toBe(403);
    expect(await dealsOf(contact.nothing)).toEqual([]);
  });

  it('lets a member who may only look at Ads make a deal when Deals allows it', async () => {
    await custom({ ads: 'viewer', deals: 'agent' }, 'agent');
    const { status } = await call(pair.a.users.agent, 'deal', '', { contactId: contact.clicker, pipelineId: pipeline, stageId: stage.Fresh });
    expect(status).toBe(201);
    await q('DELETE FROM deals WHERE contact_id=$1', [contact.clicker]);
  });

  it('exports people from chats with the guards of the forms export, and logs only the number of rows', async () => {
    const { owner, agent } = pair.a.users;
    expect((await call(agent, 'chatsCsv')).status).toBe(403);
    // No contacts.export, then no access to contacts (numbers masked).
    await custom({});
    await q("UPDATE account_roles SET restricted_permissions='{contacts.export}' WHERE id=(SELECT custom_role_id FROM account_memberships WHERE account_id=$1 AND user_id=$2)", [a, agent.userId]);
    expect((await call(agent, 'chatsCsv')).status).toBe(403);
    await custom({ contacts: 'none' });
    expect((await call(agent, 'chatsCsv')).status).toBe(403);
    // Not in the plan, then more rows than one file may have.
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"contact_export":false}','{}','lead deals test','ops@example.invalid')`, [a]);
    expect((await call(owner, 'chatsCsv')).status).toBe(402);
    await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a]);
    limit.rows = 10;
    expect(await call(owner, 'chatsCsv')).toMatchObject({ status: 400, body: { error: 'too_many_rows' } });
    // The limit counts the filtered rows.
    expect((await call(owner, 'chatsCsv', '?adId=1&stage=none')).status).toBe(200);
    limit.rows = 50_000;
    await q("DELETE FROM audit_logs WHERE account_id=$1 AND action='meta_chat_leads.export'", [a]);

    const everyone = await call(owner, 'chatsCsv');
    const lines = everyone.text.trim().split('\r\n');
    expect(lines).toHaveLength(1 + 5 + EXTRA);
    expect(lines[0]).toBe('"Name","Phone","Ad","Ad ID","First ad click","Last ad click","Ad clicks","New contact","Pipeline","Stage","Deal status"');
    expect(lines.find((line) => line.startsWith('"several"'))).toMatch(/"Sales","Quoted","open"$/);
    expect(everyone.text).not.toContain('foreign');
    const some = await call(owner, 'chatsCsv', `?stage=${stage.Visit}&adId=${AD}`);
    expect(some.text.trim().split('\r\n')).toHaveLength(2);
    expect((await call(owner, 'chatsCsv', '?adId=1')).text.trim().split('\r\n')).toHaveLength(1);
    const logged = await q("SELECT resource_id, metadata FROM audit_logs WHERE account_id=$1 AND user_id=$2 AND action='meta_chat_leads.export' ORDER BY created_at", [a, owner.userId]);
    expect(logged).toEqual([{ resource_id: null, metadata: { rows: 5 + EXTRA } }, { resource_id: AD, metadata: { rows: 1 } }, { resource_id: '1', metadata: { rows: 0 } }]);
  });

  it('puts the stage in the forms export and follows its filter', async () => {
    const { text } = await call(pair.a.users.owner, 'formsCsv', `?stage=${stage.Quoted}`);
    const lines = text.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/"Auto-reply","Pipeline","Stage","Deal status"$/);
    expect(lines[1]).toMatch(/"Sales","Quoted","open"$/);
  });

  it('makes one deal from two clicks, also into two pipelines, and shows it to the second', async () => {
    const { agent, owner } = pair.a.users;
    const [{ id: profile }] = await q('SELECT id::text AS id FROM profiles WHERE user_id=$1', [owner.userId]);
    const into = (pipelineId: string, stageId: string) => call(agent, 'deal', '', { contactId: contact.nothing, pipelineId, stageId, assignedTo: profile });
    const answers = await Promise.all([into(pipeline, stage.Fresh), into(second, stage.Visit), into(pipeline, stage.Fresh)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    const made = await dealsOf(contact.nothing);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ title: 'nothing', owner: profile, maker: agent.userId });
    expect(new Set(answers.map((r) => r.body.deal.id)).size).toBe(1);
    expect(answers.filter((r) => r.body.created)).toHaveLength(1);
    // An open deal in any pipeline is shown instead; a closed one does not stand in the way.
    expect((await call(agent, 'deal', '', { contactId: contact.several, pipelineId: second, stageId: stage.Visit })).body)
      .toMatchObject({ created: false, deal: { id: deal.several } });
    expect((await call(agent, 'deal', '', { contactId: contact.closed, pipelineId: pipeline, stageId: stage.Fresh })).body)
      .toMatchObject({ created: true, deal: { stage: 'Fresh', status: 'open' } });
  });

  it('keeps a phone number out of the title, and refuses what is not of this workspace or not a lead', async () => {
    const { agent } = pair.a.users;
    const good = { contactId: contact.phone, pipelineId: pipeline, stageId: stage.Fresh };
    const [{ id: outsider }] = await q('SELECT id::text AS id FROM profiles WHERE user_id=$1', [pair.b.users.owner.userId]);
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"meta_ads":false}','{}','lead deals test','ops@example.invalid')`, [a]);
    expect((await call(agent, 'deal', '', good)).status).toBe(402);
    await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a]);
    const plain = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Not a lead',$3)", [a, agent.userId, `+9197${seed}001`]);
    expect((await call(agent, 'deal', '', { ...good, assignedTo: outsider })).status).toBe(400);
    expect((await call(agent, 'deal', '', { ...good, stageId: stage.Visit })).status).toBe(400);
    expect((await call(agent, 'deal', '', { ...good, title: 'x' })).status).toBe(400);
    expect((await call(agent, 'deal', '', { ...good, contactId: contact.foreign })).status).toBe(404);
    expect((await call(agent, 'deal', '', { ...good, contactId: plain })).status).toBe(404);
    expect((await call(pair.b.users.owner, 'deal', '', { ...good, contactId: contact.foreign })).status).toBe(400);
    expect(await dealsOf(contact.phone)).toEqual([]);
    expect((await call(agent, 'deal', '', good)).status).toBe(201);
    expect((await dealsOf(contact.phone))[0].title).not.toContain(seed);
  });

  it('shows a masked member the stage but no number', async () => {
    const { viewer } = pair.a.users;
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a, viewer.userId]);
    try {
      const { text } = await call(viewer, 'chats', `?stage=${stage.Quoted}`);
      expect(text).toContain('Quoted');
      expect(text).not.toContain(seed);
    } finally {
      await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [a, viewer.userId]);
    }
  });

  it('refuses a malformed stage, and another workspace finds nothing with a stage id of this one', async () => {
    for (const route of ['forms', 'chats', 'formsCsv', 'chatsCsv'] as const)
      expect((await call(pair.a.users.owner, route, '?stage=won')).status).toBe(400);
    expect((await call(pair.b.users.owner, 'forms', `?stage=${stage.Quoted}`)).body.leads).toEqual([]);
    expect((await call(pair.b.users.owner, 'chats', `?stage=${stage.Quoted}`)).body.people).toEqual([]);
  });

  it('is as before while the switch is off', async () => {
    const { owner } = pair.a.users;
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('AD_LEAD_DEALS_ENABLED', value);
      for (const route of ['forms', 'chats'] as const) {
        expect((await call(owner, route)).text).not.toContain('"deal"');
        expect((await call(owner, route, '?stage=none')).status).toBe(400);
      }
      expect((await call(owner, 'formsCsv')).text.split('\r\n')[0]).toMatch(/"Contact","Auto-reply"$/);
      expect((await call(owner, 'formsCsv', '?stage=none')).status).toBe(400);
      expect((await call(owner, 'chatsCsv')).status).toBe(404);
      expect((await call(owner, 'deal', '', { contactId: contact.extra0, pipelineId: pipeline, stageId: stage.Fresh })).status).toBe(404);
    }
    expect(await dealsOf(contact.extra0)).toEqual([]);
  });
});
