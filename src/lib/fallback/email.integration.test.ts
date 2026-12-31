// v2.3-e on a real PostgreSQL: the backup email goes only when the SMS is certainly over without a delivery (or was not chosen), once, and only to a person who
// may get it. Exotel and the mail server are stand-ins; nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), mail: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('@/lib/commerce/email-send', async (original) => ({ ...(await original<typeof import('@/lib/commerce/email-send')>()), sendShopMail: h.mail }));

import { campaignFallbackView, draftFallback, parseCampaignFallback } from '@/lib/broadcasts/campaign-fallback';
import { getOrderFallbacks, parseOrderFallback, saveOrderFallback } from '@/lib/commerce/order-fallbacks';
import { unsubscribeByToken } from '@/lib/commerce/email-jobs';
import { unsubscribeToken, type ShopMail } from '@/lib/commerce/email-send';
import { EMAIL_LIMITS } from '@/lib/commerce/email-limits';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { addsFallbackWhileOff, flowFallbackIssues } from '@/lib/flows/fallback-step';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { JobHeldError } from '@/lib/jobs/queue';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { handleSmsReportJob } from '@/lib/sms/reports';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { armFallback } from './arm';
import { EMAIL_GAP_MS } from './email-queue';
import { FALLBACK_EMAIL_REASONS } from './flag';
import type { FallbackEmailStep, FallbackRule, FallbackSmsStep } from './rule';
import { handleFallbackRunJob } from './run';
import { sweepFallbacks } from './settle';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const answer = (status: number, body: unknown) => ({ ok: true, status, body: JSON.stringify(body) });
const took = () => answer(200, { SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } });
const refuse = () => answer(400, { RestException: { Status: 400, Message: 'no' } });
const TURN = { attempts: 1, maxAttempts: 5 }, CANNOT = 131026, YES = { sms_opted_in_at: new Date('2026-01-01') };

