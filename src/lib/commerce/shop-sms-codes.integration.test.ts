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
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { loadPublicShopTx } from './public-shop';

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
    await q("UPDATE sms_connections SET status='key_invalid' WHERE account_id=$1", [a.accountId]);
    expect((await (await checkout(newPhone())).json()).code).toBe('otp_unavailable');
    await q("UPDATE sms_connections SET status='active' WHERE account_id=$1", [a.accountId]);
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(h.whatsapp).not.toHaveBeenCalled();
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
