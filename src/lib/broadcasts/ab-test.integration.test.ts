// v1.4-l on PostgreSQL (Meta's HTTP faked): the split, what version B must pass, one message per person through pause,
// retry and Meta's marketing route, results that add up to the campaign's, tenancy and the switch.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { planBroadcastResume, type ResumeScope } from '@/lib/whatsapp/broadcast-resume';
import { encrypt } from '@/lib/whatsapp/encryption';
import { haltCampaigns } from '@/lib/whatsapp/send-refusals';
import { abResults } from './ab-results';
import { recipientTemplateName, versionTemplateUnavailable } from './ab-variants';
import { campaignSales, campaignSalesByVersion } from './attribution';
import { createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { prepareFailedRetry, rescheduleBroadcast, startScheduledNow } from './schedule';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), agent = randomUUID(), outsider = randomUUID();
const scope: TenantContext = { accountId: A, userId: agent, role: 'agent' };
const foreign: TenantContext = { accountId: B, userId: outsider, role: 'owner' };
const seed = String(Date.now()).slice(-7);
const tag = randomUUID(), oneTag = randomUUID(), fieldB = randomUUID();
const contacts = Array.from({ length: 9 }, (_, n) => ({ id: randomUUID(), name: `Person ${n}`, phone: `415${seed}${n}` }));
const tpl = Object.fromEntries(['a', 'b', 'utility', 'otherWaba', 'pending', 'paused', 'auth', 'tracked', 'image', 'foreign'].map((k) => [k, randomUUID()])) as Record<string, string>;
let owner: pg.Client;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const dbA = () => createAdminClient({ accountId: A, role: 'owner' });
type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
const inTenant = <T,>(ctx: TenantContext, fn: (tx: Tx) => Promise<T>) => withTenant(ctx, fn);

const varsA = { '1': { type: 'field' as const, value: 'name' as const } };
const varsB = { '1': { type: 'static' as const, value: 'Hello' }, '2': { type: 'field' as const, value: 'phone' as const } };
const versionB = { templateId: tpl.b, variables: varsB };
const everyone = { type: 'tags' as const, tagIds: [tag] };
const create = (over: Record<string, unknown> = {}) => createCampaign(scope, {
  name: `AB ${randomUUID()}`, templateId: tpl.a, variables: varsA, audience: everyone, abTest: versionB, ...over });
const recipients = (id: string) => all(`SELECT r.id, r.contact_id, r.variant_id, r.template_params, r.status, r.retry_generation, r.outcome_uncertain_at, v.position, c.phone, c.name
  FROM broadcast_recipients r LEFT JOIN broadcast_variants v ON v.id=r.variant_id JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY r.id`, [id]);
