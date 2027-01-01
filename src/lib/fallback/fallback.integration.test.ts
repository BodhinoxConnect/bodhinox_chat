// v2.3-d on a real PostgreSQL: a backup SMS goes only when WhatsApp certainly could not deliver, and never twice. Delivery reports in every order,
// two workers, a worker that stops, every reason not to send, tenancy, erasure and retention. Exotel is a stand-in; nothing leaves this process.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { recordFailedRecipient } from '@/lib/broadcasts/failed-tags';
import { reconcileBroadcastRecipients } from '@/lib/broadcasts/reconcile';
import { prepareFailedRetry } from '@/lib/broadcasts/schedule';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { withLeaseScope } from '@/lib/jobs/lease';
import { JobHeldError } from '@/lib/jobs/queue';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { broadcastGuardKey } from '@/lib/send-guard/guard';
import { handleSmsReportJob } from '@/lib/sms/reports';
import { sendSms, settleAbandonedSms } from '@/lib/sms/send';
import { broadcastIntentKey } from '@/lib/whatsapp/broadcast-core';
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume';
import { createAdminClient } from '@/lib/data/admin';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { armFallback, fallBackOnRefusal, type FallbackPlan } from './arm';
import { checkFallback } from './check';
import { checkFallbackRule, FallbackRuleError, type FallbackRule, type FallbackValue } from './rule';
import { handleFallbackRunJob } from './run';
import { fallbackTx, sweepFallbacks } from './settle';
import { campaignFallbackSummary } from './summary';
import { startCampaignFallbacks } from './trigger';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
type Answer = { ok: true; status: number; body: string } | { ok: false; error: string };
const answer = (status: number, body: unknown): Answer => ({ ok: true, status, body: JSON.stringify(body) });
const took = () => answer(200, { SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } });
const TURN = { attempts: 1, maxAttempts: 5 };
const CANNOT = 131026, LIMIT = 131049;

