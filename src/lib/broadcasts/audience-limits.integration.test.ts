// Backlog 72 on PostgreSQL, through the real roles, row-level security and worker job: "Only people who opted in" and countries hold for the
// count, the cost, the people a campaign is made for, a CSV, a later send, "Retry failed" and after the switch was turned off.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => vi.fn());
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({ ...(await original<object>()), sendTemplateMessage: sent }));

import { prefillFromBroadcast } from '@/components/broadcasts/wizard-prefill';
import { estimateAudienceCost } from '@/lib/analytics/campaign-cost';
import { countryForPhone } from '@/lib/analytics/rate-card';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { encrypt } from '@/lib/whatsapp/encryption';
import { inCountriesSql, NOT_OPTED_IN_SKIP_MESSAGE } from './audience-limits';
import { audienceLimitsOf } from './audience-limits-flag';
import { campaignReach, createCampaign } from './create-campaign';
import { draftSchema, loadCampaignDraft, saveCampaignDraft } from './drafts';
import { countInstagramAudience } from './instagram';
import { Prisma } from '@prisma/client';

const seed = String(Date.now()).slice(-6);
let phones = 0;

describe.skipIf(!fixtureDatabaseUrls())('opt-in and countries of a campaign audience on PostgreSQL (backlog 72)', { timeout: 180_000 }, () => {
  let pair: TenantPair, templateId = '', tagId = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** A contact of the tag every test narrows to. `in`/`out`: days ago they opted in or out. */
  const contact = async (over: { phone?: string; in?: number; out?: number; side?: 'a' | 'b' } = {}) => {
    const side = pair[over.side ?? 'a'];
    const phone = over.phone ?? `+9197${seed}${String(phones++).padStart(3, '0')}`;
    const [{ id }] = await q(`INSERT INTO contacts(account_id,user_id,name,phone,opted_in_at,opted_out_at) VALUES($1,$2,'P',$3,now()-make_interval(days=>$4::int),now()-make_interval(days=>$5::int)) RETURNING id::text`,
      [side.accountId, side.users.owner.userId, phone, over.in ?? null, over.out ?? null]);
    if (!over.side) await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [side.accountId, id, tagId]);
    return id as string;
  };
  const owner = () => pair.a.users.owner.context;
  const tagged = (limits: object) => ({ type: 'tags', tagIds: [tagId], ...limits });
  const reach = async (audience: object) => (await campaignReach(owner(), { audience })).count;
  const cost = async (audience: object) => (await estimateAudienceCost(owner(), { templateId, audience })).recipients;
  const create = async (audience: object, over: object = {}) => (await createCampaign(owner(), { name: 'Sale', templateId, audience, variables: {}, ...over })).id;
  const people = async (id: string) => Object.fromEntries((await q('SELECT contact_id::text AS c, status, error_message AS m FROM broadcast_recipients WHERE broadcast_id=$1', [id])).map((r) => [r.c, [r.status, r.m]]));
  const pass = (broadcastId: string, payload: object = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'limits72' });
    const user = pair.a.users.owner.userId;
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [pair.a.accountId]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')", [pair.a.accountId, user, `test-${pair.a.accountId}`, encrypt('test-only-token')]);
    [{ id: templateId }] = await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'sale','en','Marketing','APPROVED','Sale') RETURNING id::text", [pair.a.accountId, user]);
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_AUDIENCE_LIMITS_ENABLED', 'true');
    sent.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    [{ id: tagId }] = await q("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,$3,'#888888') RETURNING id::text", [pair.a.accountId, pair.a.users.owner.userId, randomUUID()]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('counts, prices and sends to people who opted in and did not stop since', async () => {
    const yes = await contact({ in: 3 });
    await contact(); await contact({ in: 3, out: 1 }); await contact({ out: 1 }); await contact({ in: 1, side: 'b' });
    const audience = tagged({ onlyOptedIn: true });
    expect(await reach(tagged({}))).toBe(2);
    expect([await reach(audience), await cost(audience)]).toEqual([1, 1]);
    const id = await create(audience);
    expect(Object.keys(await people(id))).toEqual([yes]);
    await pass(id);
    await pass(id).catch(() => undefined);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('takes the countries of the numbers and leaves out a number of no known country', async () => {
    const tail = `${seed}${phones++ % 10}`;
    const india = await contact({ in: 1 }), kazakh = await contact({ phone: `+7701${tail}` }), russian = await contact({ phone: `+7916${tail}` });
    const emirates = await contact({ phone: `+97150${tail}` }), nowhere = await contact({ phone: `+999${tail}1` });
    const of = async (countries: string[], more: object = {}) => Object.keys(await people(await create(tagged({ countries, ...more })))).sort();
    expect(await of(['RU'])).toEqual([russian]);
    expect(await of(['KZ', 'AE'])).toEqual([kazakh, emirates].sort());
    expect(await of([])).toEqual([india, kazakh, russian, emirates, nowhere].sort());
    for (const countries of [['RU'], ['KZ', 'AE'], ['IN']]) expect(await cost(tagged({ countries }))).toBe(await reach(tagged({ countries })));
    expect(await of(['IN', 'RU'], { onlyOptedIn: true })).toEqual([india]);
    await expect(reach(tagged({ countries: ['XX'] }))).rejects.toThrow('Invalid campaign configuration');
  });

  it('tells the country like the cost estimate does', async () => {
    for (const phone of ['919876543210', '14155550100', '77011234567', '79161234567', '971501234567', '12425550100', '99912345678', '1234567', '']) {
      const country = countryForPhone(phone);
      const is = async (code: string) => (await withTenant(owner(), (tx) => tx.$queryRaw<{ ok: boolean }[]>(Prisma.sql`SELECT ${inCountriesSql(Prisma.sql`${phone}::text`, [code])} AS ok`)))[0].ok;
      expect(await is(country), phone).toBe(country !== 'ZZ');
      expect(await is('FR'), phone).toBe(false);
    }
  });

  it('holds for a CSV: a number that is new never opted in, and its country is told from the row', async () => {
    const tail = `${seed}${phones++ % 10}`;
    const known = `+9196${seed}01`, plain = `+9196${seed}02`;
    const yes = await contact({ phone: known, in: 2 }); await contact({ phone: plain });
    const csv = (limits: object) => ({ type: 'csv', consentConfirmed: true, csvContacts: [known, plain, `+9196${seed}03`, `+97151${tail}`].map((phone) => ({ phone })), ...limits });
    for (const [limits, count] of [[{}, 4], [{ onlyOptedIn: true }, 1], [{ countries: ['IN'] }, 3], [{ countries: ['AE'] }, 1], [{ countries: ['AE'], onlyOptedIn: true }, 0]] as const) {
      expect([await reach(csv(limits)), await cost(csv(limits))], JSON.stringify(limits)).toEqual([count, count]);
      if (count) expect(Object.keys(await people(await create(csv(limits)))), JSON.stringify(limits)).toHaveLength(count);
    }
    expect(Object.keys(await people(await create(csv({ onlyOptedIn: true }))))).toEqual([yes]);
  });

  it('checks the opt-in again when a scheduled campaign goes out and on Retry failed, also with the switch off by then', async () => {
    const gone = await contact({ in: 5 }), stays = await contact({ in: 5 });
    const id = await create(tagged({ onlyOptedIn: true }), { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    await q('UPDATE contacts SET opted_in_at=NULL WHERE id=$1', [gone]);
    vi.stubEnv('CAMPAIGN_AUDIENCE_LIMITS_ENABLED', '');
    await pass(id);
    expect(await people(id)).toEqual({ [gone]: ['failed', NOT_OPTED_IN_SKIP_MESSAGE], [stays]: ['sent', null] });
    await pass(id, { scope: 'failed' });
    expect((await people(id))[gone]).toEqual(['failed', NOT_OPTED_IN_SKIP_MESSAGE]);
    expect(sent).toHaveBeenCalledTimes(1);
    await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [gone]);
    await pass(id, { scope: 'failed' });
    expect((await people(id))[gone]).toEqual(['sent', null]);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('a campaign without the choice does not ask for an opt-in', async () => {
    const plain = await contact();
    const id = await create(tagged({}));
    await pass(id);
    expect(await people(id)).toEqual({ [plain]: ['sent', null] });
  });

  it('a copy and a draft keep the choice, and with the switch off both are refused instead of reaching everyone', async () => {
    await contact({ in: 1 }); await contact();
    const limits = { onlyOptedIn: true, countries: ['IN'] };
    const id = await create(tagged(limits));
    const [row] = await q('SELECT name, channel, template_name, template_language, template_variables, audience_filter FROM broadcasts WHERE id=$1', [id]);
    const copied = prefillFromBroadcast(row as never).audience;
    expect(audienceLimitsOf(copied)).toEqual(limits);
    expect(Object.keys(await people(await create(copied)))).toHaveLength(1);
    const draft = await saveCampaignDraft(owner(), { name: 'Later', channel: 'whatsapp', templateId, audience: tagged(limits) });
    vi.stubEnv('CAMPAIGN_AUDIENCE_LIMITS_ENABLED', '');
    expect(audienceLimitsOf((await loadCampaignDraft(owner(), draft.id))!.audience)).toEqual(limits);
    for (const one of [{ onlyOptedIn: true }, { countries: ['IN'] }]) {
      await expect(reach(tagged(one))).rejects.toThrow('not available');
      await expect(create(tagged(one))).rejects.toThrow('not available');
      await expect(cost(tagged(one))).rejects.toThrow('not available');
    }
    expect(await reach(tagged({ onlyOptedIn: false, countries: [] }))).toBe(2);
  });

  it('a draft with a choice cannot be read by the web image from before it, and keeps the choice when the rest of it cannot be read', async () => {
    const limits = { onlyOptedIn: true, countries: ['IN'] }, scheduledAt = '2027-12-01T09:30';
    const save = (audience: object, id?: string) => saveCampaignDraft(owner(), { name: 'Later', channel: 'whatsapp', templateId, scheduledAt, audience }, id);
    const stored = async (id: string) => (await q('SELECT state FROM broadcast_drafts WHERE broadcast_id=$1', [id]))[0].state.scheduledAt;
    const { id } = await save(tagged(limits));
    // That image wants a text here, also when it reads a draft leniently and would take "All contacts".
    expect(draftSchema.shape.scheduledAt.safeParse(await stored(id)).success).toBe(false);
    expect(await loadCampaignDraft(owner(), id)).toMatchObject({ scheduledAt, audience: tagged(limits) });
    await q(`UPDATE broadcasts SET template_variables='{"1":{"type":"gone"}}' WHERE id=$1`, [id]);
    expect(await loadCampaignDraft(owner(), id)).toMatchObject({ scheduledAt, audience: { type: 'all', ...limits } });
    await save(tagged({}), id);
    expect(await stored(id)).toBe(scheduledAt);
    expect(await loadCampaignDraft(owner(), id)).toMatchObject({ scheduledAt, audience: tagged({}) });
  });

  it('is refused for an Instagram campaign instead of being ignored', async () => {
    await expect(countInstagramAudience(owner(), { audience: tagged({ onlyOptedIn: true }) })).rejects.toThrow('WhatsApp campaigns only');
  });
});
