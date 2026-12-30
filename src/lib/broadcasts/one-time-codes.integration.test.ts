// Backlog 341 on PostgreSQL, through the real roles, row-level security and worker job: one discount code per person in a
// WhatsApp campaign, saved before the send so that a retry, a second worker and an unclear send all use the same one.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ whatsapp: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({ ...(await original<object>()), sendTemplateMessage: sent.whatsapp }));

import { findCouponTx, issueAutoCouponTx, listCoupons, redeemCouponTx } from '@/lib/commerce/coupons';
import { ONE_TIME_CODE_TOKEN, SAMPLE_ONE_TIME_CODE } from '@/lib/flows/one-time-code-config';
import { validateQuery } from '@/lib/data/contracts';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { compileSelect } from '@/lib/repositories/query';
import { handleJob } from '@/lib/jobs/handlers';
import { broadcastIntentKey } from '@/lib/whatsapp/broadcast-core';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { reconcileBroadcastRecipients } from './reconcile';
import { chooseAbWinner } from './ab-winner';
import { releaseAwaitingCampaignNow } from './awaiting-template';
import { createCampaign } from './create-campaign';
import { recipientOneTimeCode } from './one-time-codes';
import { sendCampaignTest } from './test-send';

const HOUR = 3_600_000;
const seed = String(Date.now()).slice(-6);
let phones = 0;