describe.skipIf(!fixtureDatabaseUrls())('backup email (v2.3-e, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, numbers = 0, sms: string, promo: string;
  let mails: ShopMail[] = [], sent = 0, reply: () => unknown = took;
  const insert = async (table: string, all: Record<string, unknown>) => (await q<{ id: string }>(
    `INSERT INTO ${table}(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  const smsStep = (template_id = sms): FallbackSmsStep => ({ channel: 'sms', template_id, values: { who: { type: 'field', value: 'name' } } });
  const emailStep = (extra: Partial<FallbackEmailStep> = {}): FallbackEmailStep => ({ channel: 'email', subject: 'News for {{who}}', text: 'Hi {{who}},\n<b>your order</b> is on its way', values: { who: { type: 'field', value: 'name' } }, ...extra });
  const both = (extra: Partial<FallbackRule> = {}): FallbackRule => ({ steps: [smsStep(), emailStep()], on_marketing_limit: false, marketing: false, ...extra });
  const only = (extra: Partial<FallbackRule> = {}): FallbackRule => both({ steps: [emailStep()], ...extra });
  const contact = async (extra: Record<string, unknown> = {}) => {
    const n = numbers++;
    const id = await insert('contacts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Asha', phone: `9198765${10_000 + n}`, email: `Asha${n}@Example.com`, ...extra });
    return { id, chat: await insert('conversations', { account_id: a.accountId, user_id: a.users.owner.userId, contact_id: id }) };
  };
  const report = (wamid: string, status: string, code?: number) => applyProviderStatus(a.accountId, { id: wamid, status, timestamp: String(Math.floor(Date.now() / 1000)), ...(code ? { errors: [{ code, title: 'refused' }] } : {}) });
  const campaign = (rule: FallbackRule, extra: Record<string, unknown> = {}) => insert('broadcasts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'C', template_name: rule.marketing ? 'offer' : 'promo',
    template_language: 'en_US', status: 'sent', channel: 'whatsapp', whatsapp_config_id: a.whatsappConfigId, fallback_rule: JSON.stringify(rule), ...extra });
  /** A person of a campaign whose WhatsApp message failed. They agreed to emails of the shop, unless `optIn` is false. */
  const failed = async (rule: FallbackRule = both(), options: { contact?: Record<string, unknown>; campaign?: Record<string, unknown>; broadcast?: string; code?: number; optIn?: boolean } = {}) => {
    const broadcast = options.broadcast ?? await campaign(rule, options.campaign), who = await contact(options.contact), wamid = `wamid.${randomUUID()}`;
    if (options.optIn !== false) await prefs(who.id);
    await insert('messages', { account_id: a.accountId, conversation_id: who.chat, sender_type: 'bot', content_type: 'template', message_id: wamid, status: 'sent', interactive_payload: JSON.stringify({ broadcast_id: broadcast }) });
    await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: broadcast, contact_id: who.id, status: 'sent', whatsapp_message_id: wamid });
    await report(wamid, 'failed', options.code ?? CANNOT);
    return { ...who, broadcast, wamid };
  };
  /** The same for a message about an order ("dispatched"): a service one, unless the rule says marketing. */
  const notice = async (rule: FallbackRule = only(), options: { contact?: Record<string, unknown>; buyerEmail?: string; who?: string } = {}) => {
    const who = await contact(options.contact), wamid = `wamid.${randomUUID()}`;
    const order = await insert('orders', { account_id: a.accountId, contact_id: who.id, buyer_email: options.buyerEmail ?? null, source: 'storefront', currency: 'INR', subtotal_minor: 100, shipping_minor: 0, tax_minor: 0, tax_inclusive: true, total_minor: 100, status: 'dispatched', priced_at: new Date() });
    await q("INSERT INTO order_message_fallbacks(account_id,kind,rule) VALUES($1,'dispatched','{}') ON CONFLICT DO NOTHING", [a.accountId]);
    await insert('messages', { account_id: a.accountId, conversation_id: who.chat, sender_type: 'bot', content_type: 'template', message_id: wamid, status: 'sent' });
    await armFallback({ accountId: a.accountId, kind: 'order_message', sourceKey: `order:${order}:dispatched`, sourceId: order, contactId: who.id, rule, values: { values: { who: 'Asha' }, stop_links: [], customer_values: [], email: { values: { who: options.who ?? 'Asha' }, customer_values: [] } } }, wamid);
    await report(wamid, 'failed', CANNOT);
    return { ...who, order, wamid };
  };
  const row = async (contactId: string) => (await q<{ id: string; state: string; stop_reason: string | null; values: unknown; sms: string | null; email: string | null; reason: string | null; sent_at: Date | null }>(
    `SELECT f.id, f.state, f.stop_reason, f."values" AS values, s.state AS sms, e.state AS email, e.reason_code AS reason, e.sent_at FROM message_fallbacks f LEFT JOIN message_fallback_steps s ON s.fallback_id=f.id AND s.channel='sms'
     LEFT JOIN message_fallback_steps e ON e.fallback_id=f.id AND e.channel='email' WHERE f.contact_id=$1`, [contactId]))[0];
  const jobs = (id: string) => q<{ id: string; payload: Record<string, unknown>; run_at: Date; lane_key: string; dedupe_key: string }>("SELECT id, payload, run_at, lane_key, dedupe_key FROM jobs WHERE type='fallback.run' AND payload->>'fallbackId'=$1 ORDER BY created_at, id", [id]);
  const work = async (contactId: string, step: 'sms' | 'email', turn = TURN) => {
    const job = (await jobs((await row(contactId)).id)).filter((j) => (j.payload.step === 'email') === (step === 'email')).at(-1);
    if (!job) throw new Error(`no ${step} job`);
    return withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, job.payload, turn), job.id);
  };
  const emailJobs = async (contactId: string) => (await jobs((await row(contactId)).id)).filter((j) => j.payload.step === 'email').length;
  const smsReport = async (contactId: string, state: string, provider?: string) => {
    const [m] = await q<{ id: string; connection_id: string; provider_message_id: string }>('SELECT id, connection_id, provider_message_id FROM sms_messages WHERE contact_id=$1', [contactId]);
    await handleSmsReportJob(a.accountId, { connectionId: m.connection_id, messageId: m.id, providerMessageId: provider ?? m.provider_message_id, state, providerCode: null, reason: null });
  };
  const prefs = (contactId: string, extra: Record<string, unknown> = { opted_in_at: new Date() }) => q(`INSERT INTO shop_email_prefs(account_id,contact_id,${Object.keys(extra).join(',')}) VALUES($1,$2,${Object.keys(extra).map((_, i) => `$${i + 3}`).join(',')}) ON CONFLICT (account_id,contact_id) DO UPDATE SET ${Object.keys(extra).map((k) => `${k}=EXCLUDED.${k}`).join(',')}`, [a.accountId, contactId, ...Object.values(extra)]);
  const atHour = async <T,>(hour: number, run: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)}T${String(hour).padStart(2, '0')}:00:00+05:30`) });
    try { return await run(); } finally { vi.useRealTimers(); }
  };
  const counts = async (broadcast: string) => (await withTenant(a.users.agent.context, (tx) => campaignFallbackView(tx, a.accountId, broadcast)))!;
  const undelivered = () => Object.assign(new Error('refused'), { code: 'EENVELOPE' });

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23e' }));
    for (const [name, category] of [['promo', 'Utility'], ['offer', 'Marketing']]) await insert('message_templates', { account_id: a.accountId, user_id: a.users.owner.userId, name, language: 'en_US', body_text: 'Hello', category, status: 'APPROVED' });
    for (const category of ['service_implicit', 'promotional']) {
      const sender = await insert('sms_senders', { account_id: a.accountId, header: `S${category[0]}ABCD`, '"use"': category === 'promotional' ? 'promotional' : 'service' });
      const id = await insert('sms_templates', { account_id: a.accountId, name: category, body: 'Hi {#alphanumeric#}, news', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }]), dlt_template_id: category === 'promotional' ? '1107160000099999' : '1107160000099998', category, sender_id: sender, tested_at: new Date() });
      if (category === 'promotional') promo = id; else sms = id;
    }
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({ APP_URL: 'https://app.test', SMTP_URL: 'smtp://mail.test', AUTH_EMAIL_FROM: 'Bodhinox <no-reply@app.test>', SMS_ENABLED: 'true', SMS_CAMPAIGNS_ENABLED: 'true', SEND_FALLBACK_ENABLED: 'true', SEND_FALLBACK_EMAIL_ENABLED: 'true' })) vi.stubEnv(name, value);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mails = []; sent = 0; reply = took;
    h.mail.mockReset(); h.mail.mockImplementation(async (mail: ShopMail) => { mails.push(mail); });
    h.safeFetch.mockReset(); h.safeFetch.mockImplementation(async () => { sent++; return reply(); });
    for (const table of ['message_fallbacks', 'order_message_fallbacks', 'sms_messages', 'outbound_intents', 'send_guard_ledger', 'send_guard_settings', 'sms_connections', 'shop_email_prefs', 'shop_marketing_settings', 'consent_settings']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [a.accountId]);
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
    await q("INSERT INTO shop_marketing_settings(account_id,sender_name,sender_address,reply_to) VALUES($1,'Asha Stores','1 MG Road, Pune','hello@shop.test')", [a.accountId]);
    await q("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel',$2,'acme1','in','1234567890123')", [a.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture(); await disconnectDatabases();
  }, 60_000);

  describe('when an email follows', () => {
    it('SMS accepted: nothing yet; its failed report, also twice, gives one email', async () => {
      const who = await failed();
      await work(who.id, 'sms');
      expect(await row(who.id)).toMatchObject({ state: 'running', sms: 'accepted', email: null });
      expect(await emailJobs(who.id)).toBe(0);
      await smsReport(who.id, 'failed'); await smsReport(who.id, 'failed');
      expect(await emailJobs(who.id)).toBe(1);
      expect(await counts(who.broadcast)).toMatchObject({ counts: { failed: 1, waiting: 0 }, email_counts: { waiting: 1, sent: 0 } });
      for (let i = 0; i < 3; i++) await work(who.id, 'email');
      await work(who.id, 'sms');
      expect(sent).toBe(1);
      expect(mails).toHaveLength(1);
      expect(mails[0]).toMatchObject({ to: expect.stringMatching(/^asha\d+@example\.com$/), subject: 'News for Asha', text: expect.stringMatching(/^Hi Asha,\n<b>your order<\/b> is on its way\n/), senderName: 'Asha Stores', replyTo: 'hello@shop.test' });
      expect(await row(who.id)).toMatchObject({ state: 'done', stop_reason: null, values: null, sms: 'failed', email: 'accepted', sent_at: expect.any(Date) });
      expect(await counts(who.broadcast)).toMatchObject({ counts: { failed: 1, sent: 0, not_sent: 0 }, email_counts: { waiting: 0, sent: 1, failed: 0, needs_review: 0, not_sent: 0 } });
    });

    it('a refusal of the SMS provider: one email', async () => {
      const who = await failed(); reply = refuse;
      await work(who.id, 'sms'); await work(who.id, 'email');
      expect(await row(who.id)).toMatchObject({ state: 'done', sms: 'failed', email: 'accepted' });
      expect(mails).toHaveLength(1);
    });

    it.each([['no Indian mobile number', { phone: '14155550123' }, false], ['no SMS consent', {}, true], ['opted out of SMS', { ...YES, sms_opted_out_at: new Date() }, true]])('SMS skipped, %s: one email', async (_name, extra, marketing) => {
      const who = await failed(both({ marketing, steps: [smsStep(marketing ? promo : sms), emailStep()] }), { contact: extra });
      await atHour(12, () => work(who.id, 'sms'));
      expect(await row(who.id)).toMatchObject({ state: 'running', sms: 'skipped', email: 'queued' });
      await work(who.id, 'email');
      expect(sent).toBe(0); expect(mails).toHaveLength(1);
      expect(await counts(who.broadcast)).toMatchObject({ counts: { not_sent: 1 }, email_counts: { sent: 1 } });
    });

    it('the day\'s SMS limit reached: one email', async () => {
      await q('UPDATE sms_connections SET daily_limit=1 WHERE account_id=$1', [a.accountId]);
      await insert('sms_messages', { account_id: a.accountId, template_id: sms, source: 'campaign', intent_key: `x:${randomUUID()}`, status: 'accepted', dispatched_at: new Date() });
      const who = await failed(); await work(who.id, 'sms'); await work(who.id, 'email');
      expect(mails).toHaveLength(1);
    });

    it('SMS not chosen: the first job is the email, two minutes later', async () => {
      const before = Date.now(), who = await failed(only());
      const [job, ...more] = await jobs((await row(who.id)).id);
      expect(more).toEqual([]); expect(job.payload.step).toBe('email'); expect(job.run_at.getTime()).toBeGreaterThanOrEqual(before + 119_000);
      expect(await counts(who.broadcast)).toMatchObject({ counts: { waiting: 0, not_sent: 0 }, email_counts: { waiting: 1 } });
      await work(who.id, 'email');
      expect(await row(who.id)).toMatchObject({ state: 'done', sms: null, email: 'accepted' });
      expect([sent, mails.length]).toEqual([0, 1]);
    });

    it('an order message keeps the values of its own', async () => {
      const who = await notice(both(), { who: 'Order {{who}} 9876543210' });
      reply = refuse; await work(who.id, 'sms'); await work(who.id, 'email');
      expect(mails[0].subject).toBe('News for Order {{who}} 9876543210');
      expect(mails[0]).not.toHaveProperty('unsubscribe');
    });

    it.each([
      ['key_invalid', "UPDATE sms_connections SET status='key_invalid' WHERE account_id=$1", null],
      ['not_connected', 'DELETE FROM sms_connections WHERE account_id=$1', null],
      ['not_in_plan', `INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"sms":false}','{}','test','t@example.invalid')`, 'DELETE FROM account_entitlement_overrides WHERE account_id=$1'],
      ['template_archived', "UPDATE sms_templates SET archived_at=now() WHERE account_id=$1 AND category='service_implicit'", 'UPDATE sms_templates SET archived_at=NULL WHERE account_id=$1'],
    ])('the workspace can send no SMS, %s: one email each, inside the campaign\'s maximum', async (reason, breaks, repairs) => {
      const first = await failed(both(), { campaign: { fallback_max: 2 } }), { broadcast } = first;
      const people = [first, await failed(both(), { broadcast }), await failed(both(), { broadcast })];
      await q(breaks, [a.accountId]);
      try {
        for (const { id } of people) await work(id, 'sms');
        for (const { id } of people.slice(0, 2)) await work(id, 'email');
      } finally { if (repairs) await q(repairs, [a.accountId]); }
      expect([sent, mails.length]).toEqual([0, 2]);
      expect((await q('SELECT status, reason_code FROM sms_messages WHERE contact_id=$1', [first.id]))[0]).toEqual({ status: 'skipped', reason_code: reason });
      expect(await row(first.id)).toMatchObject({ state: 'done', sms: 'skipped', email: 'accepted' });
      expect(await row(people[2].id)).toMatchObject({ state: 'stopped', stop_reason: 'limit_reached', email: null });
    });

    it('about an order: to the address the buyer gave for it; marketing to the contact\'s own; never to a blocked address', async () => {
      const other = await notice(only(), { buyerEmail: ' New@Y.com ' }), own = await notice(only(), { contact: { email: 'old@x.com' } });
      await work(other.id, 'email'); await work(own.id, 'email');
      expect(mails.map((m) => m.to)).toEqual(['new@y.com', 'old@x.com']);
      const promoted = await notice(only({ marketing: true }), { buyerEmail: 'new@y.com', contact: { email: 'mine@x.com' } }); await prefs(promoted.id);
      await work(promoted.id, 'email');
      expect(mails.at(-1)!.to).toBe('mine@x.com');
      // The address is on the order only.
      const kept = await q<{ t: string }>("SELECT to_jsonb(f)::text AS t FROM message_fallbacks f WHERE account_id=$1 UNION ALL SELECT to_jsonb(s)::text FROM message_fallback_steps s WHERE account_id=$1 UNION ALL SELECT to_jsonb(i)::text FROM outbound_intents i WHERE account_id=$1 UNION ALL SELECT to_jsonb(j)::text FROM jobs j WHERE tenant_id=$1 AND type='fallback.run'", [a.accountId]);
      expect(kept.map((k) => k.t).join()).not.toMatch(/new@y\.com/i);
      await contact({ email: 'NEW@y.com', blocked_at: new Date() });
      const blocked = await notice(only(), { buyerEmail: 'new@y.com' });
      await work(blocked.id, 'email');
      expect(mails).toHaveLength(3);
      expect(await row(blocked.id)).toMatchObject({ stop_reason: 'contact_blocked' });
    });
  });

  describe('when none follows', () => {
    it('SMS accepted without a report: ends after a day; delivered: at once', async () => {
      const who = await failed(), other = await failed();
      await work(who.id, 'sms'); await work(other.id, 'sms'); await smsReport(other.id, 'delivered');
      expect(await row(other.id)).toMatchObject({ state: 'done', sms: 'delivered', email: null });
      await sweepFallbacks(a.accountId);
      expect(await row(who.id)).toMatchObject({ state: 'running' });
      await q("UPDATE message_fallbacks SET expires_at=now() - interval '1 minute' WHERE contact_id=$1", [who.id]);
      await sweepFallbacks(a.accountId);
      expect(await row(who.id)).toMatchObject({ state: 'done', sms: 'accepted', email: null, values: null });
      await smsReport(who.id, 'failed');
      expect([await emailJobs(who.id), await emailJobs(other.id), mails.length]).toEqual([0, 0, 0]);
    });

    it('SMS unclear: needs review; sent again by hand and then refused: still none', async () => {
      const who = await failed(); reply = () => ({ ok: false, error: 'timeout' });
      await expect(work(who.id, 'sms')).rejects.toThrow(UncertainDispatchError);
      expect(await row(who.id)).toMatchObject({ state: 'running', sms: 'unclear', email: null });
      const [item] = (await listNeedsReview(a.users.owner.context)).items;
      await resolveNeedsReview({ ...a.users.owner.context, userId: a.users.owner.userId }, item.id, 'send_again');
      reply = refuse; await work(who.id, 'sms');
      expect(await row(who.id)).toMatchObject({ state: 'done', sms: 'failed', email: 'skipped', reason: 'earlier_unclear' });
      expect(await emailJobs(who.id)).toBe(0);
    });

    it.each([
      ['delivered_after_all', async (w: Awaited<ReturnType<typeof failed>>) => report(w.wamid, 'delivered')],
      ['person_replied', async (w: Awaited<ReturnType<typeof failed>>) => insert('messages', { account_id: a.accountId, conversation_id: w.chat, sender_type: 'customer', content_type: 'text', created_at: new Date(Date.now() + 1000) })],
      ['contact_blocked', async (w: Awaited<ReturnType<typeof failed>>) => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [w.id])],
      ['campaign_cancelled', async (w: Awaited<ReturnType<typeof failed>>) => q("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [w.broadcast])],
      ['expired', async (w: Awaited<ReturnType<typeof failed>>) => q("UPDATE message_fallbacks SET expires_at=now() WHERE contact_id=$1", [w.id])],
      ['switched_off', async () => vi.stubEnv('SEND_FALLBACK_EMAIL_ENABLED', '')],
      ['email_not_connected', async () => vi.stubEnv('APP_URL', '')],
      ['sender_details_required', async () => q('UPDATE shop_marketing_settings SET sender_address=NULL WHERE account_id=$1', [a.accountId])],
      ['no_email', async (w: Awaited<ReturnType<typeof failed>>) => q("UPDATE contacts SET email='nobody' WHERE id=$1", [w.id])],
      ['missing_value', async (w: Awaited<ReturnType<typeof failed>>) => q("UPDATE contacts SET name='' WHERE id=$1", [w.id])],
      ['contact_details_in_value', async (w: Awaited<ReturnType<typeof failed>>) => q("UPDATE contacts SET name='Win at evil.com' WHERE id=$1", [w.id])],
    ])('%s, before either channel and after a failed SMS', async (reason, change) => {
      const alone = await failed(only()), after = await failed(); reply = refuse;
      await work(after.id, 'sms');
      expect(await row(after.id)).toMatchObject({ email: 'queued' });
      await change(alone); if (!['switched_off', 'email_not_connected', 'sender_details_required'].includes(reason)) await change(after);
      await work(alone.id, 'email'); await work(after.id, 'email');
      expect(mails).toEqual([]);
      expect(await row(alone.id)).toMatchObject({ state: 'stopped', stop_reason: reason, values: null });
      // Its SMS was tried, so it keeps its place in the campaign's maximum.
      expect(await row(after.id)).toMatchObject({ state: 'done', sms: 'failed', email: 'skipped', reason, values: null });
      expect(await counts(alone.broadcast)).toMatchObject({ counts: { not_sent: 0 }, email_counts: { not_sent: 1 } });
    });

    it('a late report that the SMS did arrive stops the waiting email', async () => {
      const who = await failed(); await work(who.id, 'sms'); await smsReport(who.id, 'failed'); await smsReport(who.id, 'delivered');
      await work(who.id, 'email');
      expect(await row(who.id)).toMatchObject({ state: 'done', sms: 'delivered', email: 'skipped', reason: 'sms_sent' });
      expect(mails).toEqual([]);
    });

    it('a paused campaign holds it; the switch off leaves an SMS backup as it was', async () => {
      const who = await failed(only(), { campaign: { status: 'paused' } });
      await expect(work(who.id, 'email')).rejects.toThrow(JobHeldError);
      vi.stubEnv('SEND_FALLBACK_EMAIL_ENABLED', '');
      const sms = await failed(); await work(sms.id, 'sms');
      expect(await row(sms.id)).toMatchObject({ state: 'done', sms: 'accepted' });
      await smsReport(sms.id, 'failed');
      expect(await emailJobs(sms.id)).toBe(0);
    });

    it('the campaign\'s maximum counts a person once, whichever way', async () => {
      const first = await failed(both(), { campaign: { fallback_max: 1 } }), second = await failed(both(), { broadcast: first.broadcast });
      reply = refuse; await work(first.id, 'sms'); await work(first.id, 'email'); await work(second.id, 'sms');
      expect(mails).toHaveLength(1);
      expect(await row(second.id)).toMatchObject({ state: 'stopped', stop_reason: 'limit_reached', email: null });
      const alone = await failed(only(), { campaign: { fallback_max: 1 } }), late = await failed(only(), { broadcast: alone.broadcast });
      await work(alone.id, 'email'); await work(late.id, 'email');
      expect(await row(late.id)).toMatchObject({ stop_reason: 'limit_reached' });
    });
  });

  describe('consent for marketing', () => {
    const marketing = only({ marketing: true });
    it('needs the shop\'s own consent; the text ends with the address and the unsubscribe link', async () => {
      const who = await failed(marketing); await work(who.id, 'email');
      expect(mails[0].unsubscribe).toMatch(/^https:\/\/app\.test\/unsubscribe\/shop\?t=/);
      expect(mails[0].text).toContain('1 MG Road, Pune'); expect(mails[0].text).toContain(mails[0].unsubscribe!);
    });
    it.each([['no_consent', null, {}], ['unsubscribed', { opted_in_at: new Date(), unsubscribed_at: new Date() }, {}], ['opted_out', { opted_in_at: new Date() }, { opted_out_at: new Date() }]])('%s: none, also in a campaign with a utility template; an email about an order goes', async (reason, pref, extra) => {
      const who = await failed(marketing, { contact: extra, optIn: false }), utility = await failed(only(), { contact: extra, optIn: false }), service = await notice(only(), { contact: extra });
      if (pref) for (const { id } of [who, utility, service]) await prefs(id, pref);
      for (const { id } of [who, utility, service]) await work(id, 'email');
      for (const { id } of [who, utility]) expect(await row(id)).toMatchObject({ state: 'stopped', stop_reason: reason });
      expect(mails).toHaveLength(1);
      expect(await row(service.id)).toMatchObject({ email: 'accepted' });
    });
    it('a campaign with a utility template carries the unsubscribe link and the address, and waits for the morning', async () => {
      vi.stubEnv('SEND_GUARD_ENABLED', 'true');
      await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end) VALUES($1,true,1260,540)', [a.accountId]);
      const who = await failed(only()), service = await notice();
      await q("UPDATE message_fallbacks SET expires_at=now() + interval '3 days' WHERE account_id=$1", [a.accountId]);
      await atHour(23, async () => { await expect(work(who.id, 'email')).rejects.toThrow(JobHeldError); await work(service.id, 'email'); });
      await atHour(12, () => work(who.id, 'email'));
      expect(mails.map((m) => !!m.unsubscribe && m.text.includes('1 MG Road, Pune') && m.text.includes(m.unsubscribe))).toEqual([false, true]);
    });
    it.each([['marketing', true], ['marketing_and_utility', false], ['all_automated', false]])('after an opt-out that stops %s, an email about an order goes: %s', async (blocks, goes) => {
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
      await q('INSERT INTO consent_settings(account_id,opt_out_blocks) VALUES($1,$2)', [a.accountId, blocks]);
      const who = await notice(only(), { contact: { opted_out_at: new Date() } }), free = await notice();
      await work(who.id, 'email'); await work(free.id, 'email');
      expect(await row(who.id)).toMatchObject(goes ? { email: 'accepted' } : { state: 'stopped', stop_reason: 'opted_out' });
      expect(await row(free.id)).toMatchObject({ email: 'accepted' });
    });
    it('unsubscribed with the link of a contact that was merged since, twice: the kept one gets no more', async () => {
      const first = await failed(marketing, { contact: { phone: '' } }); await work(first.id, 'email');
      const token = unsubscribeToken(a.accountId, first.id), middle = await contact({ phone: '' }), last = await contact(), stranger = await contact(); await prefs(stranger.id);
      const admin = { ...a.users.owner.context, userId: a.users.owner.userId, role: 'owner' as const };
      // The jobs of the failure report are done by then: a contact with open ones is not merged.
      await q("UPDATE jobs SET status='done' WHERE tenant_id=$1", [a.accountId]);
      await mergeContacts(admin, middle.id, first.id); await mergeContacts(admin, last.id, middle.id);
      expect(await unsubscribeByToken(token)).toBe(true); expect(await unsubscribeByToken(token)).toBe(true);
      expect(await q('SELECT contact_id, opted_in_at IS NOT NULL AS agreed FROM shop_email_prefs WHERE account_id=$1 AND unsubscribed_at IS NOT NULL', [a.accountId])).toEqual([{ contact_id: last.id, agreed: true }]);
      // Another workspace's contact, or an erased one: nothing to record, and no error.
      expect(await unsubscribeByToken(unsubscribeToken(b.accountId, first.id))).toBe(true);
      expect(await q('SELECT 1 FROM shop_email_prefs WHERE account_id=$1', [b.accountId])).toEqual([]);
    });
    it('unsubscribed as another contact with the same address: none', async () => {
      const first = await contact({ email: 'Shared@x.com' }); await prefs(first.id);
      const before = await failed(marketing, { contact: { email: ' shared@X.com' } }), after = await failed(marketing, { contact: { email: 'shared@x.com' } }), else_ = await failed(marketing);
      await work(before.id, 'email');
      await unsubscribeByToken(unsubscribeToken(a.accountId, first.id));
      await work(after.id, 'email'); await work(else_.id, 'email');
      expect(await row(after.id)).toMatchObject({ stop_reason: 'unsubscribed' });
      expect(mails.map((m) => m.to)).toEqual(['shared@x.com', expect.stringMatching(/^asha/)]);
    });
    it('Meta\'s marketing limit counts as marketing', async () => {
      const who = await failed(only({ on_marketing_limit: true }), { code: 131049, optIn: false }); await work(who.id, 'email');
      expect(await row(who.id)).toMatchObject({ stop_reason: 'no_consent' });
    });
    it('goes also while the workspace has WhatsApp marketing templates switched off (S10b)', async () => {
      vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
      await q('INSERT INTO consent_settings(account_id,marketing_enabled) VALUES($1,false)', [a.accountId]);
      const who = await failed(marketing); await work(who.id, 'email');
      expect(await row(who.id)).toMatchObject({ email: 'accepted' });
    });
    it('quiet hours hold it, the weekly limit stops it, and a refused email gives its place back', async () => {
      vi.stubEnv('SEND_GUARD_ENABLED', 'true');
      await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end,weekly_marketing_limit) VALUES($1,true,1260,540,1)', [a.accountId]);
      const who = await failed(marketing);
      // Whatever the hour of this run: the hold ends before the backup does, and noon, which atHour sets, is after the backup was due (the database keeps its own clock).
      await q("UPDATE message_fallbacks SET expires_at=now() + interval '3 days', due_at=now() - interval '1 day' WHERE contact_id=$1", [who.id]);
      await atHour(23, async () => { await expect(work(who.id, 'email')).rejects.toThrow(JobHeldError); });
      expect(await row(who.id)).toMatchObject({ state: 'waiting' });
      const places = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM send_guard_ledger WHERE account_id=$1', [a.accountId]))[0].n;
      h.mail.mockRejectedValueOnce(undelivered());
      await atHour(12, () => work(who.id, 'email'));
      expect([await places(), (await row(who.id)).email]).toEqual([0, 'failed']);
      const next = await failed(marketing);
      await insert('send_guard_ledger', { account_id: a.accountId, contact_id: next.id, guard_key: `x:${randomUUID()}`, source: 'campaign' });
      await atHour(12, () => work(next.id, 'email'));
      expect(await row(next.id)).toMatchObject({ stop_reason: 'marketing_limit' });
    });
  });

  describe('how the mail server answers', () => {
    it('certainly not taken: failed, not tried again; nothing private in the log', async () => {
      const who = await failed(only()); h.mail.mockRejectedValue(undelivered());
      await work(who.id, 'email'); await work(who.id, 'email');
      expect(h.mail).toHaveBeenCalledTimes(1);
      expect(await row(who.id)).toMatchObject({ state: 'done', email: 'failed', reason: 'send_failed' });
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/asha|example\.com|order/i);
      expect(await counts(who.broadcast)).toMatchObject({ email_counts: { failed: 1 } });
    });
    it('unclear: waits in Needs review, never repeated by itself; an admin decides', async () => {
      const who = await failed(only()), other = await failed(only()); h.mail.mockRejectedValue(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }));
      for (const one of [who, who, other]) await expect(work(one.id, 'email')).rejects.toThrow(UncertainDispatchError);
      expect(h.mail).toHaveBeenCalledTimes(2);
      expect(await row(who.id)).toMatchObject({ state: 'running', email: 'unclear', reason: 'outcome_unknown' });
      expect(await counts(who.broadcast)).toMatchObject({ email_counts: { needs_review: 1, waiting: 0 } });
      const { items } = await listNeedsReview(a.users.owner.context, { kind: 'email' });
      expect(items.map((i) => [i.contact?.id, i.can_send_again]).sort()).toEqual([[who.id, true], [other.id, true]].sort());
      const decide = (contactId: string, action: 'send_again' | 'was_sent') => resolveNeedsReview({ ...a.users.owner.context, userId: a.users.owner.userId }, items.find((i) => i.contact?.id === contactId)!.id, action);
      h.mail.mockReset(); h.mail.mockResolvedValue(undefined);
      expect(await decide(who.id, 'send_again')).toMatchObject({ requeued: true });
      await work(who.id, 'email');
      expect(h.mail).toHaveBeenCalledTimes(1);
      expect(await row(who.id)).toMatchObject({ state: 'done', email: 'accepted' });
      await decide(other.id, 'was_sent');
      await q("UPDATE jobs SET status='done' WHERE tenant_id=$1", [a.accountId]);
      await fixtureOwnerPool().query('ALTER TABLE message_fallback_steps DISABLE TRIGGER set_updated_at');
      await q("UPDATE message_fallback_steps SET updated_at=now() - interval '2 hours' WHERE account_id=$1", [a.accountId]);
      await fixtureOwnerPool().query('ALTER TABLE message_fallback_steps ENABLE TRIGGER set_updated_at');
      await sweepFallbacks(a.accountId);
      expect(await row(other.id)).toMatchObject({ state: 'done', email: 'accepted' });
      expect(h.mail).toHaveBeenCalledTimes(1);
    });
    it('two workers at once: one email', async () => {
      const who = await failed(only());
      await Promise.allSettled([work(who.id, 'email'), work(who.id, 'email')]);
      expect(mails).toHaveLength(1);
      expect(await row(who.id)).toMatchObject({ state: 'done', email: 'accepted' });
    });
    it('stopped during the call, and the worker dies before it notes the answer: it says sent, and keeps its place in the week', async () => {
      vi.stubEnv('SEND_GUARD_ENABLED', 'true');
      await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,weekly_marketing_limit) VALUES($1,false,1)', [a.accountId]);
      const places = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM send_guard_ledger WHERE account_id=$1', [a.accountId]))[0].n;
      const who = await failed(only()), id = (await row(who.id)).id;
      // As the job left it: the place taken, the call made, the backup stopped meanwhile.
      const crashed = async (contactId: string, status: string) => {
        await insert('send_guard_ledger', { account_id: a.accountId, contact_id: contactId, guard_key: (await q<{ k: string }>('SELECT source_key AS k FROM message_fallbacks WHERE contact_id=$1', [contactId]))[0].k, source: 'campaign' });
        await insert('outbound_intents', { account_id: a.accountId, idempotency_key: `${a.accountId}:fallback:${(await row(contactId)).id}:email`, status });
        await q("INSERT INTO message_fallback_steps(account_id,fallback_id,channel,state,reason_code) SELECT account_id,id,'email','skipped','source_stopped' FROM message_fallbacks WHERE contact_id=$1", [contactId]);
        await q("UPDATE message_fallbacks SET state='stopped', stop_reason='source_stopped', ended_at=now(), due_at=now() WHERE contact_id=$1", [contactId]);
      };
      await crashed(who.id, 'accepted'); await work(who.id, 'email');
      expect(await places()).toBe(1);
      expect(await row(who.id)).toMatchObject({ id, state: 'done', email: 'accepted' });
      const unknown = await failed(only()); await crashed(unknown.id, 'unknown');
      await expect(work(unknown.id, 'email')).rejects.toThrow(UncertainDispatchError);
      expect([await places(), (await row(unknown.id)).email, mails.length]).toEqual([2, 'unclear', 0]);
      const refused = await failed(only()); await crashed(refused.id, 'failed'); await work(refused.id, 'email');
      expect(await places()).toBe(2);
    });
    it('one that is held for the morning, and a long campaign, delay no other email', async () => {
      const at = async (contactId: string) => (await jobs((await row(contactId)).id))[0], due = Date.now() + 119_000;
      const held = await failed(only()), first = await at(held.id);
      await q("UPDATE jobs SET run_at=now() + interval '30 minutes' WHERE id=$1", [first.id]);
      const next = await at((await failed(only())).id), third = await at((await failed(only())).id);
      expect(next.run_at.getTime()).toBeLessThan(due + 60_000);
      expect(third.run_at.getTime() - next.run_at.getTime()).toBeGreaterThanOrEqual(EMAIL_GAP_MS.campaign);
      // The campaign fills its lane for an hour and a half.
      await q("INSERT INTO jobs(type,tenant_id,payload,lane_key,run_at) SELECT 'fallback.run',$1,'{}',$2,now() + n * interval '3 seconds' FROM generate_series(1,1800) n", [a.accountId, first.lane_key]);
      const service = await at((await notice()).id), last = await at((await failed(only())).id);
      expect(service.run_at.getTime()).toBeLessThan(due + 60_000);
      expect(last.run_at.getTime()).toBeGreaterThan(Date.now() + 85 * 60_000);
      expect(new Set([service.lane_key, first.lane_key]).size).toBe(2);
      // All lanes together stay within the pace of shop email.
      expect(Object.values(EMAIL_GAP_MS).reduce((sum, gap) => sum + 60_000 / gap, 0)).toBeCloseTo(EMAIL_LIMITS.perMinute);
    });
    it('spread at the pace of shop email', async () => {
      const broadcast = await campaign(only()), people = [await failed(only(), { broadcast }), await failed(only(), { broadcast }), await failed(only(), { broadcast })];
      const at = await Promise.all(people.map(async (p) => (await jobs((await row(p.id)).id))[0].run_at.getTime()));
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(2000); expect(at[2] - at[1]).toBeGreaterThanOrEqual(2000);
    });
    it('the erasure of the contact takes everything along', async () => {
      const who = await failed(only()), { id } = await row(who.id); await work(who.id, 'email');
      await runContactErasure(a.accountId, { contactId: who.id });
      expect(await q('SELECT 1 FROM message_fallbacks WHERE id=$1', [id])).toEqual([]);
      expect(await q('SELECT 1 FROM message_fallback_steps WHERE fallback_id=$1', [id])).toEqual([]);
      expect(await q("SELECT result FROM outbound_intents WHERE idempotency_key LIKE $1", [`%fallback:${id}:email`])).toEqual([{ result: {} }]);
    });
  });

  describe('saving', () => {
    const body = (steps: unknown[]) => ({ rule: { steps, on_marketing_limit: false } });
    const input = (steps: unknown[]) => parseOrderFallback({ kind: 'dispatched', fallback: body(steps) });
    const orderEmail = emailStep({ values: { who: { type: 'field', value: 'customer_name' } } }), orderSms = () => ({ ...smsStep(), values: { who: { type: 'field', value: 'customer_name' } } });
    const admin = () => ({ ...a.users.owner.context, userId: a.users.owner.userId });
    const stored = async () => (await getOrderFallbacks(admin())).messages.find((m) => m.kind === 'dispatched')!.fallback?.rule.steps.map((s) => s.channel);

    it('the shape: order, names, no HTML header tricks', () => {
      expect(parseCampaignFallback(body([smsStep(), emailStep({ subject: ' A\r\nBcc: x@y.z ' })]))!.rule.steps[1]).toMatchObject({ subject: 'A Bcc: x@y.z' });
      for (const steps of [[emailStep(), smsStep()], [emailStep(), emailStep()], [], [emailStep({ text: 'Hi {{name}}' })], [emailStep({ text: 'Hi {{contact.name}}' })], [emailStep({ values: { who: { type: 'stop_link' } } })], [emailStep({ subject: '\n' })], [emailStep({ text: 'x'.repeat(2001) })]])
        expect(() => parseCampaignFallback(body(steps))).toThrow(expect.objectContaining({ code: 'invalid_rule' }));
    });
    it('needs the sender name and address, not the SMS provider', async () => {
      await q('DELETE FROM sms_connections WHERE account_id=$1', [a.accountId]);
      await saveOrderFallback(admin(), input([orderEmail]));
      expect(await stored()).toEqual(['email']);
      await q('UPDATE shop_marketing_settings SET sender_name=NULL WHERE account_id=$1', [a.accountId]);
      await expect(saveOrderFallback(admin(), input([orderEmail]))).rejects.toMatchObject({ code: 'emailSenderMissing', field: 'email' });
    });
    it('switched off: none can be added or changed, a stored one stays', async () => {
      await saveOrderFallback(admin(), input([orderSms(), orderEmail]));
      vi.stubEnv('SEND_FALLBACK_EMAIL_ENABLED', '');
      await expect(saveOrderFallback(admin(), input([orderSms(), { ...orderEmail, subject: 'New' }]))).rejects.toMatchObject({ code: 'fallback_email_off' });
      await saveOrderFallback(admin(), input([orderSms()]));
      expect(await stored()).toEqual(['sms', 'email']);
      expect(() => parseCampaignFallback(body([emailStep()]))).toThrow(expect.objectContaining({ code: 'fallback_email_off' }));
      expect(draftFallback(body([smsStep(), emailStep()]))).toEqual(body([smsStep()]));
      expect(draftFallback(body([emailStep()]))).toBeUndefined();
      const node = (steps: unknown[]) => [{ node_key: 'a', node_type: 'send_template', config: { template_name: 'promo', language: 'en_US', fallback_rule: { steps } } }];
      const flowEmail = emailStep({ values: { who: { type: 'static', value: '{{contact.name}}' } } });
      expect(addsFallbackWhileOff(node([flowEmail]), [])).toBe(true);
      expect(addsFallbackWhileOff(node([smsStep()]), [])).toBe(false);
      expect(addsFallbackWhileOff(node([flowEmail]), node([flowEmail]))).toBe(false);
      const issues = () => withTenant(admin(), (tx) => flowFallbackIssues(tx, a.accountId, node([flowEmail]), true));
      expect(await issues()).toMatchObject([{ severity: 'warning', field: 'fallback_rule.email' }]);
      vi.stubEnv('SEND_FALLBACK_EMAIL_ENABLED', 'true');
      expect(await issues()).toEqual([]);
    });
    it('every reason fits the column', () => { for (const code of FALLBACK_EMAIL_REASONS) expect(code).toMatch(/^[a-z_]{1,40}$/); });
  });
});