describe.skipIf(!fixtureDatabaseUrls())('backup SMS (v2.3-d, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, order: string, numbers = 0;
  let sent: { to: string; text: string }[] = [], reply: () => Answer | Promise<Answer> = took;

  const insert = async (table: string, all: Record<string, unknown>) => (await q<{ id: string }>(
    `INSERT INTO ${table}(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  const template = async (extra: Record<string, unknown> = {}, t = a): Promise<string> => {
    const category = (extra.category as string) ?? 'service_implicit';
    const [sender] = await q<{ id: string }>(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,$3) RETURNING id`, [t.accountId, `S${randomUUID().slice(0, 8)}`, category === 'promotional' ? 'promotional' : 'service']);
    return insert('sms_templates', { account_id: t.accountId, name: `Backup ${randomUUID().slice(0, 8)}`, body: 'Hi {#alphanumeric#}, your order is on its way', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }]),
      dlt_template_id: `11071600000${String(10_000 + numbers++)}`, category, sender_id: sender.id, tested_at: new Date(), ...extra });
  };
  const rule = (template_id: string, extra: Partial<FallbackRule> = {}, values: Record<string, FallbackValue> = { who: { type: 'field', value: 'name' } }): FallbackRule =>
    ({ steps: [{ channel: 'sms', template_id, values }], on_marketing_limit: false, marketing: false, ...extra });
  const contact = async (extra: Record<string, unknown> = {}) => {
    const phone = `9198765${String(10_000 + numbers++)}`;
    const id = await insert('contacts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Asha', phone, ...extra });
    const chat = await insert('conversations', { account_id: a.accountId, user_id: a.users.owner.userId, contact_id: id });
    return { id, phone: String(extra.phone ?? phone), chat };
  };
  /** A WhatsApp message that Meta accepted, in the chat; one of a campaign names it, as recordBroadcastThreadMessage does. */
  const whatsapp = async (chat: string, broadcast?: string) => {
    const wamid = `wamid.${randomUUID()}`;
    await insert('messages', { account_id: a.accountId, conversation_id: chat, sender_type: 'bot', content_type: 'template', message_id: wamid, status: 'sent', interactive_payload: broadcast ? JSON.stringify({ broadcast_id: broadcast }) : null });
    return wamid;
  };
  const campaign = async (fallback: FallbackRule | null, extra: Record<string, unknown> = {}) => insert('broadcasts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'C', template_name: 'promo',
    template_language: 'en_US', status: 'sent', channel: 'whatsapp', whatsapp_config_id: a.whatsappConfigId, fallback_rule: fallback && JSON.stringify(fallback), ...extra });
  /** A person of the campaign whose WhatsApp message Meta accepted. */
  const person = async (broadcast: string, extra: Record<string, unknown> = {}) => {
    const who = await contact(extra), wamid = await whatsapp(who.chat, broadcast);
    const id = await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: broadcast, contact_id: who.id, status: 'sent', whatsapp_message_id: wamid });
    return { ...who, recipient: id, wamid };
  };
  const report = (wamid: string, status: string, code?: number, account = a.accountId, at = Date.now()) => applyProviderStatus(account, { id: wamid, status, timestamp: String(Math.floor(at / 1000)),
    ...(code ? { errors: [{ code, title: 'refused' }] } : {}) });
  /** An order message of a contact: what arm and the refusal get from their callers. */
  const plan = (contactId: string, r: FallbackRule, extra: Partial<FallbackPlan> = {}): FallbackPlan => {
    // One dispatched order stands for all: only its state is read, and the key makes each message another one.
    return { accountId: a.accountId, kind: 'order_message', sourceKey: `order:${randomUUID()}:dispatched`, sourceId: order, contactId, rule: r, values: { values: { who: 'Asha' }, stop_links: [], customer_values: ['who'] }, ...extra };
  };
  const rows = (contactId: string) => q<{ id: string; state: string; stop_reason: string | null; reason_code: number | null; values: unknown; step: string | null; due_at: Date; expires_at: Date }>(
    `SELECT f.id, f.state, f.stop_reason, f.reason_code, f."values" AS values, f.due_at, f.expires_at, s.state AS step FROM message_fallbacks f LEFT JOIN message_fallback_steps s ON s.fallback_id=f.id WHERE f.contact_id=$1`, [contactId]);
  const jobs = (id: string) => q<{ id: string; run_at: Date; payload: Record<string, unknown> }>("SELECT id, run_at, payload FROM jobs WHERE type='fallback.run' AND payload->>'fallbackId'=$1", [id]);
  /** The job of the contact's one backup, as the worker runs it. */
  const run = async (contactId: string, turn = TURN) => {
    const [row] = await rows(contactId);
    const [job] = await jobs(row.id);
    return withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, job.payload, turn), job.id);
  };
  /** Runs `work` while another connection holds the contact, as a merge or an erasure does. */
  const whileHeld = async (contactId: string, work: (other: PoolClient) => Promise<void>) => {
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [contactId]);
      await work(other);
    } finally { await other.query('ROLLBACK'); other.release(); }
  };
  /** A report that must not wait for whoever holds the contact: without this a wrong one would hold up every test after it. */
  const soon = (work: Promise<unknown>) => Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error('still waiting for the contact')), 8_000))]);
  /** The one second try of a start that failed, as the worker runs it. */
  const startAgain = async () => {
    const tries = await q<{ id: string; payload: Record<string, unknown>; lane_key: string | null }>("SELECT id, payload, lane_key FROM jobs WHERE type='fallback.run' AND tenant_id=$1 AND payload ? 'failed'", [a.accountId]);
    expect(tries).toHaveLength(1);
    // It can wait for the contact, so it holds up no other backup.
    expect(tries[0].lane_key).toBeNull();
    return withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, tries[0].payload, TURN), tries[0].id);
  };
  const smsOf = (contactId: string) => q<{ id: string; status: string; reason_code: string | null; connection_id: string; provider_message_id: string }>('SELECT id, status, reason_code, connection_id, provider_message_id FROM sms_messages WHERE contact_id=$1', [contactId]);
  const smsReport = async (contactId: string, state: string) => {
    const [sms] = await smsOf(contactId);
    await handleSmsReportJob(a.accountId, { connectionId: sms.connection_id, messageId: sms.id, providerMessageId: sms.provider_message_id, state, providerCode: null, reason: null });
  };
  const worker = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: a.accountId, role: 'owner' }, work, getWorkerPrisma());
  const summary = (broadcast: string) => withTenant(a.users.agent.context, async (tx) => (await campaignFallbackSummary(tx, a.accountId, broadcast)).counts);
  /** A person whose message has failed, with the backup waiting. */
  const failedNow = async (options: { rule?: FallbackRule; campaign?: Record<string, unknown>; contact?: Record<string, unknown>; code?: number } = {}) => {
    const broadcast = await campaign(options.rule ?? rule(await template()), options.campaign);
    const who = await person(broadcast, options.contact);
    await report(who.wamid, 'failed', options.code ?? CANNOT);
    expect((await rows(who.id)).map((r) => r.state)).toEqual(['waiting']);
    return { broadcast, ...who };
  };
  const failed = failedNow;
  const promo = (extra: Record<string, unknown> = {}) => template({ category: 'promotional', body: 'Sale for {#alphanumeric#}. Stop: {#url#}', url_host: 'app.test',
    variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }]), ...extra });
  const PROMO: Record<string, FallbackValue> = { who: { type: 'field', value: 'name' }, stop: { type: 'stop_link' } };
  const YES = { sms_opted_in_at: new Date('2026-01-01') };
  /** The hour in India on the day the database is in; only the clock of this process. */
  const atHour = async <T,>(hour: number, work: () => Promise<T>): Promise<T> => {
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T${String(hour).padStart(2, '0')}:00:00+05:30`) });
    try { return await work(); } finally { vi.useRealTimers(); }
  };
  const never = async (contactId: string, reason: string) => {
    await run(contactId);
    expect(sent).toEqual([]);
    expect(await rows(contactId)).toMatchObject([{ state: 'stopped', stop_reason: reason, values: null }]);
  };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23d' }));
    order = await insert('orders', { account_id: a.accountId, source: 'storefront', currency: 'INR', subtotal_minor: 100, shipping_minor: 0, tax_minor: 0, tax_inclusive: true, total_minor: 100, status: 'dispatched', priced_at: new Date() });
    await q("INSERT INTO order_message_fallbacks(account_id,kind,rule) VALUES($1,'dispatched','{}')", [a.accountId]);
    for (const [name, category] of [['promo', 'Utility'], ['offer', 'Marketing']])
      await insert('message_templates', { account_id: a.accountId, user_id: a.users.owner.userId, name, language: 'en_US', body_text: 'Hello', category, status: 'APPROVED' });
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    for (const name of ['SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED']) vi.stubEnv(name, 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sent = []; reply = took;
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const form = new URLSearchParams(init.body);
      sent.push({ to: form.get('To')!.slice(1), text: form.get('Body')! });
      return reply();
    });
    const both = [[a.accountId, b.accountId]];
    for (const table of ['message_fallbacks', 'sms_messages', 'outbound_intents', 'send_guard_ledger', 'send_guard_settings', 'sms_templates', 'sms_senders', 'sms_connections'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, both);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', both);
    await q("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel',$2,'acme1','in','1234567890123')",
      [a.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('delivery reports in every order', () => {
    it.each(['delivered', 'read'])('failed, then %s within the wait: no SMS, although that report changes no status', async (late) => {
      const who = await failed();
      await report(who.wamid, late);
      expect((await q('SELECT status FROM messages WHERE message_id=$1', [who.wamid]))[0]).toEqual({ status: 'failed' });
      expect(await rows(who.id)).toMatchObject([{ state: 'stopped', stop_reason: 'delivered_after_all' }]);
      await run(who.id);
      expect(sent).toEqual([]);
      expect(await smsOf(who.id)).toEqual([]);
    });

    it.each(['delivered', 'read'])('%s, then failed: nothing starts', async (first) => {
      const broadcast = await campaign(rule(await template())), who = await person(broadcast);
      await report(who.wamid, first);
      await report(who.wamid, 'failed', CANNOT);
      expect(await rows(who.id)).toEqual([]);
      const one = await contact(), wamid = await whatsapp(one.chat);
      expect(await armFallback(plan(one.id, rule(await template())), wamid)).toBe(true);
      await report(wamid, first);
      await report(wamid, 'failed', CANNOT);
      expect(await rows(one.id)).toEqual([]);
      expect(await q("SELECT 1 FROM jobs WHERE type='fallback.run' AND tenant_id=$1", [a.accountId])).toEqual([]);
    });

    it('the same report twice, and the job three times: one SMS, two minutes later at the earliest', async () => {
      const before = Date.now(), who = await failed();
      await report(who.wamid, 'failed', CANNOT);
      const [row, ...more] = await rows(who.id);
      expect(more).toEqual([]);
      const queued = await jobs(row.id);
      expect(queued).toHaveLength(1);
      expect(queued[0].run_at.getTime()).toBeGreaterThanOrEqual(before + 119_000);
      expect(queued[0].payload).toEqual({ fallbackId: row.id });
      for (let i = 0; i < 3; i++) await run(who.id);
      expect(sent).toEqual([{ to: who.phone, text: 'Hi Asha, your order is on its way' }]);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', stop_reason: null, reason_code: CANNOT, step: 'accepted' }]);
    });

    it('delivered while the SMS waits for its place at the provider: checked again just before the call', async () => {
      const who = await failed();
      await q("UPDATE sms_connections SET next_send_at=now() + interval '1500 milliseconds' WHERE account_id=$1", [a.accountId]);
      const running = run(who.id);
      await vi.waitFor(async () => expect(await smsOf(who.id)).toHaveLength(1), { timeout: 1400, interval: 20 });
      await report(who.wamid, 'delivered');
      await running;
      expect(sent).toEqual([]);
      expect(await rows(who.id)).toMatchObject([{ state: 'stopped', stop_reason: 'delivered_after_all', step: 'skipped' }]);
      expect(await smsOf(who.id)).toMatchObject([{ status: 'skipped', reason_code: 'notice_stopped' }]);
    });

    it('a delivery that is being recorded at that very moment is waited for', async () => {
      const who = await failed();
      const client = await fixtureOwnerPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE messages SET delivered_at=now() WHERE message_id=$1', [who.wamid]);
        const running = run(who.id);
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(sent).toEqual([]);
        await client.query('COMMIT');
        await running;
      } finally { await client.query('ROLLBACK'); client.release(); }
      expect(sent).toEqual([]);
      expect(await rows(who.id)).toMatchObject([{ state: 'stopped', stop_reason: 'delivered_after_all' }]);
    });

    it('a delivery recorded while the switch was off still counts: the message says so', async () => {
      const who = await failed();
      vi.stubEnv('SEND_FALLBACK_ENABLED', '');
      await report(who.wamid, 'delivered');
      expect((await rows(who.id))[0].state).toBe('waiting');
      vi.stubEnv('SEND_FALLBACK_ENABLED', 'true');
      await never(who.id, 'delivered_after_all');
    });

    it('a failed report that the message itself refuses, because it was delivered, starts nothing', async () => {
      const one = await contact(), wamid = await whatsapp(one.chat);
      await armFallback(plan(one.id, rule(await template())), wamid);
      // The switch was off for the delivery, so the armed row is still here.
      vi.stubEnv('SEND_FALLBACK_ENABLED', '');
      await report(wamid, 'delivered');
      vi.stubEnv('SEND_FALLBACK_ENABLED', 'true');
      await report(wamid, 'failed', CANNOT);
      expect((await rows(one.id)).map((row) => row.state)).toEqual(['armed']);
    });

    it('delivered after the SMS has gone: the accepted rest of the risk, and nothing is sent again', async () => {
      const who = await failed();
      await run(who.id);
      await report(who.wamid, 'delivered');
      await run(who.id);
      expect(sent).toHaveLength(1);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'accepted' }]);
    });

    it('a merge or an erasure holds the contact: the failure is stored at once, and the backup starts later, once', async () => {
      const broadcast = await campaign(rule(await template())), who = await person(broadcast), log = vi.spyOn(console, 'error').mockImplementation(() => {});
      await whileHeld(who.id, async () => {
        await soon(report(who.wamid, 'failed', CANNOT));
        expect(await q('SELECT m.status, r.status AS person, r.error_code FROM messages m JOIN broadcast_recipients r ON r.whatsapp_message_id=m.message_id WHERE m.message_id=$1', [who.wamid]))
          .toEqual([{ status: 'failed', person: 'failed', error_code: CANNOT }]);
        expect(await rows(who.id)).toEqual([]);
      });
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/Asha|9198765|wamid/);
      const failedAt = Math.floor(Date.now() / 1000) * 1000;
      for (let i = 0; i < 3; i++) await startAgain();
      const [row, ...more] = await rows(who.id);
      expect([row.state, more]).toEqual(['waiting', []]);
      // Its life counts from the failure, not from the second try.
      expect(row.expires_at.getTime()).toBeLessThanOrEqual(failedAt + 24 * 3_600_000);
      expect(await jobs(row.id)).toHaveLength(1);
      await run(who.id);
      await startAgain();
      expect(sent).toHaveLength(1);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'accepted' }]);
    });

    it('the start is tried again, but WhatsApp delivered meanwhile, or the contact is gone: no SMS', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const broadcast = await campaign(rule(await template())), who = await person(broadcast);
      await whileHeld(who.id, async () => { await soon(report(who.wamid, 'failed', CANNOT)); });
      await report(who.wamid, 'delivered');
      await startAgain();
      await never(who.id, 'delivered_after_all');
      await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]);
      const two = await person(broadcast);
      await whileHeld(two.id, async () => { await soon(report(two.wamid, 'failed', CANNOT)); });
      await q('DELETE FROM contacts WHERE id=$1', [two.id]);
      await startAgain();
      expect(await rows(two.id)).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('an armed backup that a merge holds waits for its second try too', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const one = await contact(), wamid = await whatsapp(one.chat);
      await armFallback(plan(one.id, rule(await template())), wamid);
      await whileHeld(one.id, async (other) => {
        await other.query('SELECT 1 FROM message_fallbacks WHERE contact_id=$1 FOR UPDATE', [one.id]);
        await soon(report(wamid, 'failed', CANNOT));
      });
      expect((await rows(one.id))[0].state).toBe('armed');
      for (let i = 0; i < 2; i++) await startAgain();
      expect((await rows(one.id)).map((row) => row.state)).toEqual(['waiting']);
      await run(one.id);
      expect(sent).toHaveLength(1);
    });

    it('failed reports that arrive a day late start nothing any more', async () => {
      const broadcast = await campaign(rule(await template())), who = await person(broadcast);
      await report(who.wamid, 'failed', CANNOT, a.accountId, Date.now() - 25 * 3_600_000);
      await never(who.id, 'expired');
    });
  });

  describe('flow, store rule and order message', () => {
    it('armed after the send, started by the report: one SMS with the values frozen at the send, which are then gone', async () => {
      const one = await contact(), wamid = await whatsapp(one.chat), p = plan(one.id, rule(await template()));
      expect(await armFallback(p, wamid)).toBe(true);
      expect(await armFallback(p, wamid)).toBe(false);
      const [armed] = await rows(one.id);
      expect(armed).toMatchObject({ state: 'armed', values: p.values });
      expect(await jobs(armed.id)).toEqual([]);
      await q("UPDATE contacts SET name='Somebody else' WHERE id=$1", [one.id]);
      await report(wamid, 'failed', CANNOT);
      await run(one.id);
      expect(sent).toEqual([{ to: one.phone, text: 'Hi Asha, your order is on its way' }]);
      expect(await rows(one.id)).toMatchObject([{ state: 'done', values: null, step: 'accepted' }]);
    });

    it('the failed report was faster than arm: one SMS; the delivered one: none', async () => {
      const one = await contact(), wamid = await whatsapp(one.chat), two = await contact(), other = await whatsapp(two.chat), r = rule(await template());
      await report(wamid, 'failed', CANNOT);
      expect(await armFallback(plan(one.id, r), wamid)).toBe(true);
      await run(one.id);
      expect(sent).toHaveLength(1);
      await report(other, 'delivered');
      expect(await armFallback(plan(two.id, r), other)).toBe(false);
      // Failed and then delivered, both before arm: the status still says failed.
      const three = await contact(), late = await whatsapp(three.chat);
      await report(late, 'failed', CANNOT);
      await report(late, 'delivered');
      expect(await armFallback(plan(three.id, r), late)).toBe(false);
      expect([...await rows(two.id), ...await rows(three.id)]).toEqual([]);
    });

    it('arm and the report at the same moment: always exactly one waits', async () => {
      const r = rule(await template());
      for (let i = 0; i < 12; i++) {
        const one = await contact(), wamid = await whatsapp(one.chat);
        await Promise.all([armFallback(plan(one.id, r), wamid), report(wamid, 'failed', CANNOT)]);
        const made = await rows(one.id);
        expect(made.map((row) => row.state)).toEqual(['waiting']);
        expect(await jobs(made[0].id)).toHaveLength(1);
      }
    });

    it('nothing is armed for a message that is not stored, and a code that allows none ends an armed one', async () => {
      const r = rule(await template()), one = await contact();
      expect(await armFallback(plan(one.id, r), `wamid.${randomUUID()}`)).toBe(false);
      const wamid = await whatsapp(one.chat);
      await armFallback(plan(one.id, r), wamid);
      await report(wamid, 'failed', 131047);
      expect(await rows(one.id)).toMatchObject([{ state: 'stopped', stop_reason: 'code_not_allowed', values: null }]);
      await report(wamid, 'failed', CANNOT);
      expect((await rows(one.id))[0].state).toBe('stopped');
    });

    it('a refusal at the send: only Meta\'s own clear one with an allowed code, and only with its refused send record', async () => {
      const r = rule(await template());
      const refusal = (code: number, httpStatus = 400) => new MetaApiError('refused', { code, httpStatus });
      for (const error of [refusal(131047), refusal(CANNOT, 500), refusal(LIMIT), new UncertainDispatchError(), new Error('131026'), null])
        expect(await fallBackOnRefusal(plan((await contact()).id, r), error)).toBe(false);
      const one = await contact(), p = plan(one.id, r);
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'failed')", [a.accountId, `${a.accountId}:${p.sourceKey}`]);
      expect(await fallBackOnRefusal(p, refusal(CANNOT))).toBe(true);
      expect(await fallBackOnRefusal(p, refusal(CANNOT))).toBe(false);
      await run(one.id);
      expect(sent).toHaveLength(1);
      sent = [];
      // The send record says something else by now: sent after all, or not known.
      for (const status of ['accepted', 'unknown', null]) {
        const two = await contact(), other = plan(two.id, r);
        if (status) await q('INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,$3)', [a.accountId, `${a.accountId}:${other.sourceKey}`, status]);
        await fallBackOnRefusal(other, refusal(CANNOT));
        await never(two.id, 'not_failed');
      }
    });

    it('a cart reminder that waited is not sent once the person ordered', async () => {
      const one = await contact(YES), wamid = await whatsapp(one.chat), id = await promo();
      await insert('commerce_event_rules', { account_id: a.accountId, source: 'woocommerce', event: 'checkout_abandoned', enabled: true, template_name: 'cart', delay_minutes: 30, fallback_rule: JSON.stringify(rule(id, {}, PROMO)) });
      vi.stubEnv('WOOCOMMERCE_CART_ENABLED', 'true');
      const cart = await insert('commerce_events', { account_id: a.accountId, source: 'woocommerce', event: 'checkout_abandoned', dedupe_key: randomUUID(), contact_id: one.id, status: 'sent' });
      await armFallback(plan(one.id, rule(id, { marketing: true }, PROMO), { kind: 'store_rule', sourceId: cart, sourceKey: `commerce:${cart}`, values: { values: { who: 'Asha' }, stop_links: ['stop'], customer_values: [] } }), wamid);
      await report(wamid, 'failed', CANNOT);
      await q("INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,status) VALUES($1,'woocommerce','order_created',$2,$3,'received')", [a.accountId, randomUUID(), one.id]);
      await atHour(12, () => never(one.id, 'ordered'));
    });

    it('an error of ours never reaches the caller of arm', async () => {
      const one = await contact(), wamid = await whatsapp(one.chat), log = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await armFallback(plan(randomUUID(), rule(await template())), wamid)).toBe(false);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/Asha|9198765/);
    });
  });

  describe('campaigns', () => {
    it('every code of the table; an unclear person never', async () => {
      const id = await template(), promoId = await promo();
      const plain = await campaign(rule(id)), ticked = await campaign(rule(promoId, { on_marketing_limit: true }, PROMO)), none = await campaign(null);
      const started = async (broadcast: string, code?: number) => { const who = await person(broadcast); await report(who.wamid, 'failed', code); return (await rows(who.id)).length; };
      expect(await started(plain, CANNOT)).toBe(1);
      expect(await started(none, CANNOT)).toBe(0);
      expect([await started(plain, LIMIT), await started(ticked, LIMIT)]).toEqual([0, 1]);
      for (const code of [131050, 130403, 131042, 131048, 131047, 132015, 130472, 131000, 131056, 999999, undefined]) expect(await started(ticked, code), String(code)).toBe(0);
      const who = await person(plain);
      await q("UPDATE broadcast_recipients SET status='failed', error_code=$2, outcome_uncertain_at=now() WHERE id=$1", [who.recipient, CANNOT]);
      await worker((tx) => startCampaignFallbacks(tx, a.accountId, [who.recipient]));
      expect(await rows(who.id)).toEqual([]);
    });

    it('a refusal during the pass starts one too, and "Retry failed" finds nobody', async () => {
      const broadcast = await campaign(rule(await template())), who = await contact();
      const recipientId = await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: broadcast, contact_id: who.id, status: 'pending' });
      await recordFailedRecipient({ accountId: a.accountId, recipientId, errorMessage: 'refused', errorCode: CANNOT });
      // The hook of the next piece calls this in the same transaction.
      await worker((tx) => startCampaignFallbacks(tx, a.accountId, [recipientId]));
      await run(who.id);
      expect(sent).toHaveLength(1);
      await expect(planBroadcastResume(createAdminClient({ accountId: a.accountId, role: 'owner' }), a.accountId, broadcast, 'failed')).rejects.toThrow('no failed recipients to retry');
    });

    it('the campaign\'s own figures are the same with and without a backup, also after its delivery', async () => {
      const figures = async (r: FallbackRule | null) => {
        const broadcast = await campaign(r), who = await person(broadcast), other = await person(broadcast);
        await report(who.wamid, 'failed', CANNOT);
        await report(other.wamid, 'delivered');
        if (r) { await run(who.id); await smsReport(who.id, 'delivered'); }
        const [counts] = await q('SELECT status, total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count FROM broadcasts WHERE id=$1', [broadcast]);
        return { counts, people: await q('SELECT status, error_code FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY status', [broadcast]), line: await summary(broadcast) };
      };
      const without = await figures(null), with_ = await figures(rule(await template()));
      expect(with_.counts).toEqual(without.counts);
      expect(with_.people).toEqual(without.people);
      expect(without.line).toEqual({ waiting: 0, sent: 0, delivered: 0, failed: 0, needs_review: 0, not_sent: 0 });
      expect(with_.line).toEqual({ waiting: 0, sent: 1, delivered: 1, failed: 0, needs_review: 0, not_sent: 0 });
    });

    it('never more than the campaign\'s maximum, also with several workers at once', async () => {
      const broadcast = await campaign(rule(await template()), { fallback_max: 2 });
      const people = [];
      for (let i = 0; i < 5; i++) { const who = await person(broadcast); await report(who.wamid, 'failed', CANNOT); people.push(who); }
      expect(await summary(broadcast)).toMatchObject({ waiting: 5, sent: 0 });
      await Promise.all(people.map((who) => run(who.id)));
      expect(sent).toHaveLength(2);
      expect((await Promise.all(people.map((who) => rows(who.id)))).flat().filter((r) => r.stop_reason === 'limit_reached')).toHaveLength(3);
      expect(await summary(broadcast)).toMatchObject({ waiting: 0, sent: 2, not_sent: 3 });
    });

    it('one SMS per person and campaign: a number on several lines of a file, and two contacts that were merged; another campaign has its own', async () => {
      const r = rule(await template()), broadcast = await campaign(r), one = await person(broadcast), merged = await person(broadcast), wamid = await whatsapp(one.chat);
      await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: broadcast, contact_id: one.id, status: 'sent', whatsapp_message_id: wamid });
      const other = await campaign(r), second = await whatsapp(one.chat);
      await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: other, contact_id: one.id, status: 'sent', whatsapp_message_id: second });
      for (const id of [one.wamid, merged.wamid, wamid, second]) await report(id, 'failed', CANNOT);
      await q('UPDATE message_fallbacks SET contact_id=$2 WHERE contact_id=$1', [merged.id, one.id]);
      const all = await rows(one.id);
      expect(all).toHaveLength(4);
      await Promise.all(all.map(async ({ id }) => { const [job] = await jobs(id); return withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, job.payload, TURN), job.id); }));
      expect((await rows(one.id)).map((row) => row.stop_reason).sort()).toEqual(['already_sent', 'already_sent', null, null]);
      expect(sent).toHaveLength(2);
      expect(await summary(broadcast)).toMatchObject({ sent: 1, not_sent: 2 });
    });

    it('the last place is taken by another worker that has not committed yet: waited for, then none is left', async () => {
      const broadcast = await campaign(rule(await template()), { fallback_max: 1 }), one = await person(broadcast), two = await person(broadcast);
      for (const who of [one, two]) await report(who.wamid, 'failed', CANNOT);
      const other = await fixtureOwnerPool().connect();
      try {
        await other.query('BEGIN');
        await other.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`fallback:${broadcast}`]);
        await other.query("UPDATE message_fallbacks SET state='running' WHERE contact_id=$1", [one.id]);
        const running = run(two.id);
        await new Promise((resolve) => setTimeout(resolve, 700));
        await other.query('COMMIT');
        await running;
      } finally { await other.query('ROLLBACK'); other.release(); }
      expect(sent).toEqual([]);
      expect(await rows(two.id)).toMatchObject([{ state: 'stopped', stop_reason: 'limit_reached' }]);
    });

    describe('an earlier attempt of the same person', () => {
      /** Attempt B, after "Retry failed": Meta accepts it and then refuses it for its marketing limit. */
      const again = async (broadcast: string, who: Awaited<ReturnType<typeof person>>) => {
        await prepareFailedRetry(a.accountId, broadcast, randomUUID());
        const wamid = await whatsapp(who.chat, broadcast);
        await q("UPDATE broadcast_recipients SET status='sent', whatsapp_message_id=$2, error_code=NULL, error_message=NULL WHERE id=$1", [who.recipient, wamid]);
        await report(wamid, 'failed', LIMIT);
        expect((await rows(who.id)).map((row) => row.state)).toEqual(['waiting']);
      };
      const ticked = async () => campaign(rule(await promo(), { on_marketing_limit: true, marketing: true }, PROMO));

      it.each(['delivered', 'read'])('was reported failed and then %s: no SMS', async (late) => {
        const broadcast = await ticked(), who = await person(broadcast, YES);
        await report(who.wamid, 'failed', 131000);
        await report(who.wamid, late);
        await again(broadcast, who);
        await atHour(12, () => never(who.id, 'delivered_after_all'));
      });

      it('certainly failed too, or a message of another campaign was delivered: the SMS goes', async () => {
        const broadcast = await ticked(), who = await person(broadcast, YES);
        await report(who.wamid, 'failed', 131000);
        await report(await whatsapp(who.chat, await campaign(null)), 'delivered');
        await again(broadcast, who);
        await atHour(12, () => run(who.id));
        expect(sent).toHaveLength(1);
      });

      it.each(['cleared', 'still there'])('failed for a temporary reason, and "Retry failed" was refused at once as 131026 (old message id %s): the SMS goes, but not once the old one arrives', async (id) => {
        const broadcast = await campaign(rule(await template()));
        const refusedAgain = async () => {
          const who = await person(broadcast);
          await report(who.wamid, 'failed', 131000);
          if (id === 'cleared') await prepareFailedRetry(a.accountId, broadcast, randomUUID());
          await recordFailedRecipient({ accountId: a.accountId, recipientId: who.recipient, errorMessage: 'refused', errorCode: CANNOT });
          expect((await rows(who.id)).map((row) => row.state)).toEqual(['waiting']);
          return who;
        };
        const one = await refusedAgain(), two = await refusedAgain(), three = await refusedAgain();
        await run(one.id);
        expect(sent).toEqual([{ to: one.phone, text: 'Hi Asha, your order is on its way' }]);
        sent = [];
        await report(two.wamid, 'delivered');
        await never(two.id, 'delivered_after_all');
        // The old message does not say that it failed: no proof.
        if (id === 'cleared') return;
        await q("UPDATE messages SET status='sent', error_code=NULL WHERE message_id=$1", [three.wamid]);
        await never(three.id, 'not_failed');
      });

      it.each(['the campaign page', 'Needs review', 'Needs review, before the person was marked'])('was unclear and marked as not sent on %s: nobody knows, no SMS', async (where) => {
        const broadcast = await ticked(), who = await contact(YES), wamid = await whatsapp(who.chat, broadcast), flagged = !where.endsWith('marked');
        const recipient = await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: broadcast, contact_id: who.id, status: flagged ? 'failed' : 'pending', outcome_uncertain_at: flagged ? new Date() : null });
        const key = broadcastIntentKey(broadcast, recipient, who.phone);
        const intent = await insert('outbound_intents', { account_id: a.accountId, idempotency_key: `${a.accountId}:${key}`, status: 'unknown' });
        const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
        if (where === 'the campaign page') await withTenant(admin, (tx) => reconcileBroadcastRecipients(tx, { ...admin, broadcastId: broadcast, recipientIds: [recipient], resolution: 'not_sent' }));
        else await resolveNeedsReview(admin, intent, 'send_again');
        // "Retry failed" (or Resume) claims the same send record again, which wipes the note on it.
        await dispatchOnce(a.accountId, key, async () => ({ messageId: wamid }), { retryRejected: true });
        expect(await q('SELECT status, last_error FROM outbound_intents WHERE id=$1', [intent])).toEqual([{ status: 'accepted', last_error: null }]);
        await q("UPDATE broadcast_recipients SET status='sent', whatsapp_message_id=$2, error_message=NULL WHERE id=$1", [recipient, wamid]);
        await report(wamid, 'failed', LIMIT);
        await atHour(12, () => never(who.id, 'earlier_unclear'));
      });
    });

    it('Meta moved the WhatsApp template to marketing after the campaign was made, or it is gone: a service SMS no more, a promotional one goes', async () => {
      const service = rule(await template()), promotional = rule(await promo(), {}, PROMO);
      for (const template_name of ['offer', 'deleted']) {
        const who = await failed({ rule: service, campaign: { template_name } });
        await never(who.id, 'not_promotional');
        const two = await failed({ rule: promotional, campaign: { template_name }, contact: YES });
        await atHour(12, () => run(two.id));
        expect(sent).toHaveLength(1);
        sent = [];
      }
      // An A/B test: the template of the person's own version counts.
      const broadcast = await campaign(service);
      const version = (position: number, template_name: string) => insert('broadcast_variants', { account_id: a.accountId, broadcast_id: broadcast, position, template_name });
      for (const [position, name, reason] of [[1, 'promo', null], [2, 'offer', 'not_promotional']] as const) {
        const variant = await version(position, name), who = await person(broadcast);
        await q('UPDATE broadcast_recipients SET variant_id=$2 WHERE id=$1', [who.recipient, variant]);
        await report(who.wamid, 'failed', CANNOT);
        if (reason) { await never(who.id, reason); continue; }
        await run(who.id);
        expect(sent).toHaveLength(1);
        sent = [];
      }
    });

    it('promotional backups have a lane of their own', async () => {
      const lane = async (r: FallbackRule) => { const who = await failed({ rule: r }); return (await q("SELECT lane_key FROM jobs WHERE payload->>'fallbackId'=$1", [(await rows(who.id))[0].id]))[0].lane_key; };
      expect(await lane(rule(await template()))).toBe(`fallback:${a.accountId}`);
      expect(await lane(rule(await promo(), { marketing: true }, PROMO))).toBe(`fallback:promo:${a.accountId}`);
    });

    it('cancelled: stops; paused: waits; deleted: stops', async () => {
      const one = await failed(), two = await failed(), three = await failed();
      await q("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [one.broadcast]);
      await never(one.id, 'campaign_cancelled');
      await q("UPDATE broadcasts SET status='paused' WHERE id=$1", [two.broadcast]);
      await expect(run(two.id)).rejects.toBeInstanceOf(JobHeldError);
      expect((await rows(two.id))[0].state).toBe('waiting');
      await q('DELETE FROM broadcasts WHERE id=$1', [three.broadcast]);
      await never(three.id, 'source_gone');
      await q("UPDATE broadcasts SET status='sent' WHERE id=$1", [two.broadcast]);
      await run(two.id);
      expect(sent).toHaveLength(1);
    });

    it('a campaign to people who had not completed a form: who has completed it since gets no SMS, the others do', async () => {
      const form = await insert('whatsapp_forms', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Survey', category: 'OTHER', definition: '{}', status: 'published' });
      const campaign = { audience_filter: JSON.stringify({ skipIfFormCompleted: { ids: [form], ever: true } }) };
      const done = await failed({ campaign }), open = await failed({ campaign });
      await insert('whatsapp_form_sessions', { account_id: a.accountId, flow_token: 'f'.repeat(64), form_id: form, contact_id: done.id, expires_at: new Date(Date.now() + 86_400_000), completed_at: new Date() });
      await never(done.id, 'source_stopped');
      await run(open.id);
      expect(sent).toHaveLength(1);
    });

    it('a campaign to people who had not paid: who has ordered since gets no SMS, the others do', async () => {
      const unpaid = { audience_filter: JSON.stringify({ skipIfPaidSince: [] }) };
      const paid = await failed({ campaign: unpaid }), open = await failed({ campaign: unpaid }), other = await failed();
      for (const who of [paid, other]) await insert('orders', { account_id: a.accountId, source: 'storefront', currency: 'INR', subtotal_minor: 100, shipping_minor: 0, tax_minor: 0,
        tax_inclusive: true, total_minor: 100, status: 'paid', priced_at: new Date(), paid_at: new Date(), contact_id: who.id });
      await never(paid.id, 'ordered');
      await run(open.id);
      await run(other.id);
      expect(sent).toHaveLength(2);
    });

    it('a campaign for people who opted in: who stopped or has no opt-in any more gets no SMS of any kind and no email, the others do (backlog 72)', async () => {
      const optedIn = { audience_filter: JSON.stringify({ type: 'all', onlyOptedIn: true }) }, yes = { opted_in_at: new Date() };
      const stays = await failed({ campaign: optedIn, contact: yes }), stopped = await failed({ campaign: optedIn, contact: yes });
      const cleared = await failed({ campaign: optedIn, contact: yes }), plain = await failed({ contact: yes });
      for (const who of [stopped, plain]) await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [who.id]);
      await q('UPDATE contacts SET opted_in_at=NULL WHERE id=$1', [cleared.id]);
      const [{ id }] = await rows(stopped.id);
      expect((await fallbackTx(a.accountId, (tx) => checkFallback(tx, a.accountId, id, 'email')))?.verdict).toEqual({ stop: 'source_stopped' });
      for (const who of [stopped, cleared]) await never(who.id, 'source_stopped');
      for (const who of [stays, plain]) await run(who.id);
      expect(sent).toHaveLength(2);
    });

    it('the WhatsApp message is not in the chat any more: no proof, no SMS', async () => {
      const who = await failed();
      await q('DELETE FROM messages WHERE message_id=$1', [who.wamid]);
      await never(who.id, 'not_failed');
    });
  });

  describe('one SMS at most', () => {
    it('two workers at the same moment: one call, and the row ends as accepted', async () => {
      const who = await failed();
      reply = async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return took(); };
      const ends = await Promise.allSettled([run(who.id), run(who.id)]);
      expect(sent).toHaveLength(1);
      expect(ends.some((end) => end.status === 'fulfilled')).toBe(true);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'accepted' }]);
    });

    it('a worker that stopped during the call: unclear, never sent again by itself; "Send again" sends one more and settles it', async () => {
      const who = await failed(), [row] = await rows(who.id);
      reply = () => ({ ok: false, error: 'timeout' });
      await expect(run(who.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      await expect(run(who.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(sent).toHaveLength(1);
      expect(await rows(who.id)).toMatchObject([{ state: 'running', step: 'unclear' }]);
      expect(await summary(who.broadcast)).toMatchObject({ needs_review: 1, sent: 0, waiting: 0 });
      const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
      const open = await listNeedsReview(admin, { kind: 'sms' });
      expect(open.items).toMatchObject([{ kind: 'sms', contact: { id: who.id }, can_send_again: true }]);
      await resolveNeedsReview(admin, open.items[0].id, 'send_again');
      const again = (await jobs(row.id)).filter((job) => job.payload.fallbackId === row.id);
      reply = took;
      await withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, again.at(-1)!.payload, TURN), again.at(-1)!.id);
      expect(sent).toHaveLength(2);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'accepted' }]);
    });

    it('unclear, and WhatsApp was delivered after all: "Send again" sends nothing', async () => {
      const who = await failed();
      reply = () => ({ ok: false, error: 'timeout' });
      await expect(run(who.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      await report(who.wamid, 'read');
      const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
      await resolveNeedsReview(admin, (await listNeedsReview(admin, { kind: 'sms' })).items[0].id, 'send_again');
      await run(who.id);
      expect(sent).toHaveLength(1);
      expect(await rows(who.id)).toMatchObject([{ state: 'stopped', stop_reason: 'delivered_after_all', step: 'skipped' }]);
    });

    it('unclear for over a day: "Send again" is not offered, promises nothing and only ends it', async () => {
      const who = await failed();
      reply = () => ({ ok: false, error: 'timeout' });
      await expect(run(who.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      await q("UPDATE message_fallbacks SET expires_at=now() - interval '1 minute' WHERE contact_id=$1", [who.id]);
      const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
      const { items } = await listNeedsReview(admin, { kind: 'sms' });
      expect(items).toMatchObject([{ contact: { id: who.id }, can_send_again: false }]);
      expect(await resolveNeedsReview(admin, items[0].id, 'send_again')).toMatchObject({ requeued: false });
      await run(who.id);
      expect(sent).toHaveLength(1);
      expect(await smsOf(who.id)).toMatchObject([{ status: 'skipped', reason_code: 'waited_too_long' }]);
      expect(await rows(who.id)).toMatchObject([{ state: 'stopped', stop_reason: 'expired', step: 'skipped' }]);
    });

    it('an erasure of the contact meets the last check before the call: no deadlock, and the other SMS of the workspace go on', async () => {
      const who = await failed();
      reply = () => answer(429, { RestException: { Status: 429 } });
      await expect(run(who.id)).rejects.toThrow('SMS provider busy');
      const [sms] = await smsOf(who.id);
      reply = took;
      let sending: Promise<unknown> = Promise.resolve();
      await whileHeld(who.id, async (other) => {
        // The order of the cascade: the chat first, the SMS after it.
        await other.query('DELETE FROM messages WHERE message_id=$1', [who.wamid]);
        sending = sendSms({ accountId: a.accountId, messageId: sms.id, values: { who: 'Asha' }, customerValues: [] }, TURN).catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect((await other.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS free", [`sms:${a.accountId}`])).rows).toEqual([{ free: true }]);
        await other.query('DELETE FROM sms_messages WHERE id=$1', [sms.id]);
        await other.query('DELETE FROM contacts WHERE id=$1', [who.id]);
        await other.query('COMMIT');
      });
      expect(await sending).toBeNull();
      expect(sent).toHaveLength(1);
    });

    it('marked as sent under Needs review: the hourly sweep tells the backup, and nothing is sent', async () => {
      const who = await failed();
      reply = () => ({ ok: false, error: 'timeout' });
      await expect(run(who.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
      await resolveNeedsReview(admin, (await listNeedsReview(admin, { kind: 'sms' })).items[0].id, 'was_sent');
      expect(await sweepFallbacks(a.accountId)).toBe(1);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'accepted' }]);
      await run(who.id);
      expect(sent).toHaveLength(1);
    });

    it('a delivery report of the SMS settles the step; a lost job is ended by the sweep and never sent', async () => {
      const who = await failed(), two = await failed(), three = await failed();
      await run(who.id);
      await smsReport(who.id, 'delivered');
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'delivered' }]);
      await run(two.id);
      await smsReport(two.id, 'failed');
      expect(await rows(two.id)).toMatchObject([{ state: 'done', step: 'failed' }]);
      expect(await sweepFallbacks(a.accountId)).toBe(0);
      await q("UPDATE jobs SET status='failed' WHERE id=$1", [(await jobs((await rows(three.id))[0].id))[0].id]);
      await q('ALTER TABLE message_fallbacks DISABLE TRIGGER set_updated_at');
      try { await q("UPDATE message_fallbacks SET updated_at=now() - interval '2 hours', due_at=now() - interval '2 hours' WHERE contact_id=$1", [three.id]); } finally { await q('ALTER TABLE message_fallbacks ENABLE TRIGGER set_updated_at'); }
      expect(await sweepFallbacks(a.accountId)).toBe(1);
      expect(await rows(three.id)).toMatchObject([{ state: 'stopped', stop_reason: 'interrupted' }]);
      expect(sent).toHaveLength(2);
    });

    it('"too many calls" is tried again by the job, and its last turn ends it as failed', async () => {
      const who = await failed();
      reply = () => answer(429, { RestException: { Status: 429 } });
      await expect(run(who.id)).rejects.toThrow('SMS provider busy');
      // Two hours in the queue: the sweep leaves an SMS alone whose job still waits.
      await q('ALTER TABLE sms_messages DISABLE TRIGGER set_updated_at');
      try { await q("UPDATE sms_messages SET updated_at=now() - interval '2 hours' WHERE contact_id=$1", [who.id]); } finally { await q('ALTER TABLE sms_messages ENABLE TRIGGER set_updated_at'); }
      expect(await settleAbandonedSms(a.accountId)).toBe(0);
      reply = took;
      await run(who.id);
      expect(sent).toHaveLength(2);
      expect(await rows(who.id)).toMatchObject([{ state: 'done', step: 'accepted' }]);
      const two = await failed();
      reply = () => answer(429, { RestException: { Status: 429 } });
      await run(two.id, { attempts: 5, maxAttempts: 5 });
      expect(await rows(two.id)).toMatchObject([{ state: 'done', step: 'failed' }]);
    });
  });

  describe('who gets none', () => {
    it('no consent, stopped, blocked, no Indian mobile number', async () => {
      const id = await promo(), r = rule(id, { marketing: true }, PROMO);
      for (const [extra, reason] of [[{}, 'no_consent'], [{ ...YES, sms_opted_out_at: new Date() }, 'opted_out'], [{ ...YES, blocked_at: new Date() }, 'contact_blocked'], [{ ...YES, phone: '6581234567' }, 'no_phone']] as const) {
        const who = await failed({ rule: r, contact: extra });
        await atHour(12, () => never(who.id, reason));
      }
    });

    it('the person has written since', async () => {
      const who = await failed();
      await insert('messages', { account_id: a.accountId, conversation_id: who.chat, sender_type: 'customer', content_type: 'text', content_text: 'hi', message_id: `wamid.${randomUUID()}`, status: 'delivered', created_at: new Date(Date.now() + 1000) });
      await never(who.id, 'person_replied');
    });

    it('a marketing message never goes by a service template, which would pass by consent and hours; nor the marketing limit', async () => {
      const who = await failed({ rule: rule(await template(), { marketing: true }) });
      await never(who.id, 'not_promotional');
      const two = await failed({ rule: rule(await template(), { on_marketing_limit: true }), code: LIMIT });
      await never(two.id, 'not_promotional');
    });

    it('the person was archived: nothing for a marketing message or after the marketing limit, and still a notice (A07)', async () => {
      const id = await promo(), now = { ...YES, archived_at: new Date() };
      const campaign = await failed({ rule: rule(id, { marketing: true }, PROMO), contact: now });
      const limit = await failed({ rule: rule(id, { on_marketing_limit: true }, PROMO), contact: now, code: LIMIT });
      await atHour(12, async () => { await never(campaign.id, 'source_stopped'); await never(limit.id, 'source_stopped'); });
      const notice = await failed({ contact: { archived_at: new Date() } });
      await run(notice.id);
      expect(sent).toHaveLength(1);
    });

    it('an archived template, one of another workspace, the switch off, a workspace without SMS connection', async () => {
      const id = await template();
      const one = await failed({ rule: rule(id) });
      await q('UPDATE sms_templates SET archived_at=now() WHERE id=$1', [id]);
      await never(one.id, 'template_archived');
      const two = await failed({ rule: rule(await template({}, b)) });
      await never(two.id, 'template_missing');
      const three = await failed();
      vi.stubEnv('SEND_FALLBACK_ENABLED', 'false');
      await never(three.id, 'switched_off');
      vi.stubEnv('SEND_FALLBACK_ENABLED', 'true');
      const four = await failed();
      await q('DELETE FROM sms_connections WHERE account_id=$1', [a.accountId]);
      await never(four.id, 'not_connected');
    });

    it('a promotional one waits for 10:00, is checked again then, and does not go when that is too late', async () => {
      const r = rule(await promo(), { marketing: true }, PROMO);
      const who = await failed({ rule: r, contact: YES }), two = await failed({ rule: r, contact: YES }), three = await failed({ rule: r, contact: YES });
      await q("UPDATE message_fallbacks SET expires_at=now() + interval '3 days' WHERE contact_id=ANY($1::uuid[])", [[who.id, two.id]]);
      for (const one of [who, two]) {
        const held = await atHour(23, () => run(one.id).catch((error) => error));
        expect(held).toBeInstanceOf(JobHeldError);
        expect(new Date(held.until).toISOString().slice(11, 16)).toBe('04:30');
        expect(await rows(one.id)).toMatchObject([{ state: 'running', step: 'queued' }]);
      }
      await report(two.wamid, 'delivered');
      await atHour(12, () => run(who.id));
      await atHour(12, () => run(two.id));
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toMatch(/^Sale for Asha\. Stop: https:\/\/app\.test\/u\//);
      expect(await rows(two.id)).toMatchObject([{ state: 'stopped', stop_reason: 'delivered_after_all', step: 'skipped' }]);
      await q("UPDATE message_fallbacks SET expires_at=now() + interval '10 minutes' WHERE contact_id=$1", [three.id]);
      await atHour(23, () => run(three.id));
      expect(await rows(three.id)).toMatchObject([{ state: 'stopped', stop_reason: 'expired' }]);
      expect(sent).toHaveLength(1);
    });

    it('the weekly limit: the place of the message it replaces, never a second one, and a place it took itself goes back', async () => {
      vi.stubEnv('SEND_GUARD_ENABLED', 'true');
      await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end,weekly_marketing_limit) VALUES($1,false,1260,540,1)', [a.accountId]);
      const r = rule(await promo(), { marketing: true }, PROMO);
      const place = (who: { id: string }, key: string) => q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at) VALUES($1,$2,$3,'campaign',now() - interval '3 days')", [a.accountId, who.id, key]);
      // Yesterday's failures: atHour can set the clock of this process back to this morning.
      const failed = async (options: Parameters<typeof failedNow>[0]) => { const who = await failedNow(options); await q("UPDATE message_fallbacks SET due_at=now() - interval '1 day' WHERE contact_id=$1", [who.id]); return who; };
      const places = (who: { id: string }) => q('SELECT guard_key FROM send_guard_ledger WHERE contact_id=$1', [who.id]);
      const who = await failed({ rule: r, contact: YES }), key = broadcastGuardKey(who.broadcast, who.recipient);
      await place(who, key);
      await atHour(12, () => run(who.id));
      expect(sent).toHaveLength(1);
      expect(await places(who)).toEqual([{ guard_key: key }]);
      sent = [];
      const two = await failed({ rule: r, contact: YES });
      await place(two, 'flow:another-message');
      await atHour(12, () => never(two.id, 'marketing_limit'));
      const three = await failed({ rule: r, contact: { ...YES, name: 'www.bad.example' } });
      await atHour(12, () => run(three.id));
      expect(await rows(three.id)).toMatchObject([{ state: 'done', step: 'failed' }]);
      expect([sent, await places(three)]).toEqual([[], []]);
      // The place of the message it replaces is not the backup's to give back.
      const four = await failed({ rule: r, contact: { ...YES, name: 'www.bad.example' } }), taken = broadcastGuardKey(four.broadcast, four.recipient);
      await place(four, taken);
      await atHour(12, () => run(four.id));
      expect([sent, await places(four)]).toEqual([[], [{ guard_key: taken }]]);
      // "Too many calls" first: the place it took then goes back too, whether the provider refuses the second turn or no turn is left.
      const busy = () => answer(429, { RestException: { Status: 429 } });
      for (const [end, turn, step] of [[() => answer(400, { RestException: { Status: 400, Message: 'refused' } }), TURN, 'failed'], [busy, { attempts: 5, maxAttempts: 5 }, 'failed']] as const) {
        const five = await failed({ rule: r, contact: YES }), theirs = await failed({ rule: r, contact: YES }), kept = broadcastGuardKey(theirs.broadcast, theirs.recipient);
        await place(theirs, kept);
        for (const one of [five, theirs]) {
          reply = busy;
          await expect(atHour(12, () => run(one.id))).rejects.toThrow('SMS provider busy');
          expect(await places(one)).toHaveLength(1);
          reply = end;
          await atHour(12, () => run(one.id, turn));
          expect(await rows(one.id)).toMatchObject([{ state: 'done', step }]);
        }
        expect([await places(five), await places(theirs)]).toEqual([[], [{ guard_key: kept }]]);
      }
    });
  });

  describe('workspaces, saving, erasure and retention', () => {
    it('a report of another workspace with the same message id touches nothing', async () => {
      const broadcast = await campaign(rule(await template())), who = await person(broadcast), one = await contact(), wamid = await whatsapp(one.chat);
      await armFallback(plan(one.id, rule(await template())), wamid);
      for (const id of [who.wamid, wamid]) for (const status of ['failed', 'delivered']) await report(id, status, status === 'failed' ? CANNOT : undefined, b.accountId, Date.now() - 60_000);
      expect(await rows(who.id)).toEqual([]);
      expect((await rows(one.id))[0].state).toBe('armed');
      // Nor does a job of another workspace find the backup.
      await report(who.wamid, 'failed', CANNOT);
      await handleFallbackRunJob(b.accountId, { fallbackId: (await rows(who.id))[0].id }, TURN);
      expect([sent, (await rows(who.id))[0].state]).toEqual([[], 'waiting']);
      expect(await withTenant(b.users.owner.context, async (tx) => (await campaignFallbackSummary(tx, a.accountId, broadcast)).counts)).toMatchObject({ waiting: 0 });
    });

    it('a rule is saved only with a usable template of the workspace, and a promotional one for marketing', async () => {
      const check = (r: FallbackRule) => withTenant(a.users.agent.context, (tx) => checkFallbackRule(tx, a.accountId, r)).catch((error) => (error instanceof FallbackRuleError ? error.code : Promise.reject(error)));
      const id = await template(), promoId = await promo();
      expect(await check(rule(id))).toEqual({ noStopLink: false });
      expect(await check(rule(promoId, { marketing: true }, PROMO))).toEqual({ noStopLink: false });
      expect(await check(rule(promoId, { marketing: true }, { ...PROMO, stop: { type: 'static', value: 'https://app.test/x' } }))).toEqual({ noStopLink: true });
      expect(await check(rule(id, { marketing: true }))).toBe('smsNotPromotional');
      expect(await check(rule(await template({}, b)))).toBe('smsTemplateMissing');
      expect(await check(rule(await template({ archived_at: new Date() })))).toBe('smsTemplateArchived');
      expect(await check(rule(await template({ tested_at: null })))).toBe('smsTemplateUntested');
      expect(await check(rule(await template({ is_code: true })))).toBe('smsTemplateCode');
      expect(await check(rule(id, {}, {}))).toBe('smsNeedsValue');
    });

    it('erasing the contact takes the backup and its values along, and its job then sends nothing', async () => {
      const one = await contact(), wamid = await whatsapp(one.chat);
      await armFallback(plan(one.id, rule(await template())), wamid);
      await report(wamid, 'failed', CANNOT);
      const [row] = await rows(one.id), [job] = await jobs(row.id);
      await runContactErasure(a.accountId, { contactId: one.id, requestedBy: a.users.owner.userId }, randomUUID());
      expect(await q('SELECT 1 FROM message_fallbacks WHERE id=$1', [row.id])).toEqual([]);
      await handleFallbackRunJob(a.accountId, job.payload, TURN);
      expect(sent).toEqual([]);
    });

    it('retention: an armed one after 30 days, an ended one with the SMS rows, never one that is open', async () => {
      const r = rule(await template()), ages: [string, number, boolean][] = [['armed', 31, false], ['armed', 29, true], ['done', 401, false], ['done', 399, true], ['stopped', 401, false], ['waiting', 401, true]];
      const made = [];
      for (const [state, days, stays] of ages) {
        const one = await contact(), wamid = await whatsapp(one.chat);
        await armFallback(plan(one.id, r), wamid);
        await q(`UPDATE message_fallbacks SET state=$2, stop_reason=CASE WHEN $2='stopped' THEN 'expired' END, "values"=NULL, reason_code=131026, due_at=now(), expires_at=now() + interval '1 hour',
          created_at=now() - make_interval(days => $3::int) WHERE contact_id=$1`, [one.id, state, days]);
        made.push({ id: one.id, stays });
      }
      await runDataRetentionSweep();
      for (const [i, { id, stays }] of made.entries()) expect((await rows(id)).length, String(ages[i])).toBe(stays ? 1 : 0);
    });

    it('the switch off changes nothing: no row, no job, no SMS', async () => {
      vi.stubEnv('SEND_FALLBACK_ENABLED', '');
      const broadcast = await campaign(rule(await template())), who = await person(broadcast), one = await contact(), wamid = await whatsapp(one.chat);
      expect(await armFallback(plan(one.id, rule(await template())), wamid)).toBe(false);
      expect(await fallBackOnRefusal(plan(one.id, rule(await template())), new MetaApiError('x', { code: CANNOT, httpStatus: 400 }))).toBe(false);
      for (const id of [who.wamid, wamid]) { await report(id, 'failed', CANNOT); await report(id, 'delivered'); }
      expect(await q('SELECT 1 FROM message_fallbacks WHERE account_id=$1', [a.accountId])).toEqual([]);
      expect(await q("SELECT 1 FROM jobs WHERE type='fallback.run' AND tenant_id=$1", [a.accountId])).toEqual([]);
    });
  });
});
