// v2.3-b on a real PostgreSQL: a store rule that sends its notice by SMS instead of WhatsApp. Exotel and Meta are stand-ins; nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), whatsapp: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/automations/meta-send', () => ({ engineSendTemplate: h.whatsapp }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { PUT as SAVE } from '@/app/api/integrations/commerce-rules/route';
import { appOrigin } from '@/lib/auth/csrf';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { saveShopifyRule } from '@/lib/integrations/shopify/rules';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { handleCommerceEventJob, recordCommerceEvent, type CommerceEventName } from './event-rules';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
type Answer = { ok: true; status: number; body: string } | { ok: false; error: string };
const answer = (status: number, body: unknown): Answer => ({ ok: true, status, body: JSON.stringify(body) });
const took = () => answer(200, { SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } });
const NOON = '2027-04-13T12:00:00+05:30', NIGHT = '2027-04-13T23:00:00+05:30', NEXT_NOON = '2027-04-14T12:00:00+05:30';

describe.skipIf(!fixtureDatabaseUrls())('store rules by SMS (v2.3-b, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, numbers = 0;
  let sent: { to: string; text: string }[] = [], reply: () => Answer = took;

  const template = async (t: TenantFixture, extra: Record<string, unknown> = {}): Promise<string> => {
    const category = (extra.category as string) ?? 'service_implicit';
    const [sender] = await q<{ id: string }>(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,$3) RETURNING id`,
      [t.accountId, `S${randomUUID().slice(0, 8)}`, category === 'promotional' ? 'promotional' : 'service']);
    const all = { account_id: t.accountId, name: `Order ${randomUUID().slice(0, 8)}`, body: 'Hi {#alphanumeric#}, order {#numeric#} is on its way', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }, { name: 'no', tag: 'numeric' }]),
      dlt_template_id: `11071600000${String(10_000 + numbers++)}`, category, sender_id: sender.id, tested_at: new Date(), ...extra };
    return (await q<{ id: string }>(`INSERT INTO sms_templates(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  };
  const promo = () => template(a, { category: 'promotional', body: 'Your cart waits, {#alphanumeric#}. Stop: {#url#}', url_host: new URL(appOrigin()).hostname,
    variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }]) });
  const save = async (body: Record<string, unknown>, role: FixtureRole = 'admin', t = a) => {
    const response = await callRoute(SAVE as never, await signedRequest(t.users[role], 'PUT', '/api/integrations/commerce-rules', { source: 'woocommerce', event: 'order_created', enabled: true, delayMinutes: 0, ...body })) as Response;
    return { status: response.status, body: await response.json() as { code?: string; rule?: Record<string, unknown> } };
  };
  const MAP = { '1': 'customer_name', '2': 'order_number' };
  /** A recorded event of a customer the workspace knows; `null` contact columns make the store create them. */
  const event = async (name: CommerceEventName = 'order_created', contact: Record<string, unknown> | null = {}, payload: Record<string, unknown> = { order_number: '1042' }) => {
    const phone = `9198765${String(10_000 + numbers++)}`;
    if (contact) {
      const all = { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Asha', phone, ...contact };
      await q(`INSERT INTO contacts(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(all));
    }
    const made = await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => recordCommerceEvent(tx, {
      accountId: a.accountId, source: 'woocommerce', event: name, dedupeKey: `woo:${randomUUID()}`, externalId: randomUUID(), phone: `+${phone}`, name: 'Asha', marketingConsent: true, payload,
    }), getWorkerPrisma());
    return { id: made.eventId, status: made.status, reason: made.reason, phone };
  };
  const run = async (id: string, clock = NOON, payload: Record<string, unknown> = {}) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(clock) });
    try { return await handleCommerceEventJob(a.accountId, { eventId: id, ...payload }, randomUUID()); } finally { vi.useRealTimers(); }
  };
  const row = async (id: string) => (await q('SELECT status, reason FROM commerce_events WHERE id=$1', [id]))[0];
  const messages = (id: string) => q<{ status: string; source: string }>('SELECT status, source FROM sms_messages WHERE source_ref=$1', [id]);
  const jobs = (id: string) => q<{ payload: Record<string, unknown>; run_at: Date; lane_key: string | null }>("SELECT payload, run_at, lane_key FROM jobs WHERE type='commerce.event_send' AND payload->>'eventId'=$1 ORDER BY created_at, run_at", [id]);

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23bs' }));
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('SMS_ENABLED', 'true');
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    vi.stubEnv('WOOCOMMERCE_CART_ENABLED', 'true');
    vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sent = []; reply = took;
    h.whatsapp.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.x' });
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const form = new URLSearchParams(init.body);
      sent.push({ to: form.get('To')!.slice(1), text: form.get('Body')! });
      return reply();
    });
    const both = [[a.accountId, b.accountId]];
    for (const table of ['commerce_events', 'commerce_event_rules', 'sms_messages', 'outbound_intents', 'send_guard_ledger', 'sms_templates', 'sms_senders', 'sms_connections', 'contacts'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, both);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', both);
    await q('DELETE FROM auth_rate_limits');
    await q("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel',$2,'acme1','in','1234567890123')",
      [a.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('sends the notice once by SMS and never by WhatsApp, without a chat, also when the job runs again', async () => {
    expect(await save({ smsTemplateId: await template(a), variableMap: MAP })).toMatchObject({ status: 200 });
    const e = await event();
    await run(e.id);
    await run(e.id);
    expect(sent).toEqual([{ to: e.phone, text: 'Hi Asha, order 1042 is on its way' }]);
    expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
    // The worker died before the event was marked: the SMS row decides, nothing goes out again.
    await q("UPDATE commerce_events SET status='scheduled' WHERE id=$1", [e.id]);
    await run(e.id);
    expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
    expect(sent).toHaveLength(1);
    expect(await messages(e.id)).toEqual([{ status: 'accepted', source: 'store_rule' }]);
    expect(await q('SELECT 1 FROM conversations WHERE account_id=$1', [a.accountId])).toEqual([]);
    expect(h.whatsapp).not.toHaveBeenCalled();
  });

  it('a WhatsApp rule sends no SMS', async () => {
    await q("INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES($1,$2,'order_ok','Hi','APPROVED','Utility','en') ON CONFLICT DO NOTHING", [a.accountId, a.users.owner.userId]);
    await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) SELECT $1,$2,$3,'waba-sms',$4,'connected',true
      WHERE NOT EXISTS (SELECT 1 FROM whatsapp_config WHERE account_id=$1)`, [a.accountId, a.users.owner.userId, `pn-${a.accountId.slice(0, 8)}`, encrypt('token-test')]);
    expect(await save({ templateName: 'order_ok', templateLanguage: 'en' })).toMatchObject({ status: 200, body: { rule: { sms_template_id: null, template_name: 'order_ok' } } });
    const e = await event();
    await run(e.id);
    expect(h.whatsapp).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    expect((await jobs(e.id))[0].lane_key).toBeNull();
    expect(await messages(e.id)).toEqual([]);
  });

  it('a promotional SMS needs both consents, waits for its hours in its own lane, and an order made meanwhile stops it', async () => {
    expect(await save({ event: 'checkout_abandoned', delayMinutes: 30, smsTemplateId: await promo(), variableMap: { '1': 'customer_name', '2': 'stop_link' } })).toMatchObject({ status: 200 });
    await q(`UPDATE commerce_event_rules SET followups='[{"template_name":"cart_2","template_language":"en","delay_minutes":60,"variable_map":{}}]' WHERE account_id=$1`, [a.accountId]);
    const yes = { sms_opted_in_at: new Date('2027-01-01') };
    const no = await event('checkout_abandoned');
    await run(no.id);
    expect(await row(no.id)).toEqual({ status: 'skipped', reason: 'no_marketing_consent' });

    const e = await event('checkout_abandoned', yes, { checkout_token: 'tok-1' });
    await run(e.id, NIGHT);
    expect(await row(e.id)).toEqual({ status: 'scheduled', reason: null });
    expect(await messages(e.id)).toEqual([]);
    const again = (await jobs(e.id)).at(-1)!;
    expect((await jobs(e.id)).map((j) => j.lane_key)).toEqual([`sms:promo:${a.accountId}`, `sms:promo:${a.accountId}`]);
    expect(again.run_at.getTime()).toBeGreaterThanOrEqual(new Date('2027-04-14T10:00:00+05:30').getTime());
    await run(e.id, NEXT_NOON);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain(`${appOrigin()}/u/`);
    // Reminders 2 and 3 are WhatsApp only.
    expect(await q('SELECT 1 FROM commerce_event_followups WHERE event_id=$1', [e.id])).toEqual([]);

    const bought = await event('checkout_abandoned', yes, { checkout_token: 'tok-2' });
    await run(bought.id, NIGHT);
    await q("INSERT INTO commerce_events(account_id,source,event,dedupe_key,payload) VALUES($1,'woocommerce','order_paid',$2,'{\"checkout_token\":\"tok-2\"}')", [a.accountId, randomUUID()]);
    await run(bought.id, NEXT_NOON);
    expect(await row(bought.id)).toEqual({ status: 'skipped', reason: 'checkout_completed' });
    expect(sent).toHaveLength(1);
    expect(h.whatsapp).not.toHaveBeenCalled();
  });

  it('a refusal, an empty field and a number outside India are told apart, and nothing falls back to WhatsApp', async () => {
    await save({ smsTemplateId: await template(a), variableMap: MAP });
    const empty = await event('order_created', {}, {});
    await run(empty.id);
    expect(await row(empty.id)).toEqual({ status: 'failed', reason: 'sms_refused' });
    const abroad = await event();
    await q("UPDATE contacts SET phone='14165550123' WHERE account_id=$1 AND phone=$2", [a.accountId, abroad.phone]);
    await run(abroad.id);
    expect(await row(abroad.id)).toEqual({ status: 'skipped', reason: 'sms_no_phone' });
    expect(sent).toEqual([]);
    reply = () => answer(400, { RestException: { Code: 21211 } });
    const refused = await event();
    await run(refused.id);
    await run(refused.id);
    expect(await row(refused.id)).toEqual({ status: 'failed', reason: 'sms_refused' });
    expect(sent).toHaveLength(1);
    expect(h.whatsapp).not.toHaveBeenCalled();
  });

  it('after "too many calls" the event tries again, and gives up after five times', async () => {
    await save({ smsTemplateId: await template(a), variableMap: MAP });
    reply = () => answer(429, {});
    const e = await event();
    await run(e.id);
    expect(await row(e.id)).toEqual({ status: 'scheduled', reason: null });
    const next = (await jobs(e.id)).find((j) => j.payload.smsTries === 1)!;
    expect(next).toBeTruthy();
    const last = await event();
    await run(last.id, NOON, { smsTries: 4 });
    expect(await row(last.id)).toEqual({ status: 'failed', reason: 'sms_refused' });
    // The rule sends by WhatsApp by now: this event was an SMS, so it is not sent there.
    const moved = await event();
    await run(moved.id);
    await q('UPDATE commerce_event_rules SET sms_template_id=NULL WHERE account_id=$1', [a.accountId]);
    await run(moved.id);
    expect(await row(moved.id)).toEqual({ status: 'failed', reason: 'sms_refused' });
    expect(h.whatsapp).not.toHaveBeenCalled();
    await q('UPDATE commerce_event_rules SET sms_template_id=(SELECT id FROM sms_templates WHERE account_id=$1 LIMIT 1) WHERE account_id=$1', [a.accountId]);
    reply = took;
    await run(e.id, NOON, next.payload);
    expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
  });

  it('an unclear outcome is only sent again by an admin, once', async () => {
    await save({ smsTemplateId: await template(a), variableMap: MAP });
    reply = () => ({ ok: false, error: 'timeout' });
    const e = await event();
    await expect(run(e.id)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    await expect(run(e.id)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect(sent).toHaveLength(1);
    expect(await row(e.id)).toEqual({ status: 'scheduled', reason: 'outcome_unknown' });
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    const [item] = (await listNeedsReview(admin, { kind: 'store_event' })).items;
    await resolveNeedsReview(admin, item.id, 'send_again');
    reply = took;
    await run(e.id);
    await run(e.id);
    expect(sent).toHaveLength(2);
    expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
  });

  it('switched off: what waits stays waiting, no SMS rule can be made, and an existing one can be switched off', async () => {
    const id = await template(a);
    await save({ smsTemplateId: id, variableMap: MAP });
    const e = await event();
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', '');
    await run(e.id);
    expect(await row(e.id)).toEqual({ status: 'scheduled', reason: null });
    expect(sent).toEqual([]);
    expect(await save({ event: 'order_paid', smsTemplateId: id, variableMap: MAP })).toMatchObject({ status: 400, body: { code: 'sms_off' } });
    expect(await save({ smsTemplateId: id, variableMap: MAP, enabled: false })).toMatchObject({ status: 200 });
  });

  it('takes only a live, tested template of this workspace with every variable filled, from an admin', async () => {
    const good = await template(a), foreign = await template(b);
    for (const [body, code] of [
      [{ smsTemplateId: foreign, variableMap: MAP }, 'sms_template_invalid'], [{ smsTemplateId: randomUUID(), variableMap: MAP }, 'sms_template_invalid'], [{ smsTemplateId: 'x', variableMap: MAP }, 'sms_template_invalid'],
      [{ smsTemplateId: await template(a, { archived_at: new Date() }), variableMap: MAP }, 'sms_template_invalid'], [{ smsTemplateId: await template(a, { tested_at: null }), variableMap: MAP }, 'sms_template_invalid'],
      [{ smsTemplateId: await template(a, { is_code: true }), variableMap: MAP }, 'sms_template_invalid'], [{ smsTemplateId: good, variableMap: { '1': 'customer_name' } }, 'sms_variables_invalid'],
      [{ smsTemplateId: good, variableMap: { ...MAP, '2': 'stop_link' } }, 'sms_variables_invalid'],
    ] as const) expect(await save(body)).toMatchObject({ status: 400, body: { code } });
    expect((await save({ smsTemplateId: good, variableMap: MAP }, 'agent')).status).toBe(403);
    const shopify = (sms_template_id: string) => withTenant({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, (tx) =>
      saveShopifyRule(tx, a.accountId, { event: 'order_paid', enabled: true, template_name: '', sms_template_id, delay_minutes: 0, variable_map: MAP }));
    await expect(shopify(foreign)).rejects.toMatchObject({ code: 'sms_template_invalid' });
    expect(await shopify(good)).toMatchObject({ sms_template_id: good });
    expect(await q('SELECT source, event, sms_template_id FROM commerce_event_rules WHERE account_id=$1', [a.accountId])).toEqual([{ source: 'shopify', event: 'order_paid', sms_template_id: good }]);
  });
});
