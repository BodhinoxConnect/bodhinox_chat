// v3.1-a on PostgreSQL: fallback texts, people skipped for a missing value, and a header file per person. With the
// switches off a campaign is stored as before; with them on the counts add up and nobody gets another person's file.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: h.send,
}));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.fetch,
}));

import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume';
import { encrypt } from '@/lib/whatsapp/encryption';
import { RETRYABLE_RECIPIENT_FILTER } from '@/lib/whatsapp/send-refusal-codes';
import { createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { checkCampaignMediaLinks, PERSON_MEDIA_MESSAGES } from './person-media';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { MISSING_VALUE_SKIP_MESSAGE } from './personalise-flag';
import { prepareFailedRetry } from './schedule';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userId = randomUUID();
const textId = randomUUID(), text2Id = randomUUID(), imageId = randomUUID(), pendingId = randomUUID(), carouselId = randomUUID();
const tagId = randomUUID(), failTagId = randomUUID(), fieldId = randomUUID();
const named = randomUUID(), nameless = randomUUID(), blank = randomUUID();
const scope = { accountId: A, userId, role: 'owner' as const };
const APP = 'https://app.personalise.example';
const SAMPLE = 'https://cdn.example.org/sample.png';
const seed = String(Date.now()).slice(-6);
let phones = 0;
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const phone = () => `+9198${seed}${String(phones++).padStart(2, '0')}`;
const link = (name: string) => `https://cdn.example.org/${name}.png`;

type Raw = Record<string, unknown>;
const people = { type: 'tags', tagIds: [tagId] };
const nameField = (fallback?: string) => ({ type: 'field', value: 'name', ...(fallback ? { fallback } : {}) });
const campaign = (values: Raw = {}): Raw => ({ name: `Campaign ${randomUUID()}`, templateId: textId, audience: people, variables: { '1': nameField() }, ...values });
/** A CSV campaign whose "photo" column holds the given cells. */
const photos = (cells: (string | undefined)[], values: Raw = {}): Raw => ({
  name: `Photos ${randomUUID()}`, templateId: imageId, variables: {}, headerMediaColumn: 'photo',
  audience: { type: 'csv', consentConfirmed: true, csvContacts: cells.map((photo) => ({ phone: phone(), values: { other: 'x', ...(photo === undefined ? {} : { photo }) } })) }, ...values,
});
const create = async (values: Raw, tenant = scope) => (await createCampaign(tenant, values)).id;
const broadcast = async (id: string) => (await q(`SELECT status, total_recipients, sent_count, failed_count, missing_value_mode, person_media_kind, template_variables
  FROM broadcasts WHERE id=$1`, [id]))[0];
const rows = (id: string) => q(`SELECT contact_id, status, template_params, error_code, error_message, header_media_url, header_media_checked_at IS NOT NULL AS checked
  FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at, header_media_url NULLS LAST, id`, [id]);
const byContact = async (id: string) => Object.fromEntries((await rows(id)).map((r) => [r.contact_id, r]));
const jobs = (id: string) => q('SELECT payload FROM jobs WHERE dedupe_key=$1', [`broadcast:${id}:initial`]);
const pass = (broadcastId: string, payload: Raw = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: A,
  payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
const check = (id: string, accountId = A) => checkCampaignMediaLinks(accountId, id, 'image',
  { deadline: Date.now() + 30_000, assertLease: () => {}, shouldStop: async () => false });
/** Every link was asked three times already: the next one without an answer is failed. */
const lastTry = (id: string) => q('UPDATE broadcast_recipients SET header_media_tries=3 WHERE broadcast_id=$1', [id]);
const file = (values: object = {}) => ({ ok: true, status: 200, contentType: 'image/png', body: '', ...values });
const on = () => { vi.stubEnv('CAMPAIGN_FALLBACK_VALUES_ENABLED', 'true'); vi.stubEnv('CAMPAIGN_MEDIA_PER_PERSON_ENABLED', 'true'); };

describe.skipIf(!ownerUrl || !workerUrl)('safer personalised campaigns on PostgreSQL (v3.1-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const [{ role }] = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Personalise owner','test-only-hash')", [userId, `${userId}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Personalise A',$3),($2,'Personalise B',$3)", [A, B, userId]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [A, B, userId]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')",
      [A, userId, `test-${A}`, encrypt('test-only-token')]);
    await q(`INSERT INTO message_templates(id,account_id,user_id,name,language,category,status,body_text,header_type,header_media_url) VALUES
      ($1,$5,$6,'hello','en_US','Marketing','APPROVED','Hi {{1}}',NULL,NULL), ($2,$5,$6,'hello_two','en_US','Marketing','APPROVED','Hello {{1}}',NULL,NULL),
      ($3,$5,$6,'photo','en_US','Marketing','APPROVED','Look','image',$7), ($4,$5,$6,'photo_pending','en_US','Marketing','PENDING','Look','image',$7)`,
    [textId, text2Id, imageId, pendingId, A, userId, SAMPLE]);
    await q(`INSERT INTO message_templates(id,account_id,user_id,name,language,category,status,body_text,template_kind,cards) VALUES
      ($1,$2,$3,'cards','en_US','Marketing','APPROVED','Look','carousel',$4::jsonb)`, [carouselId, A, userId, JSON.stringify([
      { header_type: 'image', header_media_url: SAMPLE, body_text: 'One' }, { header_type: 'image', header_media_url: SAMPLE, body_text: 'Two' }])]);
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$4,$5,' Asha ',$6),($2,$4,$5,NULL,$7),($3,$4,$5,'  ',$8)`,
      [named, nameless, blank, A, userId, phone(), phone(), phone()]);
    await q("INSERT INTO tags(id,account_id,user_id,name) VALUES($1,$3,$4,'People'),($2,$3,$4,'Unreachable')", [tagId, failTagId, A, userId]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1, unnest($2::uuid[]), $3', [A, [named, nameless, blank], tagId]);
    await q("INSERT INTO custom_fields(id,account_id,user_id,field_name) VALUES($1,$2,$3,'City')", [fieldId, A, userId]);
    await q("INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$4,'Pune'),($1,$3,$4,' ')", [A, named, blank, fieldId]);
  });
  beforeEach(() => {
    vi.stubEnv('APP_URL', APP);
    vi.stubEnv('CAMPAIGN_FALLBACK_VALUES_ENABLED', '');
    vi.stubEnv('CAMPAIGN_MEDIA_PER_PERSON_ENABLED', '');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    h.send.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    h.fetch.mockReset().mockResolvedValue(file());
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=$1', [userId]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('with the switches off', () => {
    it('refuses the new fields instead of ignoring them', async () => {
      for (const values of [campaign({ variables: { '1': nameField('there') } }), campaign({ missingValues: 'skip' }), photos([link('a')])])
        await expect(createCampaign(scope, values)).rejects.toMatchObject({ status: 400, code: 'campaign_input', message: expect.stringMatching(/not available/) });
    });

    it('stores a missing value as empty and sends to everyone, as before', async () => {
      const id = await create(campaign({ missingValues: 'send_empty' }));
      expect(await broadcast(id)).toMatchObject({ total_recipients: 3, failed_count: 0, missing_value_mode: null, person_media_kind: null });
      const stored = await byContact(id);
      expect(stored[nameless]).toMatchObject({ status: 'pending', template_params: [''], error_code: null, error_message: null, header_media_url: null, checked: false });
      expect(stored[named].template_params).toEqual([' Asha ']);
    });
  });

  describe('fallback texts and missing values', () => {
    beforeEach(on);

    it('freezes the fallback for a missing or blank value, and keeps a real one as it is', async () => {
      const id = await create(campaign({ variables: { '1': nameField(' there ') } }));
      const stored = await byContact(id);
      expect([named, nameless, blank].map((c) => stored[c].template_params)).toEqual([[' Asha '], ['there'], ['there']]);
      expect(await broadcast(id)).toMatchObject({ failed_count: 0, missing_value_mode: 'skip', template_variables: { '1': nameField('there') } });
      const city = await byContact(await create(campaign({ variables: { '1': { type: 'custom_field', value: fieldId, fallback: 'your city' } } })));
      expect([named, nameless, blank].map((c) => city[c].template_params)).toEqual([['Pune'], ['your city'], ['your city']]);
    });

    it('does the same for a CSV column, row by row', async () => {
      const codes = ['A1', '', undefined, '   '];
      const id = await create(campaign({ variables: { '1': { type: 'csv_column', value: 'code', fallback: 'SALE' } },
        audience: { type: 'csv', consentConfirmed: true, csvContacts: codes.map((code) => ({ phone: phone(), ...(code === undefined ? {} : { values: { code } }) })) } }));
      expect((await rows(id)).map((r) => r.template_params[0]).sort()).toEqual(['A1', 'SALE', 'SALE', 'SALE']);
    });

    it('still refuses a value over 1024 characters', async () => {
      const long = randomUUID();
      await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [long, A, userId, 'x'.repeat(1100), phone()]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, long, failTagId]);
      await expect(createCampaign(scope, campaign({ audience: { type: 'tags', tagIds: [failTagId] }, variables: { '1': nameField('there') } })))
        .rejects.toThrow(/1024/);
      await q('DELETE FROM contacts WHERE id=$1', [long]);
    });

    it('skips people with a missing value by default, and the counts add up', async () => {
      vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
      const id = await create(campaign({ failedTag: { tagId: failTagId } }));
      const stored = await byContact(id);
      for (const contact of [nameless, blank])
        expect(stored[contact]).toMatchObject({ status: 'failed', error_code: -4701, error_message: MISSING_VALUE_SKIP_MESSAGE });
      expect(stored[named]).toMatchObject({ status: 'pending', error_code: null, error_message: null });
      expect(await broadcast(id)).toMatchObject({ status: 'sending', total_recipients: 3, failed_count: 2, missing_value_mode: 'skip' });
      expect(await jobs(id)).toHaveLength(1);
      expect(await q('SELECT 1 FROM contact_tags WHERE tag_id=$1', [failTagId])).toEqual([]);
      await pass(id);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(await broadcast(id)).toMatchObject({ status: 'sent', total_recipients: 3, sent_count: 1, failed_count: 2 });
    });

    it('sends the value empty when the member chose that', async () => {
      const id = await create(campaign({ missingValues: 'send_empty' }));
      expect((await rows(id)).map((r) => r.status)).toEqual(['pending', 'pending', 'pending']);
      expect((await byContact(id))[nameless].template_params).toEqual(['']);
      expect(await broadcast(id)).toMatchObject({ failed_count: 0, missing_value_mode: 'send_empty' });
    });

    it('refuses a campaign where everyone would be skipped, and keeps nothing of it', async () => {
      const newcomer = phone();
      const name = `Nobody ${randomUUID()}`;
      await expect(createCampaign(scope, campaign({ name, audience: { type: 'csv', consentConfirmed: true, csvContacts: [{ phone: newcomer }] } })))
        .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Every person would be skipped/) });
      expect(await q('SELECT 1 FROM broadcasts WHERE account_id=$1 AND name=$2', [A, name])).toEqual([]);
      expect(await q('SELECT 1 FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [A, newcomer.slice(1)])).toEqual([]);
    });

    it('uses fallback texts in both versions of an A/B test, and never skips there', async () => {
      vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
      const abTest = { templateId: text2Id, variables: { '1': nameField('friend') } };
      await expect(createCampaign(scope, campaign({ abTest, missingValues: 'skip' }))).rejects.toThrow(/cannot be combined with an A\/B test/);
      const id = await create(campaign({ variables: { '1': nameField('there') }, abTest }));
      const missing = Object.entries(await byContact(id)).filter(([contact]) => contact !== named).map(([, r]) => r as { template_params: string[] });
      for (const r of missing) expect(['there', 'friend']).toContain(r.template_params[0]);
      expect(await broadcast(id)).toMatchObject({ failed_count: 0, missing_value_mode: 'send_empty' });
      const held = await create(campaign({ variables: { '1': nameField('there') }, abTest: { ...abTest, holdout: { percent: 34, metric: 'read', waitHours: 1 } } }));
      const heldRows = await q("SELECT contact_id, template_params FROM broadcast_recipients WHERE broadcast_id=$1 AND status='held'", [held]);
      expect(heldRows).toHaveLength(1);
      expect(heldRows[0].template_params).toEqual(heldRows[0].contact_id === named ? [' Asha ', ' Asha '] : ['there', 'friend']);
    });

    it('keeps the new choices in a draft only while their switch is on', async () => {
      const draft = { name: 'Draft', channel: 'whatsapp', templateId: textId, variables: { '1': nameField('there') }, audience: { type: 'all' },
        missingValues: 'send_empty', headerMediaColumn: 'photo' };
      const { id } = await saveCampaignDraft(scope, draft);
      expect(await loadCampaignDraft(scope, id)).toMatchObject({ variables: { '1': nameField('there') }, missingValues: 'send_empty', headerMediaColumn: 'photo' });
      vi.stubEnv('CAMPAIGN_FALLBACK_VALUES_ENABLED', '');
      vi.stubEnv('CAMPAIGN_MEDIA_PER_PERSON_ENABLED', '');
      const reopened = await loadCampaignDraft(scope, id);
      expect(reopened).not.toHaveProperty('missingValues');
      expect(reopened).not.toHaveProperty('headerMediaColumn');
      await saveCampaignDraft(scope, draft, id);
      on();
      const saved = await loadCampaignDraft(scope, id);
      expect(saved?.variables).toEqual({ '1': nameField() });
      expect(saved).not.toHaveProperty('missingValues');
      expect(saved).not.toHaveProperty('headerMediaColumn');
    });
  });

  describe('a header file per person', () => {
    beforeEach(on);

    it('gives each row its own link and skips the rows without a usable one', async () => {
      const bad = ['http://cdn.example.org/a.png', 'https://10.0.0.1/a.png', `${APP}/api/media/object?bucket=b&key=k`];
      const id = await create(photos([link('a'), ` ${link('b')} `, ...bad, '', undefined]));
      const stored = await rows(id);
      expect(stored.filter((r) => r.status === 'pending').map((r) => r.header_media_url)).toEqual([link('a'), link('b')]);
      const failed = stored.filter((r) => r.status === 'failed');
      expect(failed.map((r) => r.error_message).sort()).toEqual([...Array(2).fill(PERSON_MEDIA_MESSAGES.missing), ...Array(3).fill(PERSON_MEDIA_MESSAGES.not_public)]);
      expect(failed.every((r) => r.error_code === -4702 && r.header_media_url === null)).toBe(true);
      expect(await broadcast(id)).toMatchObject({ total_recipients: 7, failed_count: 5, person_media_kind: 'image' });
      expect(await jobs(id)).toEqual([{ payload: { broadcastId: id, scope: 'pending' } }]);
      expect(h.fetch).not.toHaveBeenCalled();
    });

    it('refuses what it cannot do', async () => {
      vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
      vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
      const cases: [Raw, RegExp][] = [
        [photos([link('a')], { audience: people }), /needs a CSV audience/],
        [photos([link('a')], { templateId: textId, variables: { '1': { type: 'static', value: 'x' } } }), /no picture, video or document header/],
        [photos([link('a')], { templateId: carouselId }), /no picture, video or document header/],
        [photos([link('a')], { templateId: pendingId, whenApproved: true }), /needs an approved template/],
        [photos([link('a')], { headerMediaUrl: link('shared') }), /not both/],
        [photos([link('a')], { headerMediaColumn: 'nope' }), /no "nope" column/],
        [photos(['http://cdn.example.org/a.png', '']), /No row has a usable https link in column "photo"/],
        [photos([link('a'), link('b')], { abTest: { templateId: imageId, variables: {} } }), /cannot be combined with an A\/B test/],
      ];
      for (const [values, message] of cases) await expect(createCampaign(scope, values), String(message)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(message) });
    });

    it('opens a shared link once, and fails a person for good or only for now', async () => {
      const id = await create(photos([link('same'), link('same'), link('page'), link('slow')]));
      const other = await create(photos([link('same')]));
      await q("UPDATE broadcast_recipients SET status='cancelled' WHERE id=(SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 AND header_media_url=$2 LIMIT 1)", [id, link('page')]);
      await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,header_media_url) VALUES($1,$2,$3,'pending',$4)", [A, id, named, link('page')]);
      h.fetch.mockImplementation(async (url: string) => url === link('page') ? file({ contentType: 'text/html' }) : url === link('slow') ? { ok: false, error: 'timeout' } : file());
      await lastTry(id);
      expect(await check(id)).toEqual({ done: true, worked: true });
      expect(h.fetch.mock.calls.map(([url]) => url).sort()).toEqual([link('page'), link('same'), link('slow')]);
      const stored = await rows(id);
      const of = (url: string) => stored.filter((r) => r.header_media_url === url).map((r) => [r.status, r.checked, r.error_code, r.error_message]);
      expect(of(link('same'))).toEqual([['pending', true, null, null], ['pending', true, null, null]]);
      expect(of(link('page')).sort()).toEqual([['cancelled', false, null, null], ['failed', false, -4702, PERSON_MEDIA_MESSAGES.wrong_type]]);
      expect(of(link('slow'))).toEqual([['failed', false, null, PERSON_MEDIA_MESSAGES.unreachable]]);
      expect((await rows(other))[0]).toMatchObject({ status: 'pending', checked: false });
      expect(await check(id)).toEqual({ done: true, worked: false });
    });

    it('stays inside the workspace', async () => {
      const mine = await create(photos([link('shared')]));
      const theirs = randomUUID();
      await q("INSERT INTO broadcasts(id,account_id,user_id,name,template_name,template_language,status,person_media_kind) VALUES($1,$2,$3,'Theirs','photo','en_US','sending','image')", [theirs, B, userId]);
      await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,status,header_media_url) VALUES($1,$2,'pending',$3)", [B, theirs, link('shared')]);
      // The right campaign id with the wrong workspace finds nobody.
      expect(await check(theirs)).toEqual({ done: true, worked: false });
      expect(await check(mine)).toEqual({ done: true, worked: true });
      expect((await rows(theirs))[0]).toMatchObject({ status: 'pending', checked: false });
      const seen = await withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=${theirs}::uuid`, getWorkerPrisma());
      expect(seen).toEqual([{ n: 0 }]);
    });

    it('stops between batches when the campaign is stopped or time is up', async () => {
      const id = await create(photos(Array.from({ length: 81 }, (_, i) => link(`n${i}`))));
      const run = (values: { deadline: number; stop: boolean }) => checkCampaignMediaLinks(A, id, 'image',
        { deadline: values.deadline, assertLease: () => {}, shouldStop: async () => values.stop });
      expect(await run({ deadline: Date.now() + 30_000, stop: true })).toEqual({ done: false, worked: true, stopped: true });
      expect(h.fetch).toHaveBeenCalledTimes(40);
      expect(await run({ deadline: 0, stop: false })).toEqual({ done: false, worked: true });
      expect(h.fetch).toHaveBeenCalledTimes(80);
      expect(await run({ deadline: 0, stop: false })).toEqual({ done: true, worked: true });
      expect(await run({ deadline: 0, stop: false })).toEqual({ done: true, worked: false });
      expect(h.fetch).toHaveBeenCalledTimes(81);
    });

    it('keeps people whose link did not answer waiting, and sends nothing until it is settled', async () => {
      const id = await create(photos([link('ok'), link('late'), link('page')]));
      h.fetch.mockImplementation(async (url: string) => url === link('late') ? { ok: false, error: 'network' } : file(url === link('page') ? { status: 404 } : {}));
      await pass(id);
      expect(h.send).not.toHaveBeenCalled();
      const of = async (url: string) => { const r = (await rows(id)).find((row) => row.header_media_url === url)!; return [r.status, r.checked]; };
      expect([await of(link('ok')), await of(link('late')), await of(link('page'))]).toEqual([['pending', true], ['pending', false], ['failed', false]]);
      expect((await q('SELECT payload FROM jobs WHERE dedupe_key LIKE $1', [`broadcast:${id}:media:%`]))).toEqual([{ payload: { broadcastId: id, scope: 'pending' } }]);
      // The host is back: only the open link is asked again, and both people get their own file.
      h.fetch.mockReset();
      h.fetch.mockResolvedValue(file());
      await pass(id, { scope: 'pending' });
      expect(h.fetch.mock.calls.map(([url]) => url)).toEqual([link('late')]);
      expect(h.send.mock.calls.map(([args]) => args.messageParams.headerMediaUrl).sort()).toEqual([link('late'), link('ok')]);
    });

    it('gives every link its own tries, however many passes a dead one has waited for', async () => {
      // One dead link and 80 others, one batch per pass: the dead one is opened in the first pass.
      const id = await create(photos([link('a-dead'), ...Array.from({ length: 80 }, (_, i) => link(`n${String(i).padStart(2, '0')}`))]));
      const late = link('n79');
      h.fetch.mockImplementation(async (url: string) => url === link('a-dead') || url === late ? { ok: false, error: 'timeout' } : file());
      const run = () => checkCampaignMediaLinks(A, id, 'image', { deadline: 0, assertLease: () => {}, shouldStop: async () => false });
      const opened = (url: string) => h.fetch.mock.calls.filter(([asked]) => asked === url).length;
      expect(await run()).toEqual({ done: false, worked: true });
      expect(await run()).toEqual({ done: false, worked: true });
      expect([opened(link('a-dead')), opened(late)]).toEqual([1, 0]);
      // The last link is opened for the first time here; both then wait for the next round together.
      expect(await run()).toEqual({ done: false, worked: false, waiting: true });
      for (let round = 1; round < 3; round++) expect(await run()).toEqual({ done: false, worked: false, waiting: true });
      expect((await rows(id)).filter((r) => r.status === 'failed')).toEqual([]);
      expect(await run()).toEqual({ done: true, worked: true });
      expect([opened(link('a-dead')), opened(late), h.fetch.mock.calls.length]).toEqual([4, 4, 79 + 8]);
      expect((await rows(id)).filter((r) => r.status === 'failed').map((r) => [r.header_media_url, r.error_code])).toEqual([[link('a-dead'), null], [late, null]]);
    });

    it('takes an erased person\'s link off their row, and never sends to them', async () => {
      const id = await create(photos([link('ravi-invoice'), link('other')]));
      const [{ contact_id: ravi }] = await q('SELECT contact_id FROM broadcast_recipients WHERE broadcast_id=$1 AND header_media_url=$2', [id, link('ravi-invoice')]);
      await runContactErasure(A, { contactId: ravi });
      expect((await rows(id)).map((r) => [r.contact_id === null, r.header_media_url]).sort()).toEqual([[false, link('other')], [true, null]]);
      h.fetch.mockResolvedValue(file());
      await pass(id);
      expect(h.send.mock.calls.map(([args]) => args.messageParams.headerMediaUrl)).toEqual([link('other')]);
    });

    it('leaves our own skips out of "Retry failed", and takes a link that did not answer', async () => {
      const id = await create(photos([link('a'), link('slow'), 'http://cdn.example.org/a.png'], { variables: {} }));
      h.fetch.mockImplementation(async (url: string) => url === link('slow') ? { ok: false, error: 'network' } : file({ status: 404 }));
      await lastTry(id);
      await check(id);
      await q("UPDATE broadcast_recipients SET whatsapp_message_id='wamid.x' || id::text WHERE broadcast_id=$1", [id]);
      const admin = createAdminClient({ accountId: A, role: 'owner' });
      const { plan } = await planBroadcastResume(admin, A, id, 'failed');
      expect(plan.personMediaKind).toBe('image');
      expect(plan.planned.map((p) => [p.headerMediaUrl, p.mediaChecked])).toEqual([[link('slow'), false]]);
      // The count the resume route shows uses the same filter.
      const counted = await admin.from('broadcast_recipients').select('id', { count: 'exact', head: true })
        .eq('broadcast_id', id).in('status', ['failed']).or(RETRYABLE_RECIPIENT_FILTER);
      expect(counted.count).toBe(1);
      expect(await prepareFailedRetry(A, id, randomUUID())).toBe(1);
      expect((await q('SELECT error_code, retry_generation FROM broadcast_recipients WHERE broadcast_id=$1 AND retry_generation>0', [id]))).toEqual([{ error_code: null, retry_generation: 1 }]);
      await q("UPDATE broadcast_recipients SET error_code=CASE WHEN header_media_url IS NULL THEN -4701 ELSE -4702 END WHERE broadcast_id=$1", [id]);
      await expect(planBroadcastResume(admin, A, id, 'failed')).rejects.toMatchObject({ code: 'nothing_to_resume' });
    });

    it('sends each person their own file, skips a refused link, and never sends twice', async () => {
      const id = await create(photos([link('a'), link('b'), link('inside')]));
      h.fetch.mockImplementation(async (url: string) => {
        // Nothing went out before the last link was checked.
        expect(h.send).not.toHaveBeenCalled();
        return url === link('inside') ? { ok: false, error: 'blocked' } : file();
      });
      // The switches matter at creation only.
      vi.stubEnv('CAMPAIGN_MEDIA_PER_PERSON_ENABLED', '');
      await pass(id);
      const phones = Object.fromEntries((await q(`SELECT c.phone_normalized AS phone, r.header_media_url AS url FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id
        WHERE r.broadcast_id=$1`, [id])).map((r) => [r.phone, r.url]));
      expect(h.send).toHaveBeenCalledTimes(2);
      for (const [args] of h.send.mock.calls) expect(args.messageParams.headerMediaUrl).toBe(phones[args.to]);
      expect(h.send.mock.calls.map(([args]) => args.messageParams.headerMediaUrl).sort()).toEqual([link('a'), link('b')]);
      expect(await q('SELECT 1 FROM outbound_intents WHERE idempotency_key LIKE $1', [`%broadcast:${id}:%`])).toHaveLength(2);
      expect((await rows(id)).find((r) => r.header_media_url === link('inside'))).toMatchObject({ status: 'failed', error_code: -4702, error_message: PERSON_MEDIA_MESSAGES.not_public });
      expect(await broadcast(id)).toMatchObject({ status: 'sent', total_recipients: 3, sent_count: 2, failed_count: 1 });
      await pass(id);
      await pass(id, { scope: 'failed', retryId: randomUUID() });
      expect(h.send).toHaveBeenCalledTimes(2);
    });

    it('checks an unreachable link again on "Retry failed" and then sends that person their file', async () => {
      const id = await create(photos([link('late')]));
      h.fetch.mockResolvedValueOnce({ ok: false, error: 'timeout' });
      await lastTry(id);
      await pass(id);
      expect(h.send).not.toHaveBeenCalled();
      expect(await broadcast(id)).toMatchObject({ status: 'failed', failed_count: 1 });
      await pass(id, { scope: 'failed', retryId: randomUUID() });
      expect(h.send.mock.calls.map(([args]) => args.messageParams.headerMediaUrl)).toEqual([link('late')]);
      expect((await rows(id))[0]).toMatchObject({ status: 'sent', checked: true, error_code: null, error_message: null });
    });
  });
});
