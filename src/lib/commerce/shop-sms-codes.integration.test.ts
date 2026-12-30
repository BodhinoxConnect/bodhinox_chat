// @vitest-environment node
// v2.3-c: a buyer's checkout and sign-in codes by SMS from the shop's own connection, on a real PostgreSQL with a stand-in for Exotel behind safeFetch.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), whatsapp: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: (...args: unknown[]) => h.whatsapp(...args),
}));

import { GET as siteGet, PUT as sitePut } from '@/app/api/commerce/store-site/route';
import { POST as otpStart } from '@/app/api/public/store/[handle]/otp/route';
import { POST as otpVerify } from '@/app/api/public/store/[handle]/otp/verify/route';
import { POST as signInStart } from '@/app/s/[handle]/account/api/sign-in/route';
import { POST as signInVerify } from '@/app/s/[handle]/account/api/sign-in/verify/route';
import { hashToken } from '@/lib/auth/csrf';
import { takeAuthRateLimits } from '@/lib/auth/service';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { listNeedsReview } from '@/lib/needs-review/review';
import { sendSms, settleAbandonedSms } from '@/lib/sms/send';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { loadPublicShopTx } from './public-shop';
import { getThemeEditor } from './shop-theme';

process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
const ORIGIN = new URL(process.env.APP_URL).origin;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let ip = 0, line = 0;
const post = (body: unknown) => new Request(`${ORIGIN}/s/x`, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}` },
});
const at = (handle: string) => ({ params: Promise.resolve({ handle }) });

describe.skipIf(!fixtureDatabaseUrls())('buyers\' codes by SMS (v2.3-c, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture, template: string, theirs: string, variant: string;
  const run = String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  const newPhone = () => `9198${run}${String(line++).padStart(2, '0')}`;
  const handle = `sms-${randomUUID().slice(0, 8)}`;
  /** The SMS sent last: its number and its code. */
  const sent = () => {
    const form = new URLSearchParams(String((h.safeFetch.mock.calls.at(-1)![1] as { body: string }).body));
    return { to: form.get('To'), text: form.get('Body'), from: form.get('From'), code: /\d{6}/.exec(form.get('Body') ?? '')![0] };
  };
  const checkout = (phone: string) => otpStart(post({ phone: `+${phone}`, cart: [{ variantId: variant, qty: 1 }] }), at(handle));
  const ordering = async () => (await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => loadPublicShopTx(tx, a.accountId), getWorkerPrisma()))!.ordering;
  const signIn = (phone: string) => signInStart(post({ phone: `+${phone}` }), at(handle));
  const smsTemplate = async (t: TenantFixture, extra: { is_code?: boolean; tested?: boolean; variables?: unknown[] } = {}) => {
    const [sender] = await q<{ id: string }>(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,'service') RETURNING id`, [t.accountId, `H${randomUUID().replace(/-/g, '').slice(0, 7)}`]);
    const [row] = await q<{ id: string }>(`INSERT INTO sms_templates(account_id,sender_id,name,body,variables,dlt_template_id,category,is_code,tested_at)
      VALUES($1,$2,$3,'Your code is {#numeric#}. Shop',$4::jsonb,$5,'service_implicit',$6,CASE WHEN $7 THEN now() END) RETURNING id`,
    [t.accountId, sender.id, `Code ${randomUUID().slice(0, 8)}`, JSON.stringify(extra.variables ?? [{ name: 'code', tag: 'numeric' }]), `11071${String(Date.now()).slice(-8)}${String(line++).padStart(6, '0')}`,
      extra.is_code ?? true, extra.tested ?? true]);
    return row.id;
  };
  const view = async () => (await callRoute(siteGet, await signedRequest(a.users.agent, 'GET', '/api/commerce/store-site'))).json();
  const site = async () => (await view()).site as Record<string, unknown>;
  const save = async (role: FixtureRole, change: Record<string, unknown>) => {
    const now = await site();
    const request = await signedRequest(a.users[role], 'PUT', '/api/commerce/store-site',
      { expectedVersion: now.version, handle, published: true, whatsappConfigId: null, whatsappPhone: null, otpTemplateId: null, ...change });
    return callRoute(sitePut, request);
  };

  /** Saves (or with null removes) a WhatsApp number and its code template on shop A. */
  const whatsApp = async (status: string | null = 'APPROVED') => {
    await q('UPDATE shop_storefronts SET whatsapp_config_id=NULL, otp_template_id=NULL WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM message_templates WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [a.accountId]);
    if (!status) return;
    const number = randomUUID(), code = randomUUID(), owner = a.users.owner.userId;
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'waba-sms',$5,'connected',true)`,
      [number, a.accountId, owner, `pn-${number.slice(0, 8)}`, encrypt('token-test')]);
    await q(`INSERT INTO message_templates(id,account_id,user_id,name,language,category,status,body_text,template_kind,waba_id)
      VALUES($1,$2,$3,'shop_code','en_US','Authentication',$4,'{{1}} is your code','authentication','waba-sms')`, [code, a.accountId, owner, status]);
    await q('UPDATE shop_storefronts SET whatsapp_config_id=$2, otp_template_id=$3 WHERE account_id=$1', [a.accountId, number, code]);
  };
  const connection = (status: string) => q('UPDATE sms_connections SET status=$2 WHERE account_id=$1', [a.accountId, status]);
  const dailyLimit = (limit: number) => q('UPDATE sms_connections SET daily_limit=$2 WHERE account_id=$1', [a.accountId, limit]);
  const checklistDone = async () => (await view()).checklist.find((item: { key: string }) => item.key === 'ordering').done as boolean;
  const refusedBySms = async () => ({ ok: true, status: 400, body: JSON.stringify({ RestException: { Status: 400, Code: 34001, Message: 'no' } }) });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v23cshop' }); ({ a, b } = pair);
    for (const t of [a, b]) await q(`INSERT INTO sms_connections(account_id,provider,account_sid,region,credentials_enc,dlt_entity_id,status)
      VALUES($1,'exotel','acme1','in',$2,'1234567890123','active')`, [t.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]);
    template = await smsTemplate(a); theirs = await smsTemplate(b);
    await q(`INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)
      ON CONFLICT(account_id) DO UPDATE SET currency='INR', default_tax_rate_bps=1800, checkout_enabled=true`, [a.accountId]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template,otp_sms_template_id) VALUES($1,$2,true,'wellness',$3)", [a.accountId, handle, template]);
    const product = randomUUID(); variant = randomUUID();
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Brahmi oil','published',now())", [product, a.accountId]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'BRA-1',25000)", [variant, a.accountId, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,5)', [a.accountId, variant]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('SMS_ENABLED', 'true'); vi.stubEnv('SHOP_SMS_CODE_ENABLED', 'true');
    h.whatsapp.mockReset().mockResolvedValue({ messageId: 'wamid.x' });
    h.safeFetch.mockReset().mockImplementation(async () => ({ ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: `sid${randomUUID()}`, Status: 'queued' } }) }));
    await q('UPDATE shop_storefronts SET otp_sms_template_id=$2 WHERE account_id=$1', [a.accountId, template]);
    await q('UPDATE sms_templates SET archived_at=NULL, tested_at=now() WHERE id=$1', [template]);
    for (const table of ['sms_messages', 'outbound_intents']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [a.accountId]);
    await connection('active');
    await dailyLimit(1000);
    await whatsApp(null);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('sends a checkout code and a sign-in code by SMS, once each, and keeps no number, code or text', async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    expect(await ordering()).toEqual({ otp: true, whatsapp: false, otpBySms: true });
    const codes: string[] = [], phones: string[] = [], ids: string[] = [];
    for (const [start, verify] of [[checkout, otpVerify], [signIn, signInVerify]] as const) {
      const phone = newPhone();
      const response = await start(phone);
      expect(response.status).toBe(200);
      const answer = await response.json();
      expect(answer).toEqual({ challengeId: expect.any(String), expiresAt: expect.any(String), bySms: true });
      const sms = sent();
      expect(sms.to!.endsWith(phone.slice(2))).toBe(true);
      expect((await verify(post({ challengeId: answer.challengeId, code: sms.code }), at(handle))).status).toBe(200);
      codes.push(sms.code); phones.push(phone); ids.push(answer.challengeId);
    }
    expect(h.safeFetch).toHaveBeenCalledTimes(2);
    expect(h.whatsapp).not.toHaveBeenCalled();
    const rows = await q("SELECT * FROM sms_messages WHERE account_id=$1 AND source='shop_code' ORDER BY created_at", [a.accountId]);
    expect(rows.map((r) => [r.source_ref, r.intent_key, r.status, r.contact_id, r.body])).toEqual(ids.map((id) => [id, `shop-otp:${id}`, 'accepted', null, null]));
    const intents = await q("SELECT * FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%shop-otp:%'", [a.accountId]);
    expect(intents).toHaveLength(2);
    const kept = JSON.stringify([rows, intents, logs.flatMap((log) => log.mock.calls)]);
    for (const secret of [...codes, ...phones.map((p) => p.slice(2)), 'exotelkey12345', 'exoteltoken12345']) expect(kept).not.toContain(secret);
  });

  it('an unclear answer is said as such and never sent again; a refusal is send_failed', async () => {
    h.safeFetch.mockImplementation(async () => ({ ok: false, error: 'timeout' }));
    const unclear = await checkout(newPhone());
    expect((await unclear.json()).code).toBe('send_uncertain');
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    h.safeFetch.mockImplementation(async () => ({ ok: true, status: 400, body: JSON.stringify({ RestException: { Status: 400, Code: 34001, Message: 'no' } }) }));
    expect((await (await checkout(newPhone())).json()).code).toBe('send_failed');
    expect(h.safeFetch).toHaveBeenCalledTimes(2);
  });

  it('sends nothing with an archived or changed template, for a number outside India, or with a refused key', async () => {
    const challenges = async () => (await q('SELECT 1 FROM shop_otp_challenges WHERE account_id=$1', [a.accountId])).length;
    const before = await challenges();
    await q('UPDATE sms_templates SET archived_at=now() WHERE id=$1', [template]);
    expect((await (await checkout(newPhone())).json()).code).toBe('otp_unavailable');
    await q('UPDATE sms_templates SET archived_at=NULL, tested_at=NULL WHERE id=$1', [template]);
    expect((await (await checkout(newPhone())).json()).code).toBe('otp_unavailable');
    await q('UPDATE sms_templates SET tested_at=now() WHERE id=$1', [template]);
    for (const start of [checkout, signIn]) {
      const abroad = await start(`4479${run}${String(line++).padStart(2, '0')}`);
      expect(abroad.status).toBe(400);
      expect(await abroad.json()).toMatchObject({ code: 'invalid', field: 'phone' });
    }
    expect(await challenges()).toBe(before);
    await connection('key_invalid');
    expect((await (await checkout(newPhone())).json()).code).toBe('otp_unavailable');
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(h.whatsapp).not.toHaveBeenCalled();
  });

  it('codes and the other SMS of the workspace have daily limits of their own, and codes one for the hour', async () => {
    await dailyLimit(20);
    const got: number[] = [];
    for (let i = 0; i < 12; i += 1) got.push((await signIn(newPhone())).status);
    // Ten in an hour at the least; twenty a day, the workspace's own limit.
    expect(got.filter((status) => status === 200)).toHaveLength(10);
    await q("UPDATE sms_messages SET dispatched_at=now()-interval '61 minutes' WHERE account_id=$1 AND dispatched_at IS NOT NULL", [a.accountId]);
    expect((await signIn(newPhone())).status).toBe(200);
    // Whatever the codes used up, a service SMS still goes.
    vi.stubEnv('SHOP_SMS_CODE_DAILY_LIMIT', '1');
    expect((await (await checkout(newPhone())).json()).code).toBe('otp_unavailable');
    const service = await smsTemplate(a, { is_code: false });
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    const other = async () => {
      const [m] = await q<{ id: string }>("INSERT INTO sms_messages(account_id,template_id,source,intent_key) VALUES($1,$2,'store_rule',$3) RETURNING id", [a.accountId, service, `test:${randomUUID()}`]);
      return sendSms({ accountId: a.accountId, messageId: m.id, to: '919876500001', values: { code: '12' }, customerValues: [] }, { attempts: 1, maxAttempts: 1 });
    };
    await dailyLimit(1);
    expect(await other()).toBe('accepted');
    expect(await other()).toBe('skipped');
    // And the other way round: the other SMS are at their limit, a code still goes.
    vi.stubEnv('SHOP_SMS_CODE_DAILY_LIMIT', '');
    await q("DELETE FROM sms_messages WHERE account_id=$1 AND source='shop_code'", [a.accountId]);
    expect((await signIn(newPhone())).status).toBe(200);
  });

  it('one number gets ten codes a day from one shop, by SMS and on WhatsApp together; a refused try counts for nothing', async () => {
    await whatsApp();
    const phone = newPhone(), quarter = () => q('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`shop_otp_start_phone:${a.accountId}:+${phone}`)]);
    let went = 0;
    for (let i = 0; i < 16; i += 1) {
      if (i === 6) await q('UPDATE shop_storefronts SET otp_sms_template_id=NULL WHERE account_id=$1', [a.accountId]);
      if (i % 3 === 0) await quarter();
      if ((await signIn(phone)).status === 200) went += 1;
    }
    expect(went).toBe(10);
    expect([h.safeFetch.mock.calls.length, h.whatsapp.mock.calls.length]).toEqual([6, 4]);
    await quarter();
    const last = await signIn(phone);
    expect([last.status, await last.json()]).toEqual([429, { code: 'otp_day_limit' }]);
    expect(await q('SELECT 1 FROM auth_rate_limits WHERE key=$1', [hashToken(`shop_otp_start_phone:${a.accountId}:+${phone}`)])).toEqual([]);
  });

  it('a try that the shop\'s own budget refuses gives the number its tries back; one that reached the provider does not', async () => {
    const used = async (phone: string) => (await Promise.all(['shop_otp_start_phone', 'shop_otp_start_phone_day'].map((action) =>
      q<{ attempts: number }>('SELECT attempts FROM auth_rate_limits WHERE key=$1', [hashToken(`${action}:${a.accountId}:+${phone}`)])))).map(([row]) => row?.attempts);
    vi.stubEnv('SHOP_SMS_CODE_DAILY_LIMIT', '1');
    const first = newPhone(), phone = newPhone();
    expect((await signIn(first)).status).toBe(200);
    for (let i = 0; i < 12; i += 1) expect((await (await signIn(phone)).json()).code).toBe('otp_unavailable');
    expect([await used(first), await used(phone)]).toEqual([[1, 1], [0, 0]]);
    await q('DELETE FROM sms_messages WHERE account_id=$1', [a.accountId]); // the next day
    expect((await signIn(phone)).status).toBe(200);
    expect(await used(phone)).toEqual([1, 1]);
    vi.stubEnv('SHOP_SMS_CODE_DAILY_LIMIT', '');
    // Refused by the provider, or unclear: counted.
    h.safeFetch.mockImplementation(refusedBySms);
    expect((await (await signIn(phone)).json()).code).toBe('send_failed');
    h.safeFetch.mockRejectedValue(new Error('socket hang up'));
    expect((await (await signIn(phone)).json()).code).toBe('send_uncertain');
    expect(await used(phone)).toEqual([3, 3]);
  });

  it('the sweep of old counters never waits for a try that holds several', async () => {
    const id = randomUUID(), [first, held, last] = ['a', 'm', 'b'].map((action) => hashToken(`${action}:${id}`));
    for (const key of [last, first]) await q("INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,4,now()-interval '1 minute')", [key]);
    await q("INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,1,now()+interval '1 hour')", [held]);
    const blocker = await fixtureOwnerPool().connect();
    let take: Promise<unknown> = Promise.resolve(), swept = false;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM auth_rate_limits WHERE key=$1 FOR UPDATE', [held]);
      take = takeAuthRateLimits([['a', id, 5, 900], ['m', id, 50, 900], ['b', id, 5, 900]]).catch((error: Error) => error.message);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const sweep = runDataRetentionSweep().then(() => { swept = true; });
      await Promise.race([sweep, new Promise((resolve) => setTimeout(resolve, 20_000))]);
      expect(swept).toBe(true);
      await blocker.query('COMMIT');
      expect(await take).toBeNull();
      await sweep;
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await take;
      await q('DELETE FROM auth_rate_limits WHERE key=ANY($1)', [[first, held, last]]);
    }
  }, 60_000);

  it('a code that surely did not go by SMS goes on WhatsApp under the same send key, and says so', async () => {
    await whatsApp();
    expect(await ordering()).toEqual({ otp: true, whatsapp: false, otpBySms: true, otpByBoth: true });
    const both = async (start: typeof checkout, phone = newPhone()) => {
      const response = await start(phone), answer = await response.json();
      expect(response.status).toBe(200);
      expect(answer).toEqual({ challengeId: expect.any(String), expiresAt: expect.any(String) });
      const message = h.whatsapp.mock.lastCall![0] as { to: string; messageParams: { authCode: string } };
      expect(message.to).toBe(phone);
      return { id: answer.challengeId as string, code: message.messageParams.authCode };
    };
    // Refused by the provider.
    h.safeFetch.mockImplementation(refusedBySms);
    const { id, code } = await both(checkout);
    expect(sent().code).toBe(code);
    expect((await otpVerify(post({ challengeId: id, code }), at(handle))).status).toBe(200);
    expect(await q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key=$2', [a.accountId, `${a.accountId}:shop-otp:${id}`])).toEqual([{ status: 'accepted' }]);
    expect(await q('SELECT status FROM sms_messages WHERE account_id=$1 AND source_ref=$2', [a.accountId, id])).toEqual([{ status: 'failed' }]);
    // Over the codes' own limit, a number outside India, a refused key: no SMS is tried.
    h.safeFetch.mockClear();
    vi.stubEnv('SHOP_SMS_CODE_DAILY_LIMIT', '1');
    await q("INSERT INTO sms_messages(account_id,template_id,source,intent_key,status,dispatched_at) VALUES($1,$2,'shop_code',$3,'accepted',now())", [a.accountId, template, `test:${randomUUID()}`]);
    await both(signIn);
    await both(checkout, `4479${run}${String(line++).padStart(2, '0')}`);
    await connection('key_invalid');
    await both(signIn);
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await ordering()).toEqual({ otp: true, whatsapp: false });
  });

  it('after an unclear SMS nothing goes on WhatsApp, and Needs review does not fill up with codes', async () => {
    await whatsApp();
    h.safeFetch.mockImplementation(async () => ({ ok: false, error: 'timeout' }));
    expect((await (await signIn(newPhone())).json()).code).toBe('send_uncertain');
    expect(h.whatsapp).not.toHaveBeenCalled();
    // Refused as an SMS, then unclear on WhatsApp.
    h.safeFetch.mockImplementation(refusedBySms);
    h.whatsapp.mockRejectedValue(new Error('timeout'));
    expect((await (await signIn(newPhone())).json()).code).toBe('send_uncertain');
    h.whatsapp.mockRejectedValue(new MetaApiError('no', { httpStatus: 400 }));
    expect((await (await signIn(newPhone())).json()).code).toBe('send_failed');
    const open = async () => (await listNeedsReview({ accountId: a.accountId, role: 'owner', userId: a.users.owner.userId } as never)).total;
    expect(await open()).toBe(0);
    // Also after the retention sweep.
    await q("UPDATE sms_messages SET created_at=now()-interval '3 years' WHERE account_id=$1", [a.accountId]);
    await runDataRetentionSweep();
    expect(await q('SELECT status FROM sms_messages WHERE account_id=$1 ORDER BY status', [a.accountId])).toEqual([{ status: 'failed' }, { status: 'unclear' }]);
    expect(await open()).toBe(0);
    // A code on WhatsApp alone is listed as before.
    await q('UPDATE shop_storefronts SET otp_sms_template_id=NULL WHERE account_id=$1', [a.accountId]);
    h.whatsapp.mockRejectedValue(new Error('timeout'));
    expect((await (await signIn(newPhone())).json()).code).toBe('send_uncertain');
    expect(await open()).toBe(1);
  });

  it('a shop that cannot send a code does not offer it, and its setup step is open again', async () => {
    expect(await checklistDone()).toBe(true);
    for (const stop of [() => connection('key_invalid'), () => q('UPDATE sms_templates SET tested_at=NULL WHERE id=$1', [template])]) {
      await stop();
      for (const state of [null, 'PAUSED']) {
        await whatsApp(state);
        expect(await ordering()).toEqual({ otp: false, whatsapp: false });
        expect(await checklistDone()).toBe(false);
      }
      await whatsApp();
      expect(await ordering()).toEqual({ otp: true, whatsapp: false });
      expect(await checklistDone()).toBe(true);
      await connection('active');
    }
  });

  it('the list of templates always has the chosen one, and the builder\'s preview knows how codes go', async () => {
    await q("UPDATE sms_templates SET name='zzz last' WHERE id=$1", [template]);
    await q(`INSERT INTO sms_templates(account_id,sender_id,name,body,variables,dlt_template_id,category,is_code,tested_at)
      SELECT t.account_id, t.sender_id, 'many ' || n, t.body, t.variables, '1107199' || lpad(n::text, 12, '0'), t.category, true, now() FROM sms_templates t, generate_series(1,105) n WHERE t.id=$1`, [template]);
    try {
      const list = (await view()).otpSmsTemplates as { id: string }[];
      expect([list.length, list.at(-1)!.id]).toEqual([100, template]);
    } finally { await q("DELETE FROM sms_templates WHERE account_id=$1 AND name LIKE 'many %'", [a.accountId]); }
    const preview = async () => {
      const { otp, otpBySms, otpByBoth } = (await getThemeEditor({ accountId: a.accountId, userId: a.users.agent.userId, role: 'agent' })).preview;
      return [otp, otpBySms, otpByBoth];
    };
    expect(await preview()).toEqual([true, true, undefined]);
    await whatsApp();
    expect(await preview()).toEqual([true, true, true]);
    await connection('key_invalid');
    expect(await preview()).toEqual([true, undefined, undefined]);
  });

  it('a crash between the log row and the send: nothing is sent later, and the row ends as failed', async () => {
    const [m] = await q<{ id: string }>("INSERT INTO sms_messages(account_id,template_id,source,source_ref,intent_key,updated_at) VALUES($1,$2,'shop_code',gen_random_uuid(),$3,now()-interval '2 hours') RETURNING id",
      [a.accountId, template, `shop-otp:${randomUUID()}`]);
    await settleAbandonedSms(a.accountId);
    expect(await q('SELECT status,reason_code FROM sms_messages WHERE id=$1', [m.id])).toEqual([{ status: 'failed', reason_code: 'internal_error' }]);
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it('the first save of a shop can already choose the SMS template', async () => {
    const now = await (await callRoute(siteGet, await signedRequest(b.users.admin, 'GET', '/api/commerce/store-site'))).json();
    const request = await signedRequest(b.users.admin, 'PUT', '/api/commerce/store-site', { expectedVersion: now.site.version, handle: `first-${randomUUID().slice(0, 8)}`, published: false,
      whatsappConfigId: null, whatsappPhone: null, otpTemplateId: null, otpSmsTemplateId: theirs });
    expect((await callRoute(sitePut, request)).status).toBe(200);
  });

  it('with the switch off the saved template is ignored, hidden and cannot be chosen', async () => {
    vi.stubEnv('SHOP_SMS_CODE_ENABLED', 'TRUE');
    expect(await ordering()).toEqual({ otp: false, whatsapp: false });
    expect((await (await checkout(newPhone())).json()).code).toBe('otp_unavailable');
    const shown = await view();
    expect(shown.site).not.toHaveProperty('otpSmsTemplateId');
    expect(shown).not.toHaveProperty('otpSmsTemplates');
    await q('UPDATE shop_storefronts SET otp_sms_template_id=NULL WHERE account_id=$1', [a.accountId]);
    expect((await save('admin', { otpSmsTemplateId: template })).status).toBe(400);
    vi.stubEnv('SHOP_SMS_CODE_ENABLED', 'true'); vi.stubEnv('SMS_ENABLED', 'false');
    expect((await save('admin', { otpSmsTemplateId: template })).status).toBe(400);
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it('settings: only a tested code template of the own workspace; left out is unchanged, null clears it; admins only', async () => {
    const plain = await smsTemplate(a, { is_code: false }), untested = await smsTemplate(a, { tested: false });
    const two = await smsTemplate(a, { variables: [{ name: 'x', tag: 'numeric' }, { name: 'y', tag: 'numeric' }] }).catch(() => null);
    expect((await view()).otpSmsTemplates.map((t: { id: string }) => t.id)).toEqual([template]);
    expect((await save('admin', { otpSmsTemplateId: null })).status).toBe(200);
    expect((await site()).otpSmsTemplateId).toBeNull();
    for (const id of [theirs, plain, untested, ...(two ? [two] : []), randomUUID(), 'x']) {
      const refused = await save('admin', { otpSmsTemplateId: id });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: 'invalid', field: 'otpSmsTemplateId' });
    }
    expect((await save('agent', { otpSmsTemplateId: template })).status).toBe(403);
    const saved = await (await save('admin', { otpSmsTemplateId: template })).json();
    expect(saved.site.otpSmsTemplateId).toBe(template);
    expect(saved.checklist.find((item: { key: string }) => item.key === 'ordering')).toMatchObject({ done: true });
    // Archived later, and left out: other settings still save, and it stays chosen.
    await q('UPDATE sms_templates SET archived_at=now() WHERE id=$1', [template]);
    expect((await save('admin', {})).status).toBe(200);
    expect((await site()).otpSmsTemplateId).toBe(template);
  });
});
