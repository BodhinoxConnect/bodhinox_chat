// Link tags (ie-b) on a real PostgreSQL: stored with the campaign, added when someone clicks, and gone with the switch.
// Isolated test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { clickDestination, recordClick } from './clicks';
import { createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { appOrigin } from './tracking';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const trackedA = randomUUID(), trackedB = randomUUID(), plain = randomUUID();
const a: TenantContext = { accountId: A, userId: userA, role: 'agent' };
const b: TenantContext = { accountId: B, userId: userB, role: 'owner' };
const link = 'https://shop.example/sale?ref=1#top';
const input = (templateId: string, extra: object = {}) =>
  ({ name: `Tags ${randomUUID()}`, templateId, audience: { type: 'all' as const }, variables: {}, trackedUrl: link, ...extra });
let owner: pg.Client;
const tagsOf = async (id: string) => (await owner.query('SELECT utm_source, utm_medium, utm_campaign FROM broadcasts WHERE id=$1', [id])).rows[0];
const tokenOf = async (id: string) => (await owner.query('SELECT click_token FROM broadcast_recipients WHERE broadcast_id=$1', [id])).rows[0].click_token as string;
const clicksOf = async (id: string) => (await owner.query('SELECT count(*)::int AS n FROM broadcast_clicks WHERE broadcast_id=$1', [id])).rows[0].n as number;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('campaign link tags on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Tag test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tags A',$2),($3,'Tags B',$4)", [A, userA, B, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($3,$4,'owner')", [A, userA, B, userB]);
    const buttons = JSON.stringify([{ type: 'URL', text: 'Shop now', url: `${appOrigin()}/r/{{1}}`, example: 'abc' }]);
    await owner.query(`INSERT INTO message_templates(id,account_id,user_id,name,body_text,status,buttons) VALUES
      ($1,$2,$3,'tags_a','Sale','APPROVED',$7::jsonb),($4,$5,$6,'tags_b','Sale','APPROVED',$7::jsonb),($8,$2,$3,'tags_plain','Sale','APPROVED',NULL)`,
      [trackedA, A, userA, trackedB, B, userB, buttons, plain]);
    await owner.query("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'One','14158890001'),($3,$4,'Two','14158890002')", [A, userA, B, userB]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());

  it('stores the tags and adds each workspace\'s own at click time; with the switch off the stored link opens', async () => {
    const first = await createCampaign(a, input(trackedA, { utm: { source: 'whatsapp', campaign: 'diwali sale & more' } }));
    const second = await createCampaign(b, input(trackedB, { utm: { source: 'other' } }));
    expect(await tagsOf(first.id)).toEqual({ utm_source: 'whatsapp', utm_medium: null, utm_campaign: 'diwali sale & more' });
    const token = await tokenOf(first.id);
    const tagged = 'https://shop.example/sale?ref=1&utm_source=whatsapp&utm_campaign=diwali%20sale%20%26%20more#top';
    expect(await clickDestination(token)).toBe(tagged);
    expect(await clicksOf(first.id)).toBe(0);
    expect(await recordClick(token, null)).toBe(tagged);
    expect(await clicksOf(first.id)).toBe(1);
    expect(await recordClick(await tokenOf(second.id), null)).toBe('https://shop.example/sale?ref=1&utm_source=other#top');
    expect(await clickDestination('0'.repeat(32))).toBeNull();

    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', '');
    expect(await clickDestination(token)).toBe(link);
    expect(await recordClick(token, null)).toBe(link);
    expect(await clicksOf(first.id)).toBe(2);
  });

  it('refuses tags while the switch is off, and creates everything else as before', async () => {
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', '');
    const refused = input(trackedA, { utm: { source: 'whatsapp' } });
    await expect(createCampaign(a, refused)).rejects.toMatchObject({ status: 400 });
    expect((await owner.query('SELECT 1 FROM broadcasts WHERE name=$1', [refused.name])).rowCount).toBe(0);
    const { id } = await createCampaign(a, input(trackedA));
    expect(await tagsOf(id)).toEqual({ utm_source: null, utm_medium: null, utm_campaign: null });
  });

  it('drops tags when the template tracks no link, and refuses bad ones', async () => {
    const { id } = await createCampaign(a, input(plain, { utm: { source: 'whatsapp' } }));
    expect(await tagsOf(id)).toEqual({ utm_source: null, utm_medium: null, utm_campaign: null });
    for (const source of ['x'.repeat(101), 'a\nb'])
      await expect(createCampaign(a, input(trackedA, { utm: { source } }))).rejects.toMatchObject({ status: 400 });
    for (const value of ['', 'x'.repeat(101)]) for (const column of ['utm_source', 'utm_medium', 'utm_campaign'])
      await expect(owner.query(`UPDATE broadcasts SET ${column}=$1 WHERE id=$2`, [value, id])).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps the tags in a draft while the switch is on', async () => {
    const draft = { name: 'Tag draft', channel: 'whatsapp' as const, templateId: trackedA, trackedUrl: link, audience: { type: 'all' as const }, utm: { source: 'whatsapp', medium: '' } };
    const { id } = await saveCampaignDraft(a, draft);
    expect((await loadCampaignDraft(a, id))?.utm).toEqual({ source: 'whatsapp', medium: '' });
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', '');
    const off = await loadCampaignDraft(a, id);
    expect(off?.trackedUrl).toBe(link);
    expect(off).not.toHaveProperty('utm');
    await saveCampaignDraft(a, draft, id);
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', 'true');
    expect(await loadCampaignDraft(a, id)).not.toHaveProperty('utm');
  });
});