describe.skipIf(!fixtureDatabaseUrls())('one-time codes in a campaign on PostgreSQL (backlog 341)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  const templates: Record<string, string> = {};
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const owner = () => pair.a.users.owner.context;
  const contact = async () => (await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text',
    [pair.a.accountId, pair.a.users.owner.userId, `P${phones}`, `+9197${seed}${String(phones++).padStart(3, '0')}`]))[0].id as string;
  const people = async (count: number) => { const ids: string[] = []; for (let i = 0; i < count; i++) ids.push(await contact()); return ids; };
  const TEXT = { '1': { type: 'static' as const, value: ONE_TIME_CODE_TOKEN } };
  const EXTRAS = { oneTimeCode: { percent: 20, hours: 24 } };
  const tag = async (contactIds: string[]) => {
    const id = (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [pair.a.accountId, pair.a.users.owner.userId, randomUUID()]))[0].id as string;
    for (const c of contactIds) await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [pair.a.accountId, c, id]);
    return id;
  };
  const input = async (contactIds: string[], over: Record<string, unknown> = {}) => ({ name: `Gift ${randomUUID()}`, templateId: templates.gift_text,
    audience: { type: 'tags', tagIds: [await tag(contactIds)] }, variables: TEXT, sendExtras: EXTRAS, ...over });
  const create = async (contactIds: string[], over: Record<string, unknown> = {}, context = owner()) => (await createCampaign(context, await input(contactIds, over))).id;
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  type Row = { id: string; c: string; status: string; code: string | null; m: string | null };
  const rows = async (broadcastId: string): Promise<Record<string, Row>> => Object.fromEntries((await q(
    'SELECT id::text, contact_id::text AS c, status, coupon_code AS code, error_message AS m FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId])).map((r) => [r.c, r as Row]));
  const made = async (accountId = pair.a.accountId) => Number((await q("SELECT count(*)::int AS n FROM coupons WHERE account_id=$1 AND auto_source='campaign'", [accountId]))[0].n);
  const sentTo = () => sent.whatsapp.mock.calls.map(([args]) => JSON.stringify(args));
  const refuse = async () => {
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    sent.whatsapp.mockImplementation(async () => { throw new MetaApiError('refused', { code: 131000, httpStatus: 400 }); });
  };
  const accept = () => sent.whatsapp.mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
  const checkout = (on: boolean) => q(`INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',0,$2)
    ON CONFLICT (account_id) DO UPDATE SET checkout_enabled=$2`, [pair.a.accountId, on]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'onetime' });
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [pair.a.accountId]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')",
      [pair.a.accountId, pair.a.users.owner.userId, `test-${pair.a.accountId}`, encrypt('test-only-token')]);
    for (const [name, body, buttons] of [['gift_text', 'Your code is {{1}}', null], ['gift_text_b', 'Take {{1}} today', null], ['plain', 'Hello', null],
      ['gift_button', 'Copy your code', [{ type: 'COPY_CODE', text: 'Copy code', example: 'SAVE20' }]]] as const)
      templates[name] = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,buttons)
        VALUES($1,$2,$3,'en','Marketing','APPROVED',$4,$5) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, name, body, buttons ? JSON.stringify(buttons) : null]))[0].id;
    await checkout(true);
  });
  beforeEach(() => { vi.stubEnv('ONE_TIME_CODES_ENABLED', 'true'); sent.whatsapp.mockReset(); accept(); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('gives each person their own code, in the text and in the chat, valid from the send', async () => {
    const ids = await people(3);
    const id = await create(ids);
    expect(Object.values(await rows(id)).map((r) => r.code)).toEqual([null, null, null]);
    const before = await made();
    // Made long before it is sent, as a scheduled campaign is.
    await q("UPDATE broadcasts SET created_at=now()-interval '5 days' WHERE id=$1", [id]);
    await pass(id);
    const after = await rows(id);
    const codes = ids.map((c) => after[c].code!);
    expect(new Set(codes).size).toBe(3);
    expect(await made()).toBe(before + 3);
    for (const code of codes) expect(sentTo().filter((call) => call.includes(code))).toHaveLength(1);
    expect(sentTo().join()).not.toContain('one_time_code');
    const coupons = await q('SELECT value::int, max_redemptions, ends_at FROM coupons WHERE account_id=$1 AND code=ANY($2)', [pair.a.accountId, codes]);
    for (const c of coupons) {
      expect(c).toMatchObject({ value: 2000, max_redemptions: 1 });
      expect(Math.abs(c.ends_at.getTime() - Date.now() - 24 * HOUR)).toBeLessThan(60_000);
    }
    const chat = (await q("SELECT content_text FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.contact_id=ANY($1::uuid[])", [ids])).map((m) => m.content_text);
    expect(chat.sort()).toEqual(codes.map((code) => `Your code is ${code}`).sort());
    // The admin list of coupons is not flooded.
    expect((await listCoupons(owner())).filter((c) => codes.includes(c.code))).toEqual([]);
  });

  it('puts the code on the copy code button', async () => {
    const [c] = await people(1);
    const id = await create([c], { templateId: templates.gift_button, variables: {} });
    await pass(id);
    const { code } = (await rows(id))[c];
    expect(code).toBeTruthy();
    expect(sent.whatsapp.mock.calls[0][0].messageParams.couponCode).toBe(code);
  });

  it('keeps the code on Retry failed, and replaces it only when it lost its time and nothing went out', async () => {
    const [c] = await people(1);
    const id = await create([c]);
    await refuse();
    await pass(id);
    const first = (await rows(id))[c];
    expect(first).toMatchObject({ status: 'failed', code: expect.any(String) });
    accept();
    const before = await made();
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect((await rows(id))[c]).toMatchObject({ status: 'sent', code: first.code });
    expect(sentTo().at(-1)).toContain(first.code);
    expect(await made()).toBe(before);

    const [late] = await people(1);
    const lateId = await create([late]);
    await refuse();
    await pass(lateId);
    const old = (await rows(lateId))[late].code;
    await q("UPDATE coupons SET ends_at=now()+interval '2 hours' WHERE account_id=$1 AND code=$2", [pair.a.accountId, old]);
    accept();
    await pass(lateId, { scope: 'failed', retryId: randomUUID() });
    const fresh = (await rows(lateId))[late];
    expect(fresh.status).toBe('sent');
    expect(fresh.code).not.toBe(old);
    expect(sentTo().at(-1)).toContain(fresh.code);
  });

  it('gives two workers at the same moment one code, and keeps it while a send is unclear', async () => {
    const [c] = await people(1);
    const id = await create([c]);
    const { id: recipientId } = (await rows(id))[c];
    const intentKeys = [broadcastIntentKey(id, recipientId, '919700000000')];
    const ask = () => recipientOneTimeCode({ accountId: pair.a.accountId, recipientId, intentKeys, setting: EXTRAS.oneTimeCode });
    const before = await made();
    const [one, two] = await Promise.all([ask(), ask()]);
    expect(one).toBe(two);
    expect(await made()).toBe(before + 1);
    // Nearly over and the checkout is off, but a message with it may have gone out.
    await q("UPDATE coupons SET ends_at=now()+interval '1 minute' WHERE account_id=$1 AND code=$2", [pair.a.accountId, one]);
    for (const status of ['unknown', 'dispatching', 'accepted']) {
      await q(`INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1::uuid,$2,$3) ON CONFLICT (idempotency_key) DO UPDATE SET status=$3`,
        [pair.a.accountId, `${pair.a.accountId}:${intentKeys[0]}`, status]);
      expect(await ask()).toBe(one);
    }
    // Another workspace cannot ask for this person's code.
    await expect(recipientOneTimeCode({ accountId: pair.b.accountId, recipientId, intentKeys, setting: EXTRAS.oneTimeCode })).rejects.toThrow('missing');
    expect(await made(pair.b.accountId)).toBe(0);
  });

  it('keeps the code of a send with an unclear outcome, and does not send again by itself', async () => {
    const [c] = await people(1);
    const id = await create([c]);
    sent.whatsapp.mockImplementation(async () => { throw new TypeError('fetch failed'); });
    await pass(id).catch(() => undefined);
    const { code } = (await rows(id))[c];
    expect(code).toBeTruthy();
    expect(sentTo()[0]).toContain(code);
    await pass(id).catch(() => undefined);
    expect((await rows(id))[c].code).toBe(code);
    expect(sent.whatsapp).toHaveBeenCalledTimes(1);
  });

  it('sends the same code again after staff marked an unclear send as not sent', async () => {
    const [c] = await people(1);
    const id = await create([c]);
    sent.whatsapp.mockImplementation(async () => { throw new TypeError('fetch failed'); });
    await pass(id).catch(() => undefined);
    const unclear = (await rows(id))[c];
    const before = await made();
    expect(await withTenant(owner(), (tx) => reconcileBroadcastRecipients(tx, { accountId: pair.a.accountId, userId: pair.a.users.owner.userId,
      broadcastId: id, recipientIds: [unclear.id], resolution: 'not_sent' }))).toEqual({ resolved: 1 });
    accept();
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect((await rows(id))[c]).toMatchObject({ status: 'sent', code: unclear.code });
    expect(sentTo().at(-1)).toContain(unclear.code);
    expect(await made()).toBe(before);
  });

  it('makes no code for a person who is left out, and none when the checkout was turned off meanwhile', async () => {
    const [out, off] = await people(2);
    const before = await made();
    const id = await create([out, off]);
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out]);
    await checkout(false);
    await pass(id);
    const after = await rows(id);
    expect([after[out].code, after[off].code]).toEqual([null, null]);
    expect(after[off]).toMatchObject({ status: 'failed', m: expect.stringContaining('checkout is off') });
    expect(await made()).toBe(before);
    expect(sent.whatsapp).not.toHaveBeenCalled();
    await checkout(true);
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect((await rows(id))[off]).toMatchObject({ status: 'sent', code: expect.any(String) });
  });

  it('makes no code for a person skipped as already paid or by the marketing limit', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    const [paid, limited] = await people(2);
    const before = await made();
    const id = await create([paid, limited]);
    await q(`UPDATE broadcasts SET audience_filter=audience_filter || '{"skipIfPaidSince":[]}'::jsonb WHERE id=$1`, [id]);
    await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,status,payment_method,paid_at)
      VALUES($1,'manual',$2,'INR',5000,5000,'paid','online',now())`, [pair.a.accountId, paid]);
    await q('INSERT INTO send_guard_settings(account_id,weekly_marketing_limit,quiet_hours_enabled) VALUES($1,1,false)', [pair.a.accountId]);
    try {
      await q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source) VALUES($1,$2,'earlier','flow')", [pair.a.accountId, limited]);
      await pass(id);
    } finally { await q('DELETE FROM send_guard_settings WHERE account_id=$1', [pair.a.accountId]); }
    const after = await rows(id);
    expect([after[paid], after[limited]].map((r) => [r.status, r.code])).toEqual([['failed', null], ['failed', null]]);
    expect(after[paid].m).not.toBe(after[limited].m);
    expect(await made()).toBe(before);
    expect(sent.whatsapp).not.toHaveBeenCalled();
  });

  it('makes no code when the plan has no storefront, and refuses the campaign', async () => {
    const [c] = await people(1);
    const id = await create([c]);
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"storefront":false}','{}','test','x@example.invalid')`, [pair.a.accountId]);
    try {
      await pass(id);
      expect((await rows(id))[c]).toMatchObject({ status: 'failed', code: null });
      await expect(create([c])).rejects.toThrow('checkout');
    } finally { await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [pair.a.accountId]); }
  });

  it('gives codes in a campaign that waited for its template', async () => {
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    const [c] = await people(1);
    await q("UPDATE message_templates SET status='PENDING' WHERE id=$1", [templates.gift_text]);
    let id = '';
    try { id = await create([c], { whenApproved: true }); }
    finally { await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [templates.gift_text]); }
    expect((await rows(id))[c].code).toBeNull();
    expect((await releaseAwaitingCampaignNow(owner(), id)).outcome.released).toHaveLength(1);
    await pass(id);
    const after = (await rows(id))[c];
    expect(after).toMatchObject({ status: 'sent', code: expect.any(String) });
    expect(sentTo()[0]).toContain(after.code);
  });

  it('refuses a CSV that sends once per row, and the placeholder typed as a fallback text', async () => {
    vi.stubEnv('CAMPAIGN_FALLBACK_VALUES_ENABLED', 'true');
    const phone = `+9197${seed}900`;
    const csv = (allowDuplicates: boolean) => ({ audience: { type: 'csv', consentConfirmed: true, allowDuplicates, csvContacts: [{ phone }, { phone }] } });
    await expect(create([], csv(true))).rejects.toThrow('once per row');
    const id = await create([], csv(false));
    expect(Object.keys(await rows(id))).toHaveLength(1);
    // Without a code the same file is still sent once per row.
    expect(await create([], { ...csv(true), variables: { '1': { type: 'static', value: 'SAVE20' } }, sendExtras: undefined })).toBeTruthy();
    const typed = { variables: { '1': { type: 'field', value: 'name', fallback: `Use ${ONE_TIME_CODE_TOKEN}` } } };
    await expect(create(await people(1), { ...typed, sendExtras: undefined })).rejects.toThrow('percent and the hours');
  });

  it('stops a code over 50 percent, or one that lasts too long, in the database', async () => {
    const add = (source: string | null, value: number, hours: number) => q(`INSERT INTO coupons(account_id,code,kind,value,ends_at,max_redemptions,per_contact_limit,auto_source)
      VALUES($1,$2,'percent',$3,now()+make_interval(hours=>$4),1,1,$5) RETURNING id`, [pair.a.accountId, `T${randomUUID().slice(0, 8).toUpperCase()}`, value, hours, source]);
    for (const source of ['flow', 'campaign']) {
      await expect(add(source, 5001, 24)).rejects.toThrow('coupons_one_time_limits_check');
      await expect(add(source, 99, 24)).rejects.toThrow('coupons_one_time_limits_check');
      await expect(add(source, 5000, 24 * 30)).rejects.toThrow('coupons_one_time_limits_check');
      expect(await add(source, 5000, 168)).toHaveLength(1);
    }
    for (const source of [null, 'cart_reminder', 'winback']) expect(await add(source, 9000, 24 * 30)).toHaveLength(1);
    expect((await q("SELECT convalidated FROM pg_constraint WHERE conname='coupons_one_time_limits_check'"))[0].convalidated).toBe(true);
  });

  it('works once: the second order with the code is refused', async () => {
    const [c, other] = await people(2);
    const id = await create([c]);
    await pass(id);
    const code = (await rows(id))[c].code!;
    const order = async (contactId: string) => (await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,status,payment_method)
      VALUES($1,'manual',$2,'INR',5000,5000,'awaiting_payment','online') RETURNING id::text`, [pair.a.accountId, contactId]))[0].id as string;
    const use = async (contactId: string) => { const orderId = await order(contactId); return withTenant({ accountId: pair.a.accountId, role: 'owner' }, async (tx) =>
      redeemCouponTx(tx, pair.a.accountId, { coupon: (await findCouponTx(tx, pair.a.accountId, code))!, orderId, contactId }), getWorkerPrisma()); };
    await use(other);
    await expect(use(c)).rejects.toMatchObject({ code: 'coupon_exhausted' });
  });

  it('gives each version of an A/B test, and the people held back, their codes', async () => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const ids = await people(4);
    const version = { templateId: templates.gift_text_b, variables: TEXT, holdout: { percent: 50, metric: 'read', waitHours: 1 } };
    await expect(create(ids, { abTest: version })).rejects.toThrow('percent and the hours');
    const id = await create(ids, { abTest: { ...version, sendExtras: { oneTimeCode: { percent: 30, hours: 48 } } } });
    await pass(id);
    const held = Object.values(await rows(id)).filter((r) => r.status === 'held');
    expect(held.map((r) => r.code)).toEqual([null, null]);
    await chooseAbWinner(owner(), id, 'B');
    await pass(id);
    const after = Object.values(await rows(id));
    expect(after.map((r) => r.status)).toEqual(Array(4).fill('sent'));
    expect(new Set(after.map((r) => r.code)).size).toBe(4);
    const bps = await q("SELECT value::int AS p, count(*)::int AS n FROM coupons WHERE account_id=$1 AND code=ANY($2) GROUP BY 1 ORDER BY 1", [pair.a.accountId, after.map((r) => r.code)]);
    expect(bps).toEqual([{ p: 2000, n: 1 }, { p: 3000, n: 3 }]);
  });

  it('refuses what cannot work: over 50 percent, no place for the code, no percent, a fixed code too, no checkout, an agent, switched off', async () => {
    const ids = await people(1);
    const own = (percent: number, hours = 24) => ({ sendExtras: { oneTimeCode: { percent, hours } } });
    for (const bad of [own(51), own(0), own(10.5), own(10, 169)]) await expect(create(ids, bad)).rejects.toThrow('1 to 50%');
    await expect(create(ids, { templateId: templates.plain, variables: {} })).rejects.toThrow('Nothing in this message shows');
    await expect(create(ids, { sendExtras: undefined })).rejects.toThrow('percent and the hours');
    await expect(create(ids, { sendExtras: { ...EXTRAS, couponCode: 'SAVE20' } })).rejects.toThrow('not both');
    await expect(create(ids, {}, pair.a.users.agent.context)).rejects.toThrow('Only an admin');
    await checkout(false);
    await expect(create(ids)).rejects.toThrow('checkout');
    await checkout(true);
    vi.stubEnv('ONE_TIME_CODES_ENABLED', '');
    await expect(create(ids)).rejects.toThrow('not available');
    // Without a one-time code nothing changes, for an agent too.
    expect(await create(ids, { variables: { '1': { type: 'static', value: 'SAVE20' } }, sendExtras: undefined }, pair.a.users.agent.context)).toBeTruthy();
    for (const source of ['campaign', 'flow'] as const) await expect(withTenant({ accountId: pair.a.accountId, role: 'owner' }, (tx) =>
      issueAutoCouponTx(tx, pair.a.accountId, { source, percentBps: 5100, hours: 24 }), getWorkerPrisma())).rejects.toThrow('limits');
  });

  it('goes by the shop level of a custom role: admins of the shop only', async () => {
    const { agent } = pair.a.users;
    const { GET } = await import('@/app/api/broadcasts/personalise/route');
    const offered = async () => (await callRoute(GET, await signedRequest(agent, 'GET', '/api/broadcasts/personalise'), {})).json();
    const ids = await people(1);
    try {
      await setCustomRole(agent, { base: 'admin', access: { campaigns: 'admin', shop: 'agent' } });
      expect(await offered()).not.toHaveProperty('one_time_codes');
      await expect(create(ids, {}, agent.context)).rejects.toThrow('Only an admin');
      await setCustomRole(agent, { base: 'admin', access: { campaigns: 'agent', shop: 'admin' } });
      expect(await offered()).toMatchObject({ one_time_codes: true });
      expect(await create(ids, {}, agent.context)).toBeTruthy();
    } finally { await setCustomRole(agent, null); }
  });

  it('finishes a campaign made before the switch was turned off', async () => {
    const [c] = await people(1);
    const id = await create([c]);
    vi.stubEnv('ONE_TIME_CODES_ENABLED', 'false');
    await pass(id);
    expect((await rows(id))[c]).toMatchObject({ status: 'sent', code: expect.any(String) });
  });

  it('sends a sample, never a code that works, as a test message', async () => {
    const before = await made();
    const results = await sendCampaignTest(owner(), { templateId: templates.gift_text, phones: [`+9196${seed}001`], variables: TEXT, sendExtras: EXTRAS });
    expect(results.map((r) => r.ok)).toEqual([true]);
    expect(sentTo()[0]).toContain(SAMPLE_ONE_TIME_CODE);
    expect(await made()).toBe(before);
    expect(await withTenant(owner(), (tx) => findCouponTx(tx, pair.a.accountId, SAMPLE_ONE_TIME_CODE))).toBeNull();
  });

  it('offers it in the wizard to admins only, and never shows the codes to the browser data API', async () => {
    const { GET } = await import('@/app/api/broadcasts/personalise/route');
    const get = async (user: FixtureUser) => callRoute(GET, await signedRequest(user, 'GET', '/api/broadcasts/personalise'), {});
    expect(await (await get(pair.a.users.owner)).json()).toMatchObject({ one_time_codes: true });
    expect(await (await get(pair.a.users.agent)).json()).not.toHaveProperty('one_time_codes');
    vi.stubEnv('ONE_TIME_CODES_ENABLED', '');
    expect(await (await get(pair.a.users.owner)).json().catch(() => ({}))).not.toHaveProperty('one_time_codes');
    const read = (projection: string, field = 'status') => compileSelect(validateQuery('broadcast_recipients', { projection, filters: [{ field, op: 'eq', value: 'X' }] }, owner(), true), owner(), true).text;
    expect(read('*')).toContain('error_message');
    expect(read('*')).not.toContain('coupon_code');
    expect(() => read('id,coupon_code')).toThrow();
    expect(() => read('id', 'coupon_code')).toThrow();
  });
});