const status = (id: string) => one('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [id]);

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const ok = () => Response.json({ messages: [{ id: `wamid.ab.${randomUUID()}` }] });
/** What Meta was asked to send: path, phone and template, one entry per request. */
const requests = () => fetchMock.mock.calls.map(([url, init]) => {
  const body = JSON.parse(String(init?.body));
  return { path: String(url).split('/').pop(), to: body.to as string, template: body.template.name as string };
});
async function pass(id: string, which: ResumeScope = 'pending', options: object = {}) {
  const { plan } = await planBroadcastResume(dbA(), A, id, which);
  return deliverBroadcast(dbA(), plan, { accountId: A, assertLease: () => {}, attemptId: randomUUID(), retryRejected: true, ...options });
}
const templateOf = (position: number) => (position === 0 ? 'ab_a' : 'ab_b');

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('A/B campaigns on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    const worker = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app' || worker[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'AB test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[agent, outsider]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'AB A',$2),($3,'AB B',$4)", [A, agent, B, outsider]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($3,$4,'owner')", [A, agent, B, outsider]);
    await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,connected_at,is_default)
      VALUES($1,$2,$3,'waba-ab',$4,'connected',now(),true)`, [A, agent, `81${seed}`, encrypt('test-only-token')]);
    const link = JSON.stringify([{ type: 'URL', text: 'Shop', url: 'https://app.example.invalid/r/{{1}}' }]);
    const template = (id: string, account: string, name: string, over: { body?: string; category?: string; status?: string; waba?: string; buttons?: string; header?: string } = {}) => owner.query(
      `INSERT INTO message_templates(id,account_id,user_id,name,category,language,body_text,status,waba_id,buttons,header_type) VALUES($1,$2,$3,$4,$5,'en_US',$6,$7,$8,$9::jsonb,$10)`,
      [id, account, account === A ? agent : outsider, name, over.category ?? 'Marketing', over.body ?? `${name} {{1}}`, over.status ?? 'APPROVED', over.waba ?? 'waba-ab', over.buttons ?? null, over.header ?? null]);
    await template(tpl.a, A, 'ab_a');
    await template(tpl.b, A, 'ab_b', { body: 'B {{1}} {{2}}' });
    await template(tpl.utility, A, 'ab_utility', { category: 'Utility' });
    await template(tpl.otherWaba, A, 'ab_other_waba', { waba: 'waba-other' });
    await template(tpl.pending, A, 'ab_pending', { status: 'PENDING' });
    await template(tpl.paused, A, 'ab_paused', { status: 'PAUSED' });
    await template(tpl.auth, A, 'ab_auth', { category: 'Authentication' });
    await template(tpl.tracked, A, 'ab_tracked', { buttons: link });
    await template(tpl.image, A, 'ab_image', { header: 'image' });
    await template(tpl.foreign, B, 'ab_foreign');
    await owner.query("INSERT INTO custom_fields(id,account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'B field','text')", [fieldB, B, outsider]);
    await owner.query("INSERT INTO tags(id,account_id,user_id,name) VALUES($1,$3,$4,'AB all'),($2,$3,$4,'AB one')", [tag, oneTag, A, agent]);
    for (const c of contacts) {
      await owner.query('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [c.id, A, agent, c.name, c.phone]);
      await owner.query('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, c.id, tag]);
    }
    await owner.query('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, contacts[0].id, oneTag]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[agent, outsider]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    vi.stubEnv('APP_URL', 'https://app.example.invalid');
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockReset().mockImplementation(async () => ok());
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const csv = (people: typeof contacts) => ({ type: 'csv' as const, consentConfirmed: true, allowDuplicates: true, csvContacts: people.map((c) => ({ phone: `+${c.phone}` })) });

  it("splits odd and even audiences to within one contact, and stores each person's own values", async () => {
    for (const [audience, counts] of [[everyone, [4, 5]], [csv(contacts.slice(0, 8)), [4, 4]]] as const) {
      const { id } = await create({ audience });
      const rows = await recipients(id);
      expect([0, 1].map((p) => rows.filter((r) => r.position === p).length).sort()).toEqual(counts);
      for (const r of rows) expect(r.template_params).toEqual(r.position === 0 ? [r.name] : ['Hello', r.phone]);
      // The stored version is what the ranking gives again: a stable rule, not a random draw.
      const again = await all(`SELECT r.contact_id, (dense_rank() OVER (ORDER BY md5(r.broadcast_id::text || ':' || r.contact_id::text)) - 1) % 2 AS p
        FROM broadcast_recipients r WHERE r.broadcast_id=$1`, [id]);
      expect(Object.fromEntries(again.map((r) => [r.contact_id, Number(r.p)]))).toEqual(Object.fromEntries(rows.map((r) => [r.contact_id, r.position])));
      expect(await one('SELECT payload FROM jobs WHERE dedupe_key=$1', [`broadcast:${id}:initial`])).toEqual({ payload: { broadcastId: id, scope: 'pending' } });
    }
  });

  it('gives a contact repeated in a CSV one version, and refuses an audience of one contact without leaving anything', async () => {
    const { id } = await create({ audience: csv([contacts[0], contacts[1], contacts[0], contacts[2], contacts[0]]) });
    const rows = await recipients(id);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.filter((r) => r.contact_id === contacts[0].id).map((r) => r.variant_id)).size).toBe(1);
    const name = `AB alone ${randomUUID()}`;
    for (const audience of [{ type: 'tags', tagIds: [oneTag] }, csv([contacts[0], contacts[0]])])
      await expect(create({ name, audience })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('two different contacts') });
    expect((await one('SELECT count(*)::int AS n FROM broadcasts WHERE name=$1', [name])).n).toBe(0);
  });

  it('holds version B to every rule, and to a fair comparison', async () => {
    const b = (over: object) => create({ abTest: { templateId: tpl.utility, variables: varsA, ...over } });
    const refused = async (made: Promise<unknown>, match: string, code = 400) =>
      expect(made).rejects.toMatchObject({ status: code, message: expect.stringMatching(new RegExp(match, 'i')) });
    const jobs = async () => (await one('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1', [A])).n;
    const before = await jobs();
    await refused(b({ templateId: tpl.foreign }), 'unavailable', 404);
    await refused(b({ templateId: tpl.pending }), 'approved template for version B');
    await refused(b({ templateId: tpl.paused }), 'paused in Meta');
    await refused(b({ templateId: tpl.auth }), '.');
    await refused(b({}), 'same category');
    await refused(b({ templateId: tpl.otherWaba }), 'same WhatsApp account');
    await refused(b({ templateId: tpl.b }), 'every template body placeholder');
    await refused(b({ templateId: tpl.b, variables: { ...varsB, '2': { type: 'custom_field', value: fieldB } } }), 'custom fields are unavailable');
    await refused(b({ templateId: tpl.b, variables: { ...varsB, '2': { type: 'csv_column', value: 'x' } } }), 'CSV audience');
    await refused(b({ templateId: tpl.image, headerMediaUrl: `https://app.example.invalid/api/media/object?bucket=chat-media&key=account-${B}/x.png` }), 'unavailable in this workspace');
    await refused(b({ templateId: tpl.image }), 'header media');
    await refused(b({ templateId: tpl.tracked }), 'tracks link clicks');
    await refused(b({ templateId: tpl.a }), 'same message');
    await refused(create({ templateId: tpl.pending, whenApproved: true }), 'approved');
    expect(await jobs()).toBe(before);
    // The same template with other words is a fair test.
    await expect(b({ templateId: tpl.a, variables: { '1': { type: 'static', value: 'friend' } } })).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('keeps everyone on their version through pause, resume and Retry failed, with one message each', async () => {
    const { id } = await create();
    const before = await recipients(id);
    const expected = Object.fromEntries(before.map((r) => [r.phone, templateOf(r.position)]));
    let checks = 0;
    expect(await pass(id, 'pending', { shouldStop: async () => ++checks > 4 })).toMatchObject({ sent: 4, stopped: true });
    // Turned off later, the campaign still sends both versions.
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', '');
    expect(await pass(id)).toMatchObject({ sent: 5 });
    expect(Object.fromEntries(requests().map((r) => [r.to, r.template]))).toEqual(expected);
    expect(requests()).toHaveLength(9);
    const accepted = await all("SELECT idempotency_key FROM outbound_intents WHERE account_id=$1 AND status='accepted' AND idempotency_key LIKE $2", [A, `%broadcast:${id}:%`]);
    expect(accepted).toHaveLength(9);
    const thread = await all("SELECT c.phone, m.template_name FROM messages m JOIN conversations cv ON cv.id=m.conversation_id JOIN contacts c ON c.id=cv.contact_id WHERE m.account_id=$1 AND m.interactive_payload->>'broadcast_id'=$2", [A, id]);
    expect(Object.fromEntries(thread.map((r) => [r.phone, r.template_name]))).toEqual(expected);

    // Meta fails one message of each version later; the retry sends the same version again, once.
    const failed = [0, 1].map((p) => before.find((r) => r.position === p)!);
    await owner.query("UPDATE broadcast_recipients SET status='failed', error_code=131000 WHERE id=ANY($1::uuid[])", [failed.map((r) => r.id)]);
    expect(await prepareFailedRetry(A, id, randomUUID())).toBe(2);
    fetchMock.mockClear();
    expect(await pass(id, 'failed')).toMatchObject({ sent: 2 });
    expect(requests().map((r) => [r.to, r.template]).sort()).toEqual(failed.map((r) => [r.phone, templateOf(r.position)]).sort());
    const after = await recipients(id);
    expect(after.map((r) => [r.id, r.variant_id])).toEqual(before.map((r) => [r.id, r.variant_id]));
    expect(after.filter((r) => r.retry_generation === 1)).toHaveLength(2);
  });

  it('leaves an unclear send for review and never sends it again as either version', async () => {
    const { id } = await create();
    fetchMock.mockImplementationOnce(() => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    await pass(id);
    const [unclear] = (await recipients(id)).filter((r) => r.outcome_uncertain_at);
    expect(unclear.status).toBe('failed');
    fetchMock.mockClear();
    await expect(pass(id, 'all')).rejects.toThrow('no recipients left');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("on Meta's marketing route, a refusal of one version's template leaves the other on the route; one message each", async () => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    await owner.query("UPDATE whatsapp_config SET marketing_api_enabled=true, marketing_api_status='ONBOARDED', marketing_api_refused_at=NULL WHERE account_id=$1", [A]);
    try {
      const { id } = await create();
      fetchMock.mockImplementation(async (url, init) => String(url).endsWith('/marketing_messages') && JSON.parse(String(init?.body)).template.name === 'ab_a'
        ? Response.json({ error: { message: 'no', code: 134102 } }, { status: 400 }) : ok());
      expect(await pass(id)).toMatchObject({ sent: 9 });
      const rows = await recipients(id);
      const inA = rows.filter((r) => r.position === 0).length;
      const count = (path: string, template: string) => requests().filter((r) => r.path === path && r.template === template).length;
      // A: refused once, then the normal route for everyone. B: the marketing route for everyone.
      expect([count('marketing_messages', 'ab_a'), count('messages', 'ab_a')]).toEqual([1, inA]);
      expect([count('marketing_messages', 'ab_b'), count('messages', 'ab_b')]).toEqual([rows.length - inA, 0]);
    } finally {
      await owner.query('UPDATE whatsapp_config SET marketing_api_enabled=false WHERE account_id=$1', [A]);
    }
  });

  it("results and sales per version add up to the campaign's", async () => {
    const { id } = await create({ abTest: { templateId: tpl.tracked, variables: varsA }, trackedUrl: 'https://shop.example/sale' });
    const rows = await recipients(id);
    const statuses = ['sent', 'delivered', 'read', 'replied', 'failed', 'cancelled', 'pending', 'read', 'delivered'];
    for (const [i, r] of rows.entries())
      await owner.query(`UPDATE broadcast_recipients SET status=$2, sent_at=now()-interval '2 days', delivered_at=CASE WHEN $2 IN ('delivered','read','replied') THEN now()-interval '2 days' END, clicked_at=CASE WHEN $2='read' THEN now() END WHERE id=$1`, [r.id, statuses[i]]);
    const order = (contact: string, currency: string, total: number) => owner.query(
      `INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,amount_paid_minor,amount_refunded_minor,refund_state,created_at)
       VALUES($1,'storefront',$2,$3,$4::bigint,0,0,true,$4::bigint,'paid',now()-interval '1 hour',$4::bigint,0,'none',now()-interval '1 hour')`, [A, contact, currency, total]);
    const got = rows.filter((_, i) => ['delivered', 'read', 'replied'].includes(statuses[i]));
    for (const [i, r] of got.entries()) await order(r.contact_id, i % 2 ? 'USD' : 'INR', 1000 * (i + 1));

    const results = (await inTenant(scope, (tx) => abResults(tx, A, id)))!;
    expect(results.few).toBe(true);
    expect(results.versions.map((v) => [v.label, v.template_name])).toEqual([['A', 'ab_a'], ['B', 'ab_tracked']]);
    expect(results.versions[1].template_variables).toMatchObject(varsA);
    const campaign = await one('SELECT total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count FROM broadcasts WHERE id=$1', [id]);
    const sum = (key: 'recipients' | 'sent' | 'delivered' | 'read' | 'replied' | 'failed' | 'orders') => results.versions[0][key] + results.versions[1][key];
    expect(campaign).toEqual({ total_recipients: sum('recipients'), sent_count: sum('sent'), delivered_count: sum('delivered'), read_count: sum('read'), replied_count: sum('replied'), failed_count: sum('failed') });
    expect(results.versions[0].clicks).toBeNull();
    expect(results.versions[1].clicks).toBe(rows.filter((r, i) => r.position === 1 && statuses[i] === 'read').length);

    const totals = async () => {
      const whole = (await inTenant(scope, (tx) => campaignSales(tx, A, [id])))[id];
      const parts = Object.values(await inTenant(scope, (tx) => campaignSalesByVersion(tx, A, id)));
      const revenue: Record<string, number> = {};
      for (const r of parts.flatMap((p) => p.revenue)) revenue[r.currency] = (revenue[r.currency] ?? 0) + r.minor;
      expect(parts.reduce((n, p) => n + p.orders, 0)).toBe(whole.orders);
      expect(revenue).toEqual(Object.fromEntries(whole.revenue.map((r) => [r.currency, r.minor])));
      return whole.orders;
    };
    expect(await totals()).toBe(got.length);
    expect(sum('orders')).toBe(got.length);
    // A later campaign takes one buyer's order away from its version.
    const later = randomUUID();
    await owner.query("INSERT INTO broadcasts(id,account_id,user_id,name,template_name,status) VALUES($1,$2,$3,'Later','ab_a','sent')", [later, A, agent]);
    await owner.query("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at) VALUES($1,$2,$3,'delivered',now()-interval '1 day',now()-interval '1 day')", [A, later, got[0].contact_id]);
    expect(await totals()).toBe(got.length - 1);
    await owner.query('DELETE FROM orders WHERE account_id=$1', [A]);
  });

  it("keeps versions inside the workspace: members read their own, only the worker writes, and no other campaign's version fits", async () => {
    const { id } = await create(), { id: second } = await create();
    const count = (ctx: TenantContext) => inTenant(ctx, async (tx) => (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM broadcast_variants WHERE broadcast_id=${id}::uuid`)[0].n);
    expect([await count(scope), await count(foreign)]).toEqual([2, 0]);
    expect(await inTenant(foreign, (tx) => abResults(tx, B, id))).toBeNull();
    const writes: ((tx: Tx) => Promise<number>)[] = [
      (tx) => tx.$executeRaw`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name) VALUES(${A}::uuid,${id}::uuid,2,'x')`,
      (tx) => tx.$executeRaw`UPDATE broadcast_variants SET template_name='x' WHERE broadcast_id=${id}::uuid`,
      (tx) => tx.$executeRaw`DELETE FROM broadcast_variants WHERE broadcast_id=${id}::uuid`,
    ];
    for (const write of writes) await expect(inTenant(scope, write)).rejects.toThrow(/permission denied/);
    await expect(owner.query('UPDATE broadcast_recipients SET variant_id=(SELECT id FROM broadcast_variants WHERE broadcast_id=$2 LIMIT 1) WHERE broadcast_id=$1', [id, second]))
      .rejects.toThrow('broadcast_recipients_variant_fkey');
    // A button tap on version B answers version B's template, for this workspace only.
    const b = (await recipients(id)).find((r) => r.position === 1)!;
    expect(await recipientTemplateName(A, b.id)).toBe('ab_b');
    expect(await recipientTemplateName(B, b.id)).toBeUndefined();

    await owner.query('DELETE FROM broadcasts WHERE id=$1', [id]);
    expect(await one(`SELECT (SELECT count(*) FROM broadcast_variants WHERE broadcast_id=$1)::int AS versions, (SELECT count(*) FROM broadcast_recipients WHERE broadcast_id=$1)::int AS people`, [id]))
      .toEqual({ versions: 0, people: 0 });
  });

  it("pauses when Meta pauses version B's template, leaves unrelated campaigns alone, and cannot start on it", async () => {
    const { id } = await create(), { id: plain } = await create({ abTest: undefined });
    const { id: scheduled } = await create({ scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    await owner.query("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [tpl.b]);
    try {
      expect(await pass(id)).toEqual({ throttled: false, sent: 0, halted: 'template_unavailable', haltedTemplate: { name: 'ab_b', language: 'en_US' } });
      expect(fetchMock).not.toHaveBeenCalled();
      await withTenant({ accountId: A, role: 'owner' }, (tx) => haltCampaigns(tx, A, { reason: 'template_unavailable', templateName: 'ab_b', templateLanguage: 'en_US' }), getWorkerPrisma());
      expect(await status(id)).toEqual({ status: 'paused', pause_reason: 'template_unavailable' });
      expect((await status(plain)).status).toBe('sending');
      await expect(startScheduledNow(scope, scheduled)).rejects.toMatchObject({ status: 409, code: 'template_unavailable' });
      await expect(rescheduleBroadcast(scope, scheduled, new Date(Date.now() + 7_200_000).toISOString())).rejects.toMatchObject({ status: 409, code: 'template_unavailable' });
      // What Resume asks, on the app role.
      expect(await inTenant(scope, (tx) => versionTemplateUnavailable(tx, A, id))).toBe(true);
      expect(await inTenant(scope, (tx) => versionTemplateUnavailable(tx, A, plain))).toBe(false);
    } finally {
      await owner.query("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [tpl.b]);
    }
  });

  it('with the switch off refuses a test, and stores and queues a normal campaign as before', async () => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', '');
    await expect(create()).rejects.toMatchObject({ status: 400, code: 'campaign_input' });
    const { id } = await create({ abTest: undefined, templateId: tpl.image, headerMediaUrl: 'https://cdn.example/h.png' });
    expect(await all('SELECT id FROM broadcast_variants WHERE broadcast_id=$1', [id])).toEqual([]);
    expect((await recipients(id)).every((r) => r.variant_id === null)).toBe(true);
    expect(await one('SELECT payload FROM jobs WHERE dedupe_key=$1', [`broadcast:${id}:initial`])).toEqual({ payload: { broadcastId: id, scope: 'pending', headerMediaUrl: 'https://cdn.example/h.png' } });
    expect(await inTenant(scope, (tx) => abResults(tx, A, id))).toBeNull();
  });

  it('keeps version B in a draft only while the switch is on, and one request id makes one campaign', async () => {
    const abTest = { templateId: tpl.b, variables: varsB, headerMediaUrl: '', sendExtras: {} };
    const draft = { name: 'AB draft', channel: 'whatsapp' as const, templateId: tpl.a, variables: varsA, audience: everyone, abTest };
    const { id } = await saveCampaignDraft(scope, draft);
    expect((await loadCampaignDraft(scope, id))?.abTest).toEqual(abTest);
    // Values that no longer fit the schema are filled again; the draft still opens, with the test on and version B's template.
    const { id: old } = await saveCampaignDraft(scope, draft);
    await owner.query(`UPDATE broadcast_drafts SET state=jsonb_set(state,'{abTest,variables}','{"1":{"type":"gone"}}') WHERE broadcast_id=$1`, [old]);
    expect(await loadCampaignDraft(scope, old)).toMatchObject({ name: 'AB draft', templateId: tpl.a, abTest: { templateId: tpl.b, variables: {} } });
    // A template id that is no id: version B is picked again; a valid hold-out stays.
    await owner.query(`UPDATE broadcast_drafts SET state=jsonb_set(jsonb_set(state,'{abTest,templateId}','"gone"'),'{abTest,holdout}','{"percent":20,"metric":"read","waitHours":4}') WHERE broadcast_id=$1`, [old]);
    expect((await loadCampaignDraft(scope, old))?.abTest).toEqual({ templateId: null, variables: {}, holdout: { percent: 20, metric: 'read', waitHours: 4 } });
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', '');
    expect(await loadCampaignDraft(scope, id)).not.toHaveProperty('abTest');
    const { id: off } = await saveCampaignDraft(scope, draft);
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    expect(await loadCampaignDraft(scope, off)).not.toHaveProperty('abTest');

    const clientRequestId = randomUUID();
    const first = await create({ clientRequestId });
    expect(await create({ clientRequestId })).toEqual({ id: first.id, duplicate: true });
    expect(await all('SELECT position FROM broadcast_variants WHERE broadcast_id=$1 ORDER BY position', [first.id])).toEqual([{ position: 0 }, { position: 1 }]);
  });
});
