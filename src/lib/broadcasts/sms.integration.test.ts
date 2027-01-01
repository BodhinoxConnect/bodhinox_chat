/// <reference types="vite/client" />
// v2.3-b on a real PostgreSQL, with a stand-in for Exotel behind safeFetch: an SMS campaign from the route through the worker's own job
// handler to the delivery report. Nothing leaves this process. Only the clock of the passes is changed.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { POST as CREATE } from '@/app/api/broadcasts/sms/route';
import { POST as ESTIMATE } from '@/app/api/broadcasts/sms/estimate/route';
import { POST as RECONCILE } from '@/app/api/whatsapp/broadcast/[id]/reconcile/route';
import { POST as RESUME } from '@/app/api/whatsapp/broadcast/[id]/resume/route';
import { GET as USAGE } from '@/app/api/broadcasts/usage/route';
import { campaignCostComparison } from '@/lib/analytics/campaign-cost';
import { campaignsSource } from '@/lib/analytics/explore/campaigns';
import { failureReport } from '@/lib/analytics/failures';
import { campaignFunnel, conversationStats, runAnalytics, templateDaily } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { campaignDailyRows, campaignSummaryRows, memberCampaignRows } from '@/lib/analytics/reports';
import { previewAudience } from '@/lib/audience/segments';
import { appOrigin } from '@/lib/auth/csrf';
import { outboundMessagesCommitted } from '@/lib/billing/limits';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { finishJob, type Job } from '@/lib/jobs/queue';
import { loadDashboardOperations } from '@/lib/dashboard/operations';
import { countNeedsReview } from '@/lib/needs-review/review';
import { checkSendGuard, MARKETING_LIMIT_SKIP_MESSAGE } from '@/lib/send-guard/guard';
import { smsWorkerTx } from '@/lib/sms/connection';
import { reserveSmsSlot, smsIntervalMs } from '@/lib/sms/pacing';
import { handleSmsReportJob } from '@/lib/sms/reports';
import { sendSms, settleAbandonedSms } from '@/lib/sms/send';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MAX_THROTTLE_RETRIES } from '@/lib/whatsapp/broadcast-core';
import { SMS_PROVIDER_REFUSED_CODE, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { campaignCostStatus } from './cost-cap';
import { CAMPAIGN_LIMITS } from './create-campaign';
import { broadcastChannel, knownChannel } from './instagram';
import { cancelRemainingBroadcast, pauseBroadcast } from './pause';
import { cancelScheduledBroadcast, lockBroadcastDelivery, rescheduleBroadcast, startScheduledNow, unlockBroadcastDelivery } from './schedule';
import { createSmsBroadcast, deliverSmsBroadcast, reopenFailedSmsPeople, SMS_REPORT_STOP_AFTER } from './sms';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const NOON = '12:00:00';
const india = (clock: string) => (clock.includes('T') ? new Date(`${clock}+05:30`) : new Date(`2027-04-13T${clock}+05:30`));
type Answer = { ok: true; status: number; body: string } | { ok: false; error: string };
const answer = (status: number, body: unknown): Answer => ({ ok: true, status, body: JSON.stringify(body) });
const took = () => answer(200, { SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } });
const refusal = (code: number) => answer(400, { RestException: { Code: code } });

it('a campaign of a channel this release does not know is refused, never sent as WhatsApp', () => {
  expect(['whatsapp', 'instagram', 'sms'].map(knownChannel)).toEqual(['whatsapp', 'instagram', 'sms']);
  expect(() => knownChannel('rcs')).toThrow('Unknown campaign channel');
});

describe.skipIf(!fixtureDatabaseUrls())('SMS campaigns (v2.3-b, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, connection: string, numbers = 0;
  const ids = {} as Record<'promo' | 'service' | 'stop', string>;
  /** The numbers the provider was asked to send to, in order, and what it answers. */
  let sent: string[] = [], reply: (to: string, n: number) => Answer | Promise<Answer> = took;

  const template = async (t: TenantFixture, extra: Record<string, unknown> = {}): Promise<string> => {
    const category = (extra.category as string) ?? 'service_implicit';
    const [sender] = await q<{ id: string }>(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,$3) RETURNING id`,
      [t.accountId, `S${randomUUID().slice(0, 8)}`, category === 'promotional' ? 'promotional' : 'service']);
    const all = { account_id: t.accountId, name: `t ${randomUUID().slice(0, 8)}`, body: 'Your shop has news', variables: '[]', dlt_template_id: `11071600000${String(10_000 + numbers++)}`, category, sender_id: sender.id, tested_at: new Date(), ...extra };
    return (await q<{ id: string }>(`INSERT INTO sms_templates(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  };
  const connect = async (t: TenantFixture) => (await q<{ id: string }>("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel',$2,'acme1','in','1234567890123') RETURNING id",
    [t.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]))[0].id;
  const contact = async (columns: Record<string, unknown> = {}, t = a) => {
    const all = { account_id: t.accountId, user_id: t.users.owner.userId, name: 'Priya', phone: `9198765${String(10_000 + numbers++)}`, ...columns };
    return (await q<{ id: string; phone: string }>(`INSERT INTO contacts(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id, phone`, Object.values(all)))[0];
  };
  const YES = { sms_opted_in_at: new Date('2027-01-01') };
  const people = async (n: number, columns: Record<string, unknown> = YES) => { const made = []; for (let i = 0; i < n; i++) made.push(await contact(columns)); return made; };

  const call = async (route: typeof CREATE, path: string, body: unknown, role: FixtureRole, t: TenantFixture, params?: Record<string, string>, options = {}) => {
    const response = await callRoute(route as never, await signedRequest(t.users[role], 'POST', path, body, options), params as never) as Response;
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  /** The template as the wizard shows it now. */
  const seen = async (id: unknown) => (await q('SELECT body, category, variables FROM sms_templates WHERE id=$1', [id]))[0];
  const create = async (body: Record<string, unknown>, role: FixtureRole = 'agent', t = a, options = {}) =>
    call(CREATE, '/api/broadcasts/sms', { name: 'Sale', template: await seen(body.templateId), audience: { type: 'all' }, variables: {}, ...body }, role, t, undefined, options);
  const estimate = (body: Record<string, unknown>, role: FixtureRole = 'agent', t = a) => call(ESTIMATE, '/api/broadcasts/sms/estimate', { audience: { type: 'all' }, ...body }, role, t);
  const campaign = async (templateId: string, extra: Record<string, unknown> = {}, role: FixtureRole = 'agent') => {
    const made = await create({ templateId, ...(templateId === ids.promo ? { optOutInText: true } : {}), ...extra }, templateId === ids.promo ? 'admin' : role);
    expect(made).toMatchObject({ status: 202 });
    return made.body.id as string;
  };
  const resume = (id: string, scope = 'pending', role: FixtureRole = 'agent', t = a) => call(RESUME as never, `/api/whatsapp/broadcast/${id}/resume`, { scope }, role, t, { id });
  const reconcile = (id: string, recipientIds: string[], resolution: string) => call(RECONCILE as never, `/api/whatsapp/broadcast/${id}/reconcile`, { recipientIds, resolution }, 'admin', a, { id });

  const waiting = (id: string) => q<{ id: string; payload: Record<string, unknown>; run_at: Date }>("SELECT id, payload, run_at FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 ORDER BY run_at, id", [id]);
  const at = async <T>(clock: string, work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: india(clock) });
    try { return await work(); } finally { vi.useRealTimers(); }
  };
  /** Runs the campaign's one waiting job, as the worker does, at this time of day in India. */
  const run = async (id: string, clock = NOON, assertLease = () => {}) => {
    const [job, ...more] = await waiting(id);
    expect(job, 'a waiting job').toBeTruthy();
    expect(more).toEqual([]);
    await q("UPDATE jobs SET status='running' WHERE id=$1", [job.id]);
    try {
      await at(clock, () => handleJob({ id: job.id, type: 'broadcast.dispatch', tenant_id: a.accountId, payload: job.payload, attempts: 1, max_attempts: 5, lease_token: randomUUID() } as Job, assertLease));
    } catch (error) { await q("UPDATE jobs SET status='pending' WHERE id=$1", [job.id]); throw error; }
    await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
  };
  const row = async (id: string) => (await q<{ status: string; pause_reason: string | null; total_recipients: number; sent_count: number; delivered_count: number; failed_count: number }>(
    'SELECT status, pause_reason, total_recipients, sent_count, delivered_count, failed_count FROM broadcasts WHERE id=$1', [id]))[0];
  const persons = (id: string) => q<{ id: string; contact_id: string; status: string; error_code: number | null; error_message: string | null; unclear: boolean; template_params: unknown }>(
    'SELECT id, contact_id, status, error_code, error_message, outcome_uncertain_at IS NOT NULL AS unclear, template_params FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at, id', [id]);
  const statuses = async (id: string) => (await persons(id)).map((p) => p.status).sort();
  const messages = (id: string) => q<{ id: string; status: string; reason_code: string | null; provider_message_id: string | null; body: string | null; recipient: string }>(
    "SELECT id, status, reason_code, provider_message_id, body, split_part(intent_key,':',3) AS recipient FROM sms_messages WHERE source_ref=$1 ORDER BY created_at, id", [id]);
  const report = async (id: string, state: string, extra: Record<string, unknown> = {}, index = 0) => {
    const message = (await messages(id))[index];
    await handleSmsReportJob(a.accountId, { connectionId: connection, messageId: message.id, providerMessageId: message.provider_message_id ?? 'sidlate', state, providerCode: null, reason: null, ...extra });
  };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23bc' }));
  }, 120_000);
  beforeEach(async () => {
    // Fixed here: a stop link with a port, as in CI's APP_URL, is refused.
    vi.stubEnv('APP_URL', 'https://app.test');
    vi.stubEnv('SMS_ENABLED', 'true');
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sent = []; reply = took;
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (_url: string, init: { body: string }) => { const to = new URLSearchParams(init.body).get('To')!.slice(1); sent.push(to); return reply(to, sent.length); });
    const both = [[a.accountId, b.accountId]];
    for (const table of ['sms_messages', 'broadcasts', 'outbound_intents', 'send_guard_ledger', 'send_guard_settings', 'sms_templates', 'sms_senders', 'sms_connections', 'contacts'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, both);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])", both);
    await q('DELETE FROM auth_rate_limits');
    connection = await connect(a);
    ids.promo = await template(a, { category: 'promotional', body: 'Sale today. STOP to 56161' });
    ids.service = await template(a);
    ids.stop = await template(a, { category: 'promotional', body: 'Hi {#alphanumeric#}, sale today. Stop: {#url#}', url_host: new URL(appOrigin()).hostname,
      variables: JSON.stringify([{ name: 'name', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }]) });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const STOP_VALUES = { name: { type: 'field', value: 'name' }, stop: { type: 'stop_link' } };

  it('counts who gets it and who is left out by consent and category, and the campaign has exactly those people', async () => {
    await people(2);
    await contact();
    await contact({ ...YES, sms_opted_out_at: new Date() });
    await contact({ ...YES, blocked_at: new Date() });
    await contact({ ...YES, phone: '14155550100' });
    // Singapore: ten digits that would be an Indian stranger's number with 91 in front.
    await contact({ ...YES, phone: '6581234567' });
    await contact({ ...YES, name: null });
    const left = { no_consent: 1, opted_out: 1, contact_blocked: 1, no_phone: 2, missing_value: 0 };
    expect(await estimate({ templateId: ids.promo })).toEqual({ status: 200, body: { total: 8, sendable: 3, left_out: left, over_limit: false, daily_limit: 1000, campaign_daily_limit: 900 } });
    expect((await estimate({ templateId: ids.stop, variables: STOP_VALUES })).body).toMatchObject({ sendable: 2, left_out: { ...left, missing_value: 1 } });
    // Service SMS need no consent.
    expect((await estimate({ templateId: ids.service })).body).toMatchObject({ sendable: 5, left_out: { no_consent: 0, opted_out: 0, contact_blocked: 1, no_phone: 2 } });
    for (const [templateId, n] of [[ids.stop, 2], [ids.service, 5]] as const) {
      const id = await campaign(templateId, templateId === ids.stop ? { variables: STOP_VALUES } : {});
      expect((await persons(id)).length).toBe(n);
      expect((await row(id)).total_recipients).toBe(n);
    }
    const csv = { type: 'csv', csvContacts: [{ phone: '919812340001', values: { ref: 'A1' } }, { phone: '14155550100', values: {} }], consentConfirmed: true };
    // Counting creates no contact; a number nobody knows has no consent on record.
    expect((await estimate({ templateId: ids.service, audience: csv })).body).toMatchObject({ total: 2, sendable: 1, left_out: { no_phone: 1 } });
    expect((await estimate({ templateId: ids.promo, audience: csv })).body).toMatchObject({ total: 2, sendable: 0, left_out: { no_consent: 1, no_phone: 1 } });
    expect(await q("SELECT 1 FROM contacts WHERE phone='919812340001'")).toEqual([]);
    expect(await create({ templateId: ids.service, audience: { ...csv, consentConfirmed: false } })).toMatchObject({ status: 400 });
    expect((await persons(await campaign(ids.service, { audience: csv }))).length).toBe(1);
  });

  it('counts everybody of a large audience, and only those who would get it against the campaign limit, as the create does', async () => {
    await people(4, {});
    await people(2);
    const limits = CAMPAIGN_LIMITS as { recipients: number }, was = limits.recipients;
    limits.recipients = 3;
    try {
      expect((await estimate({ templateId: ids.promo })).body).toMatchObject({ total: 6, sendable: 2, left_out: { no_consent: 4 }, over_limit: false });
      expect((await persons(await campaign(ids.promo))).length).toBe(2);
      await people(2);
      expect((await estimate({ templateId: ids.promo })).body).toMatchObject({ total: 8, sendable: 4, over_limit: true });
      expect(await create({ templateId: ids.promo, optOutInText: true }, 'admin')).toMatchObject({ status: 400 });
    } finally { limits.recipients = was; }
  });

  it('sends the frozen name and an own stop link to each person, once, and finishes; the report moves the counts once', async () => {
    const [one, two] = await people(2);
    const id = await campaign(ids.stop, { variables: STOP_VALUES });
    expect(await broadcastChannel(a.accountId, id)).toBe('sms');
    await q("UPDATE contacts SET name='Changed' WHERE id=$1", [one.id]);
    await run(id);
    expect([...sent].sort()).toEqual([one.phone, two.phone].sort());
    const rows = await messages(id);
    expect(rows.every((m) => new RegExp(`^Hi Priya, sale today\\. Stop: ${appOrigin()}/u/[A-Za-z0-9]{10}$`).test(m.body ?? ''))).toBe(true);
    expect(new Set(rows.map((m) => m.body)).size).toBe(2);
    expect(await row(id)).toEqual({ status: 'sent', pause_reason: null, total_recipients: 2, sent_count: 2, delivered_count: 0, failed_count: 0 });
    expect(await waiting(id)).toEqual([]);
    await report(id, 'delivered');
    await report(id, 'delivered');
    // Late ones: 'accepted' after 'delivered', and a failure after a delivery.
    await report(id, 'accepted');
    await report(id, 'failed', { reason: 'phone_unreachable' });
    expect(await row(id)).toMatchObject({ sent_count: 2, delivered_count: 1, failed_count: 0 });
    await report(id, 'failed', { reason: 'phone_unreachable' }, 1);
    await report(id, 'failed', { reason: 'phone_unreachable' }, 1);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 1, delivered_count: 1, failed_count: 1 });
    expect((await persons(id)).find((p) => p.status === 'failed')).toMatchObject({ error_code: SMS_PROVIDER_REFUSED_CODE, error_message: 'The phone could not be reached', unclear: false });
    // The provider's result is final: "Retry failed" has nobody.
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 0 });
    await run(id);
    expect(sent.length).toBe(2);
  });

  it('a report that comes before the pass has written the person counts once', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    reply = async () => { await report(id, 'delivered', { providerMessageId: 'sidfast' }); return answer(200, { SMSMessage: { Sid: 'sidfast', Status: 'queued' } }); };
    await run(id);
    expect(await statuses(id)).toEqual(['delivered']);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 1, delivered_count: 1, failed_count: 0 });
  });

  it('crash and resume sends once: between two people, after the provider took it, and in the middle of the call', async () => {
    await people(3, {});
    const id = await campaign(ids.service);
    let turns = 0;
    await expect(run(id, NOON, () => { if (sent.length === 1 && ++turns) throw new Error('lease lost'); })).rejects.toThrow('lease lost');
    expect(await statuses(id)).toEqual(['pending', 'pending', 'sent']);
    // The worker died after the answer was stored, but before the SMS row and the person were.
    const [first] = (await persons(id)).filter((p) => p.status === 'sent');
    await q("UPDATE broadcast_recipients SET status='pending', sent_at=NULL WHERE id=$1", [first.id]);
    await q("UPDATE sms_messages SET status='queued', provider_message_id=NULL, accepted_at=NULL WHERE source_ref=$1", [id]);
    // Another one died in the middle of the call.
    const [open] = (await persons(id)).filter((p) => p.id !== first.id);
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a.accountId, `${a.accountId}:broadcast:${id}:${open.id}:sms`]);
    await run(id);
    expect(sent.length).toBe(2);
    const now = await persons(id);
    expect(now.find((p) => p.id === first.id)).toMatchObject({ status: 'sent' });
    expect(now.find((p) => p.id === open.id)).toMatchObject({ status: 'failed', unclear: true, error_message: UNCERTAIN_SEND_MESSAGE });
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 2, failed_count: 1 });
  });

  it('two workers: the second waits for the delivery lock, and even without the lock nobody gets two', async () => {
    await people(3, {});
    const id = await campaign(ids.service);
    const lock = (await lockBroadcastDelivery(a.accountId, id))!;
    expect(lock).toBeTruthy();
    await run(id);
    expect(sent).toEqual([]);
    expect((await waiting(id)).length).toBe(1);
    await unlockBroadcastDelivery(a.accountId, id, lock);
    const pass = () => deliverSmsBroadcast(a.accountId, id, { assertLease: () => {}, pace: async () => {} });
    reply = async () => { await new Promise((resolve) => setTimeout(resolve, 60)); return took(); };
    await at(NOON, () => Promise.all([pass(), pass()]));
    expect(sent.length).toBe(3);
    expect(new Set(sent).size).toBe(3);
    // The slower worker saw calls in progress: once they are answered, nobody is left as unclear.
    expect(await statuses(id)).toEqual(['sent', 'sent', 'sent']);
    expect((await persons(id)).some((p) => p.unclear)).toBe(false);
  });

  it('an unclear person is held for review and never sent again by "Retry failed"; "not sent" lets one more try go, "sent" none', async () => {
    await people(2, {});
    const id = await campaign(ids.service);
    reply = () => ({ ok: false, error: 'timeout' });
    await run(id);
    expect(sent.length).toBe(2);
    expect(await row(id)).toMatchObject({ status: 'failed', failed_count: 2 });
    expect((await persons(id)).every((p) => p.unclear)).toBe(true);
    expect(await countNeedsReview(a.users.admin.context)).toBe(2);
    reply = took;
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 0 });
    await run(id);
    expect(sent.length).toBe(2);
    const [one, two] = await persons(id);
    expect((await reconcile(id, [one.id], 'not_sent')).body).toEqual({ resolved: 1 });
    expect((await reconcile(id, [two.id], 'sent')).body).toEqual({ resolved: 1 });
    const settled = Object.fromEntries((await messages(id)).map((m) => [m.recipient, m.status]));
    expect(settled).toEqual({ [one.id]: 'failed', [two.id]: 'accepted' });
    expect(await countNeedsReview(a.users.admin.context)).toBe(0);
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 1 });
    await run(id);
    expect(sent.length).toBe(3);
    expect(await statuses(id)).toEqual(['sent', 'sent']);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 2, failed_count: 0 });
  });

  it('a delivery report settles an unclear person, who then leaves the review list', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    reply = () => ({ ok: false, error: 'timeout' });
    await run(id);
    await report(id, 'delivered');
    expect((await persons(id))[0]).toMatchObject({ status: 'delivered', unclear: false, error_message: null });
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 1, delivered_count: 1, failed_count: 0 });
    expect(await countNeedsReview(a.users.admin.context)).toBe(0);
  });

  it('consent withdrawn between create and send stops the SMS for good: "Retry failed" does not offer that person', async () => {
    const [stays, leaves] = await people(2);
    const id = await campaign(ids.promo);
    await q('UPDATE contacts SET sms_opted_out_at=now() WHERE id=$1', [leaves.id]);
    await run(id);
    expect(sent).toEqual([stays.phone]);
    expect((await persons(id)).find((p) => p.contact_id === leaves.id)).toMatchObject({ status: 'failed', error_message: 'Stopped promotional SMS', error_code: SMS_PROVIDER_REFUSED_CODE });
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 0 });
    await run(id);
    expect(sent).toEqual([stays.phone]);
    // Service SMS go to somebody who only stopped promotional ones.
    const service = await campaign(ids.service);
    await run(service);
    expect((await row(service)).sent_count).toBe(2);
  });

  it('a value that does not fit, missing consent and a block are final; the weekly limit can be tried again, and pause and resume keep them apart', async () => {
    const variables = JSON.stringify([{ name: 'name', tag: 'alphanumeric' }]);
    const text = await template(a, { category: 'promotional', body: 'Hi {#alphanumeric#}, sale today. STOP to 56161', variables });
    const [fits, badName, noConsent, blocked, limited] = await Promise.all([contact(YES), contact({ ...YES, name: 'Raju 9876543210' }), contact(YES), contact(YES), contact(YES)]);
    const id = (await create({ templateId: text, variables: { name: STOP_VALUES.name }, optOutInText: true }, 'admin')).body.id as string;
    await q('UPDATE contacts SET sms_opted_in_at=NULL WHERE id=$1', [noConsent.id]);
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.id]);
    // As the weekly limit leaves a person.
    await q("UPDATE broadcast_recipients SET status='failed', error_message=$2, error_code=NULL WHERE broadcast_id=$1 AND contact_id=$3", [id, MARKETING_LIMIT_SKIP_MESSAGE, limited.id]);
    await pauseBroadcast(a.users.agent.context, id);
    expect((await resume(id)).body).toMatchObject({ resuming: 4 });
    await run(id);
    const of = async (person: { id: string }) => (await persons(id)).find((p) => p.contact_id === person.id)!;
    expect(await of(badName)).toMatchObject({ status: 'failed', error_code: SMS_PROVIDER_REFUSED_CODE, error_message: 'A value holds a link or a phone number' });
    expect(await of(noConsent)).toMatchObject({ status: 'failed', error_code: SMS_PROVIDER_REFUSED_CODE, error_message: 'No SMS consent on record' });
    expect(await of(blocked)).toMatchObject({ status: 'failed', error_code: SMS_PROVIDER_REFUSED_CODE, error_message: 'Contact is blocked' });
    expect(sent).toEqual([fits.phone]);
    sent = [];
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 1 });
    await run(id);
    expect(sent).toEqual([limited.phone]);
    expect(await row(id)).toMatchObject({ status: 'sent', total_recipients: 5, sent_count: 2, failed_count: 3 });
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 0 });
  });

  it('a template edited while the wizard is open is refused, by the count too: nobody gets a text the member has not read', async () => {
    await people(1, {});
    const old = await seen(ids.service), body = { templateId: ids.service, template: old, clientRequestId: randomUUID() };
    await q("UPDATE sms_templates SET body='Only 10% off today' WHERE id=$1", [ids.service]);
    expect(await create(body)).toMatchObject({ status: 409, body: { code: 'template_changed' } });
    expect(await estimate({ templateId: ids.service, template: old })).toMatchObject({ status: 409, body: { code: 'template_changed' } });
    expect(await create({ templateId: ids.service, template: undefined })).toMatchObject({ status: 400, body: { code: 'campaign_input' } });
    expect(await q('SELECT id FROM broadcasts WHERE account_id=$1', [a.accountId])).toEqual([]);
    // Read again: it goes. "Try again" after a lost answer finds that campaign, also when the template or the time has changed since.
    const made = await create({ ...body, template: await seen(ids.service) });
    expect(made.status).toBe(202);
    expect(await create({ ...body, scheduledAt: '2020-01-01T00:00:00.000Z' })).toEqual({ status: 200, body: made.body });
  });

  it.each([['09:59:00', '2027-04-13T10:00:00'], ['10:00:00', null], ['20:59:50', null], ['21:00:00', '2027-04-14T10:00:00']])('promotional at %s India time', async (clock, until) => {
    await people(1);
    const id = await campaign(ids.promo);
    await run(id, clock);
    expect(sent.length).toBe(until ? 0 : 1);
    if (!until) return;
    expect(await statuses(id)).toEqual(['pending']);
    expect(await row(id)).toMatchObject({ status: 'sending', failed_count: 0 });
    // No SMS row waits, so the hourly sweep has nothing to end.
    expect(await messages(id)).toEqual([]);
    const [next, ...more] = await waiting(id);
    expect(more).toEqual([]);
    expect(next.run_at).toEqual(india(until));
    await run(id, until);
    expect(sent.length).toBe(1);
  });

  it('service SMS go at night, except outside the campaign\'s own send window', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    await run(id, '23:30:00');
    expect(sent.length).toBe(1);
    const windowed = await campaign(ids.service, { sendWindow: { start: 600, end: 1080 } });
    await run(windowed, '23:30:00');
    expect(sent.length).toBe(1);
    expect((await waiting(windowed))[0].run_at).toEqual(india('2027-04-14T10:00:00'));
    await run(windowed, '2027-04-14T10:00:00');
    expect(sent.length).toBe(2);
  });

  it('leaves out who completed the form since, in a campaign to people who had not, also on Retry failed (backlog 180)', async () => {
    vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
    const [done, late, open] = await people(3);
    const [form] = await q<{ id: string }>(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status) VALUES($1,$2,$3,'OTHER','{"version":1,"screens":[]}','published') RETURNING id`, [a.accountId, a.users.owner.userId, randomUUID()]);
    for (const who of [done, late, open]) await q(`INSERT INTO whatsapp_form_sessions(account_id,flow_token,form_id,contact_id,created_at,sent_at,expires_at,whatsapp_message_id)
      VALUES($1,$2,$3,$4,now()-interval '3 days',now()-interval '3 days',now()+interval '1 day',$5)`, [a.accountId, randomUUID().replaceAll('-', '').repeat(2), form.id, who.id, `wamid.${who.id}`]);
    const [segment] = await q<{ id: string }>('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4) RETURNING id',
      [a.accountId, a.users.owner.userId, randomUUID(), JSON.stringify({ conditions: [{ field: 'form_status', formId: form.id, op: 'not_completed', waitHours: 24 }] })]);
    const id = await campaign(ids.promo, { audience: { type: 'segment', segmentId: segment.id } });
    const complete = (who: string) => q('UPDATE whatsapp_form_sessions SET completed_at=now() WHERE contact_id=$1', [who]);
    const of = async (who: string) => (await persons(id)).find((p) => p.contact_id === who);
    const skipped = { status: 'failed', error_message: 'Already completed the form', error_code: -4705 };
    await complete(done.id);
    await run(id);
    expect([...sent].sort()).toEqual([late.phone, open.phone].sort());
    expect(await of(done.id)).toMatchObject(skipped);
    // Refused for the campaign's own fault, so "Retry failed" takes them up again; the skipped person not.
    await q("UPDATE broadcast_recipients SET status='failed', error_code=NULL WHERE broadcast_id=$1 AND contact_id=$2", [id, late.id]);
    await q("UPDATE outbound_intents SET status='failed' WHERE account_id=$1", [a.accountId]);
    await q("UPDATE sms_messages SET status='failed' WHERE contact_id=$1", [late.id]);
    await complete(late.id);
    await reopenFailedSmsPeople(a.accountId, id, randomUUID(), () => {});
    expect(await of(done.id)).toMatchObject(skipped);
    expect(await of(late.id)).toMatchObject({ status: 'pending' });
    await at(NOON, () => deliverSmsBroadcast(a.accountId, id, { assertLease: () => {}, pace: async () => {} }));
    expect(await of(late.id)).toMatchObject(skipped);
    expect(sent).toHaveLength(2);
  });

  it('one weekly limit for WhatsApp and SMS marketing; a refused SMS gives its place back', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end,weekly_marketing_limit) VALUES($1,false,1260,540,1)', [a.accountId]);
    const [whatsapp, fresh] = await people(2);
    const first = await at(NOON, () => checkSendGuard({ accountId: a.accountId, contactId: whatsapp.id, category: 'MARKETING', key: `broadcast:${randomUUID()}:${randomUUID()}`, source: 'campaign' }));
    expect(first).toMatchObject({ kind: 'allow', reserved: true });
    // They wrote on WhatsApp a minute ago: no exception for an SMS.
    const [chat] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,channel) VALUES($1,$2,$3,'whatsapp') RETURNING id", [a.accountId, a.users.owner.userId, whatsapp.id]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)", [a.accountId, chat.id, india('11:59:00')]);
    const id = await campaign(ids.promo);
    reply = () => refusal(40203);
    await run(id);
    expect(sent).toEqual([fresh.phone]);
    expect((await persons(id)).find((p) => p.contact_id === whatsapp.id)).toMatchObject({ status: 'failed', error_message: MARKETING_LIMIT_SKIP_MESSAGE, error_code: null });
    reply = took;
    const next = await campaign(ids.promo);
    await run(next);
    expect(sent).toEqual([fresh.phone, fresh.phone]);
    // Now that SMS took the place, a WhatsApp marketing message is refused too, and so is a third campaign.
    const later = await at(NOON, () => checkSendGuard({ accountId: a.accountId, contactId: fresh.id, category: 'MARKETING', key: `broadcast:${randomUUID()}:${randomUUID()}`, source: 'campaign' }));
    expect(later).toEqual({ kind: 'skip', reason: 'marketing_limit' });
    // A service SMS is not marketing.
    await run(await campaign(ids.service));
    expect(sent.length).toBe(4);
  });

  it('pause stops a pass and resume sends the rest once; cancel ends it', async () => {
    await people(3, {});
    const id = await campaign(ids.service);
    const scope = a.users.agent.context;
    reply = async () => { if (sent.length === 1) await pauseBroadcast(scope, id); return took(); };
    await run(id);
    expect(sent.length).toBe(1);
    expect(await statuses(id)).toEqual(['pending', 'pending', 'sent']);
    expect(await waiting(id)).toEqual([]);
    // An hour or a week later: no row of a person who waits, so nobody is lost to the sweep.
    await settleAbandonedSms(a.accountId);
    expect((await resume(id)).status).toBe(202);
    await run(id);
    expect(sent.length).toBe(3);
    expect(new Set(sent).size).toBe(3);
    const other = await campaign(ids.service);
    reply = async () => { if (sent.length === 4) await cancelRemainingBroadcast(scope, other); return took(); };
    await run(other);
    expect(await statuses(other)).toEqual(['cancelled', 'cancelled', 'sent']);
    expect(await resume(other)).toMatchObject({ status: 409 });
  });

  it('a scheduled campaign waits, moves, starts now and can be cancelled; its people are checked again at the send', async () => {
    await people(1, {});
    const scope = a.users.agent.context, in2h = () => new Date(Date.now() + 2 * 3_600_000).toISOString();
    const id = await campaign(ids.service, { scheduledAt: in2h() });
    expect((await row(id)).status).toBe('scheduled');
    const later = new Date(Date.now() + 5 * 3_600_000);
    await rescheduleBroadcast(scope, id, later.toISOString());
    expect((await waiting(id))[0].run_at).toEqual(later);
    // Its job is gone (retention): "Send now" makes a new one and does not look for a WhatsApp template.
    await q("DELETE FROM jobs WHERE payload->>'broadcastId'=$1", [id]);
    await startScheduledNow(scope, id);
    await run(id);
    expect(sent.length).toBe(1);
    const gone = await campaign(ids.service, { scheduledAt: in2h() });
    expect(await cancelScheduledBroadcast(scope, gone)).toBe(true);
    expect(await waiting(gone)).toEqual([]);
  });

  it('the daily limit holds the campaign until midnight India time and then goes on by itself; a campaign leaves a part of it to other SMS', async () => {
    const [one] = await people(3, {});
    await q('UPDATE sms_connections SET daily_limit=3 WHERE account_id=$1', [a.accountId]);
    const id = await campaign(ids.service);
    await run(id);
    expect(sent.length).toBe(2);
    // The third of today is for the SMS of a flow or a store rule.
    const [flow] = await q<{ id: string }>("INSERT INTO sms_messages(account_id,contact_id,template_id,source,intent_key) VALUES($1,$2,$3,'flow',$4) RETURNING id", [a.accountId, one.id, ids.service, `sms:${randomUUID()}`]);
    expect(await at(NOON, () => sendSms({ accountId: a.accountId, messageId: flow.id, values: {}, customerValues: [] }, { attempts: 1, maxAttempts: 5 }))).toBe('accepted');
    sent.pop();
    expect(await row(id)).toMatchObject({ status: 'sending', sent_count: 2, failed_count: 0 });
    expect((await waiting(id)).map((job) => job.run_at)).toEqual([india('2027-04-14T00:00:00')]);
    // The next day: yesterday's SMS no longer count.
    await q("UPDATE sms_messages SET dispatched_at=now() - interval '1 day' WHERE dispatched_at IS NOT NULL AND account_id=$1", [a.accountId]);
    await run(id, '2027-04-14T00:00:01');
    expect(sent.length).toBe(3);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 3 });
    // A promotional one waits until ten.
    await q("UPDATE contacts SET sms_opted_in_at=now() WHERE account_id=$1", [a.accountId]);
    await q('UPDATE sms_connections SET daily_limit=1 WHERE account_id=$1', [a.accountId]);
    const promo = await campaign(ids.promo);
    await run(promo);
    expect((await waiting(promo))[0].run_at).toEqual(india('2027-04-14T10:00:00'));
  });

  it('a throttled SMS is tried again after a pause, never sent to review', async () => {
    await people(2, {});
    const id = await campaign(ids.service);
    reply = (_to, n) => (n === 2 ? answer(429, { RestException: { Code: 40405 } }) : took());
    await run(id);
    expect(await statuses(id)).toEqual(['pending', 'sent']);
    const [job] = await waiting(id);
    expect(job.payload).toMatchObject({ throttles: 1 });
    // Even when the hourly sweep has ended the waiting SMS row meanwhile.
    await q("ALTER TABLE sms_messages DISABLE TRIGGER set_updated_at");
    try { await q("UPDATE sms_messages SET updated_at=now() - interval '2 hours' WHERE source_ref=$1", [id]); } finally { await q('ALTER TABLE sms_messages ENABLE TRIGGER set_updated_at'); }
    expect(await settleAbandonedSms(a.accountId)).toBe(1);
    await run(id);
    expect(sent.length).toBe(3);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 2, failed_count: 0 });
    expect(await countNeedsReview(a.users.admin.context)).toBe(0);
  });

  it('"too many calls" for about an hour pauses the campaign and tells the admins; a resume sends to everybody once', async () => {
    await people(2, {});
    const id = await campaign(ids.service);
    reply = () => answer(429, {});
    let passes = 0;
    for (; (await waiting(id)).length; passes++) await run(id);
    expect(passes).toBe(MAX_THROTTLE_RETRIES + 1);
    expect(await row(id)).toMatchObject({ status: 'paused', pause_reason: null, failed_count: 0 });
    expect(await statuses(id)).toEqual(['pending', 'pending']);
    expect((await notices(id))[0].body).toContain('about an hour');
    expect((await resume(id)).body).toMatchObject({ resuming: 2 });
    // "Too many calls" once more: the resumed job has the first job's id, whose follow-up job is already done.
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'sending' });
    expect(await waiting(id)).toHaveLength(1);
    sent = []; reply = took;
    await run(id);
    expect(sent.length).toBe(2);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 2 });
  });

  it('one refused number fails alone and for good; a refused key pauses the campaign and nobody is lost', async () => {
    const [bad] = await people(3, {});
    const id = await campaign(ids.service);
    reply = (to) => (to === bad.phone ? refusal(40203) : took());
    await run(id);
    expect((await persons(id)).find((p) => p.contact_id === bad.id)).toMatchObject({ status: 'failed', error_code: SMS_PROVIDER_REFUSED_CODE, error_message: 'The number is not valid' });
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 2, failed_count: 1 });
    const second = await campaign(ids.service);
    reply = () => answer(401, {});
    const before = sent.length;
    await run(second);
    expect(sent.length).toBe(before + 1);
    expect(await row(second)).toMatchObject({ status: 'paused', pause_reason: 'token_invalid', sent_count: 0, failed_count: 0 });
    expect(await statuses(second)).toEqual(['pending', 'pending', 'pending']);
    expect((await q("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND link=$2", [a.accountId, `/broadcasts/${second}`]))[0].n).toBeGreaterThan(0);
    reply = took;
    await q("UPDATE sms_connections SET status='active' WHERE account_id=$1", [a.accountId]);
    expect((await resume(second)).body).toMatchObject({ resuming: 3 });
    await run(second);
    expect(await row(second)).toMatchObject({ status: 'sent', pause_reason: null, sent_count: 3 });
  });

  const notices = (id: string) => q<{ body: string }>('SELECT body FROM notifications WHERE account_id=$1 AND link=$2', [a.accountId, `/broadcasts/${id}`]);

  it('is never counted as a WhatsApp campaign: reports, costs, the daily tier, results without a read, and the webhook', async () => {
    await q('DELETE FROM broadcasts WHERE account_id=$1', [a.accountId]);
    const [got] = await people(2, {});
    const [hook] = await q<{ id: string }>(`INSERT INTO webhook_endpoints(account_id,url,secret,events,created_by) VALUES($1,'https://hooks.example.test/x',$2,'{broadcast.completed}',$3) RETURNING id`,
      [a.accountId, encrypt('whsec_x'), a.users.owner.userId]);
    const hooks = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type LIKE 'webhook%' AND payload::text LIKE '%broadcast.completed%'", [a.accountId]))[0].n;
    const ctx = a.users.owner.context as Parameters<typeof runAnalytics>[0];
    const numbers = async () => {
      const usage = await callRoute(USAGE as never, await signedRequest(a.users.owner, 'GET', '/api/broadcasts/usage')) as Response;
      const read = await runAnalytics(ctx, async (tx, timezone) => {
        const range = parseRange({ preset: '7d' }, timezone);
        const chats = await conversationStats(tx, a.accountId, range);
        return {
          funnel: (await campaignFunnel(tx, a.accountId, { range })).totals, failed: await failureReport(tx, a.accountId, range, {}, 'owner'),
          chats, reports: [await campaignDailyRows(tx, a.accountId, range), await campaignSummaryRows(tx, a.accountId, range), await memberCampaignRows(tx, a.accountId, range)],
          templates: await templateDaily(tx, a.accountId, range),
          explore: await campaignsSource.run({ tx, accountId: a.accountId, role: 'owner', range, filters: {}, group: 'campaign', split: null, measures: ['campaigns.sent'], where: [] }),
        };
      });
      return { usage: await usage.json(), ...read };
    };
    // They get the SMS, and one of them writes on WhatsApp afterwards.
    const [chat] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id", [a.accountId, a.users.owner.userId, got.id]);
    const write = () => q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [a.accountId, chat.id]);
    await write();
    const before = await numbers(), hooksBefore = await hooks();
    const id = await campaign(ids.service);
    reply = (_to, n) => (n === 2 ? refusal(99999) : took());
    await run(id);
    await q("UPDATE broadcast_recipients SET sent_at=now() - interval '1 minute' WHERE broadcast_id=$1 AND status='sent'", [id]);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 1, failed_count: 1 });
    expect(await numbers()).toEqual(before);
    expect(await hooks()).toBe(hooksBefore);
    // Its own page still has its figures, without a reply that was not one to the SMS.
    expect((await runAnalytics(ctx, (tx) => campaignFunnel(tx, a.accountId, { broadcastId: id }))).totals).toMatchObject({ replied: 0, failed: 1 });
    expect(await campaignCostComparison(ctx, id)).toBeNull();
    expect(await campaignCostStatus(ctx, id)).toBeNull();
    expect((await loadDashboardOperations(ctx)).latestBroadcast).toMatchObject({ id, channel: 'sms' });
    const result = (op: string) => previewAudience(ctx, { filter: { match: 'all', conditions: [{ field: 'campaign', broadcastId: id, op }] } });
    for (const op of ['received', 'failed', 'not_received']) await expect(result(op), op).resolves.toBeTruthy();
    for (const op of ['not_read', 'replied', 'clicked', 'delivered_not_read']) await expect(result(op), op).rejects.toThrow('SMS campaign');
    await q('DELETE FROM webhook_endpoints WHERE id=$1', [hook.id]);
  });

  it('a WhatsApp message is a reply to a WhatsApp campaign only, the same in the campaign figures, the custom charts and the reports', async () => {
    const [person] = await people(1, {}), ctx = a.users.owner.context as Parameters<typeof runAnalytics>[0], range = parseRange({ preset: '7d' }, 'Asia/Kolkata');
    const [chat] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id", [a.accountId, a.users.owner.userId, person.id]);
    for (const [channel, replies] of [['whatsapp', 1], ['instagram', 0]] as const) {
      const [{ id }] = await q<{ id: string }>("INSERT INTO broadcasts(account_id,user_id,name,template_name,message_text,channel,status,created_at) VALUES($1,$2,'Replies',$3,$4,$5,'sent',now() - interval '2 minutes') RETURNING id",
        [a.accountId, a.users.owner.userId, channel === 'instagram' ? '' : 'promo', channel === 'instagram' ? 'hi' : null, channel]);
      await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at) VALUES($1,$2,$3,'sent',now() - interval '1 minute')", [a.accountId, id, person.id]);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [a.accountId, chat.id]);
      const [figures, chart] = await runAnalytics(ctx, async (tx) => [await campaignFunnel(tx, a.accountId, { broadcastId: id }),
        await campaignsSource.run({ tx, accountId: a.accountId, role: 'owner', range, filters: {}, group: 'campaign', split: null, measures: ['campaigns.replied'], where: [] })] as const);
      expect(figures.totals, channel).toMatchObject({ sent: 1, replied: replies });
      expect(chart.rows.find((r) => r.key === id)?.values['campaigns.replied'], channel).toBe(replies);
      const reports = await runAnalytics(ctx, async (tx) => [...await campaignSummaryRows(tx, a.accountId, range), ...await campaignDailyRows(tx, a.accountId, range)]);
      expect(reports.filter((r) => r.campaignId === id).map((r) => r.replied), channel).toEqual([replies, replies]);
      expect(figures.broadcasts[0].channel).toBe(channel);
    }
    await q("UPDATE broadcast_recipients SET status='delivered', delivered_at=sent_at WHERE account_id=$1", [a.accountId]);
    // Of a period with both, the reply rate is a share of the WhatsApp campaign only, in Analytics and in the reports.
    const [period, byMember] = await runAnalytics(ctx, async (tx) => [await campaignFunnel(tx, a.accountId, { range }), await memberCampaignRows(tx, a.accountId, range)] as const);
    expect(period).toMatchObject({ totals: { sent: 2, delivered: 2, replied: 1 }, answers: { sent: 1, delivered: 1 } });
    expect(byMember.find((r) => r.userId === a.users.owner.userId)).toMatchObject({ delivered: 2, answerable: 1, replied: 1 });
  });

  it('a provider that is down stops the campaign after five unclear people in a row, also over several passes; the others stay pending', async () => {
    await people(8, {});
    const id = await campaign(ids.service);
    reply = (_to, n) => (n === 3 ? answer(429, {}) : { ok: false, error: 'timeout' });
    await run(id);
    expect(sent.length).toBe(3);
    expect((await waiting(id))[0].payload).toMatchObject({ streak: { code: 'outcome_unknown', n: 2 } });
    await run(id);
    expect(sent.length).toBe(6);
    expect(await row(id)).toMatchObject({ status: 'paused', pause_reason: null, failed_count: 5 });
    expect((await persons(id)).filter((p) => p.unclear).length).toBe(5);
    expect((await notices(id))[0].body).toContain('no clear answer');
    expect(await waiting(id)).toEqual([]);
    // Resumed: the count starts again, and nobody unclear is sent to again.
    reply = took;
    expect((await resume(id)).body).toMatchObject({ resuming: 3 });
    await run(id);
    expect(sent.length).toBe(9);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 3, failed_count: 5 });
  });

  it('five times the same refusal that is not about the person stops it too; refused numbers, a mix, or an SMS that goes in between do not', async () => {
    await people(7, {});
    const refused = await campaign(ids.service);
    reply = () => refusal(99999);
    await run(refused);
    expect(sent.length).toBe(5);
    expect(await row(refused)).toMatchObject({ status: 'paused', pause_reason: null, failed_count: 5 });
    expect((await statuses(refused)).filter((s) => s === 'pending').length).toBe(2);
    expect((await notices(refused))[0].body).toContain('refused');
    for (const answers of [() => refusal(40203), (_to: string, n: number) => (n % 2 ? refusal(99999) : refusal(23070)), (_to: string, n: number) => (n === 4 ? took() : refusal(99999))]) {
      sent = []; reply = answers;
      const id = await campaign(ids.service);
      await run(id);
      expect(sent.length).toBe(7);
      expect((await row(id)).status).not.toBe('paused');
    }
  });

  it('twenty delivery reports in a row with the same DLT refusal stop the campaign, although the provider takes every SMS; a resume starts the count again', async () => {
    await people(SMS_REPORT_STOP_AFTER + 4, {});
    const id = await campaign(ids.service);
    const busyAt = (at: number) => (_to: string, n: number) => (n === at ? answer(429, {}) : took());
    reply = busyAt(SMS_REPORT_STOP_AFTER + 2);
    await run(id);
    const refuse = (index: number, reason = 'template_mismatch') => report(id, 'failed', { reason, providerCode: '23070' }, index);
    for (let i = 0; i < SMS_REPORT_STOP_AFTER - 1; i++) await refuse(i);
    // One about the person neither counts nor breaks the row; nineteen are not enough.
    await refuse(SMS_REPORT_STOP_AFTER, 'do_not_disturb');
    reply = busyAt(sent.length + 1);
    await run(id);
    expect((await row(id)).status).toBe('sending');
    await refuse(SMS_REPORT_STOP_AFTER - 1);
    const before = sent.length;
    reply = took;
    await run(id);
    expect(sent.length).toBe(before);
    expect(await row(id)).toMatchObject({ status: 'paused', pause_reason: null, failed_count: SMS_REPORT_STOP_AFTER + 1 });
    expect((await statuses(id)).filter((s) => s === 'pending').length).toBe(3);
    expect(await waiting(id)).toEqual([]);
    expect((await notices(id))[0].body).toContain('does not match the approved DLT template');
    expect((await resume(id)).body).toMatchObject({ resuming: 3 });
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 3 });
    // Two were refused with "too many calls" on the way; nobody got two.
    expect(sent.length).toBe(SMS_REPORT_STOP_AFTER + 4 + 2);
  });

  it('"Retry failed" reaches the people refused for the campaign\'s own fault, each once; not one refused as a person, nor an unclear one', async () => {
    const [taken, refusedOnCall, unclear, dnd] = await people(4, {});
    const id = await campaign(ids.service);
    reply = (to) => (to === refusedOnCall.phone ? refusal(23070) : to === unclear.phone ? { ok: false, error: 'timeout' } : took());
    await run(id);
    const of = async (person: { id: string }) => (await persons(id)).find((p) => p.contact_id === person.id)!;
    const index = async (person: { id: string }) => { const p = await of(person); return (await messages(id)).findIndex((m) => m.recipient === p.id); };
    await report(id, 'failed', { reason: 'template_mismatch', providerCode: '23070' }, await index(taken));
    await report(id, 'failed', { reason: 'do_not_disturb' }, await index(dnd));
    expect((await of(taken)).error_code).toBeNull();
    expect((await of(refusedOnCall)).error_code).toBeNull();
    expect((await of(dnd)).error_code).toBe(SMS_PROVIDER_REFUSED_CODE);
    sent = []; reply = took;
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 2 });
    await run(id);
    expect([...sent].sort()).toEqual([taken.phone, refusedOnCall.phone].sort());
    expect((await of(taken)).status).toBe('sent');
    expect(await of(unclear)).toMatchObject({ status: 'failed', unclear: true });
    // A late repeat of the old report does not touch the new SMS, and nobody is left to retry.
    await report(id, 'failed', { reason: 'template_mismatch' }, await index(taken));
    expect((await of(taken)).status).toBe('sent');
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 0 });
  });

  it('"Retry failed" never takes somebody whose last try is unclear, also when a late report about an earlier try ended their SMS', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    reply = () => ({ ok: false, error: 'timeout' });
    await run(id);
    expect((await reconcile(id, [(await persons(id))[0].id], 'not_sent')).body).toEqual({ resolved: 1 });
    await resume(id, 'failed');
    await run(id);
    expect(sent.length).toBe(2);
    // The report is about the first try; what became of the second nobody knows.
    await report(id, 'failed', { reason: 'template_mismatch', providerCode: '23070' });
    expect((await persons(id))[0]).toMatchObject({ status: 'failed', unclear: false, error_code: SMS_PROVIDER_REFUSED_CODE });
    reply = took;
    // Whatever the person's row says, and also without the SMS row: the open send record decides.
    await q('UPDATE broadcast_recipients SET error_code=NULL WHERE broadcast_id=$1', [id]);
    for (const open of ['pending', 'dispatching', 'unknown']) {
      await q("UPDATE outbound_intents SET status=$2 WHERE idempotency_key LIKE $1", [`${a.accountId}:broadcast:${id}:%`, open]);
      await resume(id, 'failed');
      await run(id);
      expect((await persons(id))[0].status, open).toBe('failed');
    }
    await q('DELETE FROM sms_messages WHERE source_ref=$1', [id]);
    await resume(id, 'failed');
    await run(id);
    expect((await persons(id))[0].status).toBe('failed');
    expect(sent.length).toBe(2);
  });

  it('"Retry failed" goes on after a crash in the middle and after a second press, and everybody gets one SMS; its time is that of the new SMS', async () => {
    const five = await people(5, {});
    const id = await campaign(ids.service), states = () => q<{ status: string; generation: number; sent_at: Date | null }>('SELECT status, retry_generation AS generation, sent_at FROM broadcast_recipients WHERE broadcast_id=$1', [id]);
    const pending = async () => (await states()).filter((p) => p.status === 'pending').length;
    const request = async () => (await q<{ retry_request_id: string | null }>('SELECT retry_request_id FROM broadcasts WHERE id=$1', [id]))[0].retry_request_id;
    await run(id);
    for (let i = 0; i < 5; i++) await report(id, 'failed', { reason: 'template_mismatch', providerCode: '23070' }, i);
    await q("UPDATE broadcast_recipients SET sent_at=now() - interval '8 days' WHERE broadcast_id=$1", [id]);
    sent = [];
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 5 });
    const first = (await waiting(id))[0].payload.retryId as string, second = randomUUID();
    let groups = 0;
    await expect(reopenFailedSmsPeople(a.accountId, id, first, () => { if (groups++ === 1) throw new Error('worker died'); }, 2)).rejects.toThrow('worker died');
    expect([await pending(), await request()]).toEqual([2, null]);
    await reopenFailedSmsPeople(a.accountId, id, second, () => {}, 2);
    expect([await pending(), await request()]).toEqual([5, second]);
    expect((await states()).every((p) => p.generation === 1 && p.sent_at === null)).toBe(true);
    // The first request's job runs again, as the worker does after a crash.
    await run(id);
    expect([...sent].sort()).toEqual(five.map((p) => p.phone).sort());
    expect((await states()).every((p) => p.status === 'sent' && p.generation === 1 && Date.now() - p.sent_at!.getTime() < 3_600_000)).toBe(true);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 5, failed_count: 0 });
  });

  it('a campaign that sends while "Retry failed" waits ends after it; paused before it ran, Resume goes on with it', async () => {
    await people(2);
    const id = await campaign(ids.service);
    const [failed] = await persons(id);
    await q("UPDATE broadcast_recipients SET status='failed' WHERE id=$1", [failed.id]);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    /** Runs every waiting job of the campaign, oldest first, and closes each as the worker does. */
    const work = async (jobs: { id: string }[]) => {
      for (const { id: jobId } of jobs) {
        const [job] = await q<Job>("UPDATE jobs SET status='running', attempts=1, lease_token=gen_random_uuid(), lease_until=now() + interval '90 seconds' WHERE id=$1 RETURNING *", [jobId]);
        await at(NOON, () => handleJob(job));
        await finishJob(job);
      }
    };
    const first = await waiting(id);
    expect((await resume(id, 'failed')).status).toBe(202);
    await work(first);
    expect([(await row(id)).status, sent.length]).toEqual(['sending', 1]);
    expect(await pauseBroadcast(a.users.owner.context, id)).toBe(true);
    await work(await waiting(id));
    expect([(await row(id)).status, sent.length]).toEqual(['paused', 1]);
    expect((await resume(id)).status).toBe(202);
    for (let jobs = await waiting(id); jobs.length; jobs = await waiting(id)) await work(jobs);
    expect([(await row(id)).status, new Set(sent).size, sent.length]).toEqual(['sent', 2, 2]);
  });

  it('a campaign cancelled while "Retry failed" puts people back gets nobody back', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    await run(id);
    await report(id, 'failed', { reason: 'template_mismatch', providerCode: '23070' });
    await q("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [id]);
    await reopenFailedSmsPeople(a.accountId, id, randomUUID(), () => {});
    expect(await statuses(id)).toEqual(['failed']);
  });

  it('"delivered" after "failed" for the same SMS counts: the person has it and is not sent to again', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    await run(id);
    await report(id, 'failed', { reason: 'dlt_blocked' });
    expect(await statuses(id)).toEqual(['failed']);
    await report(id, 'delivered');
    expect(await statuses(id)).toEqual(['delivered']);
    expect(await row(id)).toMatchObject({ status: 'sent', delivered_count: 1, failed_count: 0 });
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 0 });
    await run(id);
    expect(sent.length).toBe(1);
  });

  it('a wake-up from before a resume does not pause the campaign again for refusals from before it', async () => {
    await people(SMS_REPORT_STOP_AFTER + 2, {});
    const id = await campaign(ids.service);
    reply = (_to, n) => (n === SMS_REPORT_STOP_AFTER + 1 ? answer(429, {}) : took());
    await run(id);
    for (let i = 0; i < SMS_REPORT_STOP_AFTER; i++) await report(id, 'failed', { reason: 'dlt_blocked' }, i);
    // Sent half an hour ago, by a campaign that started an hour ago; the job of then still waits.
    await q("UPDATE sms_messages SET dispatched_at=now() - interval '30 minutes' WHERE source_ref=$1 AND dispatched_at IS NOT NULL", [id]);
    const [old] = await waiting(id);
    await q("UPDATE jobs SET payload=payload || jsonb_build_object('since', to_jsonb(now() - interval '1 hour')) WHERE id=$1", [old.id]);
    await pauseBroadcast(a.users.admin.context, id);
    await resume(id);
    // The resume's own job has not run yet in this case, only the old one.
    await q("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`broadcast:${id}:initial`]);
    reply = took;
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 2, failed_count: SMS_REPORT_STOP_AFTER });
  });

  it('five people refused alike stop the campaign and are not lost to it', async () => {
    await people(6, {});
    const id = await campaign(ids.service);
    reply = () => refusal(99999);
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'paused', failed_count: 5 });
    sent = []; reply = took;
    await resume(id);
    await run(id);
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 5 });
    await run(id);
    expect(new Set(sent).size).toBe(6);
    expect(sent.length).toBe(6);
    expect(await row(id)).toMatchObject({ status: 'sent', sent_count: 6, failed_count: 0 });
  });

  it('a pause that is not about our own switch tells the admins, also when it has no reason of its own', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    reply = () => ({ ok: false, error: 'blocked' });
    await run(id);
    expect(await row(id)).toMatchObject({ status: 'paused', pause_reason: null, failed_count: 0 });
    expect((await notices(id)).length).toBeGreaterThan(0);
  });

  it.each([['accepted', () => took(), { status: 'sent', unclear: false }], ['unclear', () => ({ ok: false, error: 'timeout' }) as Answer, { status: 'failed', unclear: true }]] as const)(
    'cancelled at the moment of the call: an SMS that is %s shows as such', async (_name, answered, expected) => {
      await people(1, {});
      const id = await campaign(ids.service);
      reply = async () => { await q("UPDATE broadcast_recipients SET status='cancelled' WHERE broadcast_id=$1", [id]); await q("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [id]); return answered(); };
      await run(id);
      expect((await persons(id))[0]).toMatchObject(expected);
      expect((await row(id)).status).toBe('cancelled');
      await report(id, 'delivered');
      expect(await statuses(id)).toEqual(['delivered']);
    });

  it('a delivery report while an admin settles the same person: the report wins and neither is ended by the database', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    reply = () => ({ ok: false, error: 'timeout' });
    await run(id);
    const [person] = await persons(id), client = await fixtureOwnerPool().connect();
    let settling: Promise<unknown> = Promise.resolve();
    try {
      // The order of a report: the SMS, the person, the campaign.
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM sms_messages WHERE source_ref=$1 FOR UPDATE', [id]);
      settling = reconcile(id, [person.id], 'not_sent');
      await vi.waitFor(async () => expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"))[0].n).toBe(1), { timeout: 10_000, interval: 50 });
      await client.query("UPDATE broadcast_recipients SET status='delivered', outcome_uncertain_at=NULL, error_message=NULL WHERE id=$1", [person.id]);
      await client.query("UPDATE sms_messages SET status='delivered' WHERE source_ref=$1", [id]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    expect(await settling).toEqual({ status: 200, body: { resolved: 0 } });
    expect(await statuses(id)).toEqual(['delivered']);
  });

  it('a template that was changed or archived after the create stops the campaign before anybody gets another text', async () => {
    await people(1, {});
    const changed = await campaign(ids.service), archived = await campaign(ids.service);
    await q("UPDATE sms_templates SET body='Something else' WHERE id=$1", [ids.service]);
    await run(changed);
    expect(await row(changed)).toMatchObject({ status: 'paused', pause_reason: 'template_changed' });
    expect(await resume(changed)).toMatchObject({ status: 409, body: { code: 'template_changed' } });
    await q("UPDATE sms_templates SET body='Your shop has news', archived_at=now() WHERE id=$1", [ids.service]);
    await run(archived);
    expect(await row(archived)).toMatchObject({ status: 'paused', pause_reason: 'template_unavailable' });
    expect(sent).toEqual([]);
  });

  it('a template edited after the create, even with the same text, waits for a new test', async () => {
    await people(1, {});
    const id = await campaign(ids.service);
    await q('UPDATE sms_templates SET tested_at=NULL WHERE id=$1', [ids.service]);
    await run(id);
    expect(sent).toEqual([]);
    expect(await row(id)).toMatchObject({ status: 'paused', pause_reason: 'template_unavailable', failed_count: 0 });
  });

  it('a promotional campaign that could never go out is refused: quiet hours or a send window that never meet 10:00 to 21:00', async () => {
    await people(1);
    const make = async (extra: Record<string, unknown> = {}, templateId = ids.promo) => { const r = await create({ templateId, ...(templateId === ids.promo ? { optOutInText: true } : {}), ...extra }, 'admin'); return `${r.status} ${r.body.code ?? ''}`; };
    const night = { sendWindow: { start: 22 * 60, end: 23 * 60 } };
    expect(await make(night)).toBe('409 sms_never_open');
    expect(await make(night, ids.service)).toBe('202 ');
    expect(await make({ sendWindow: { start: 20 * 60, end: 23 * 60 } })).toBe('202 ');
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end) VALUES($1,true,540,1290)', [a.accountId]);
    expect(await make()).toBe('409 sms_never_open');
    expect(await make({}, ids.service)).toBe('202 ');
    // Quiet until 20:00 leaves an hour, but not for a campaign that stops at 19:00.
    await q('UPDATE send_guard_settings SET quiet_start=540, quiet_end=1200 WHERE account_id=$1', [a.accountId]);
    expect(await make()).toBe('202 ');
    expect(await make({ sendWindow: { start: 600, end: 1140 } })).toBe('409 sms_never_open');
  });

  it('a release that knows no SMS campaigns takes it for a WhatsApp one: Meta refuses the empty name, and "Retry failed" still reaches everybody', async () => {
    await people(2, {});
    const id = await campaign(ids.service);
    await q("UPDATE broadcasts SET channel='whatsapp' WHERE id=$1", [id]);
    const names: unknown[] = [];
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      names.push(JSON.parse(String(init?.body)).template.name);
      return new Response(JSON.stringify({ error: { code: 100, message: 'template name is required' } }), { status: 400 });
    });
    await run(id);
    expect(names).toEqual(['', '']);
    fetched.mockRestore();
    expect(sent).toEqual([]);
    expect((await persons(id)).map((p) => [p.status, p.unclear])).toEqual([['failed', false], ['failed', false]]);
    // The newer release again.
    await q("UPDATE broadcasts SET channel='sms' WHERE id=$1", [id]);
    expect((await resume(id, 'failed')).body).toMatchObject({ resuming: 2 });
    await run(id);
    expect(sent.length).toBe(2);
  });

  it('switched off: nothing can be created or counted, and a running campaign pauses without losing anyone', async () => {
    await people(2, {});
    const id = await campaign(ids.service), planned = await campaign(ids.service, { scheduledAt: new Date(Date.now() + 120_000).toISOString() });
    await q("UPDATE broadcasts SET scheduled_at=now() - interval '1 second' WHERE id=$1", [planned]);
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', '');
    expect((await create({ templateId: ids.service })).status).toBe(404);
    expect((await estimate({ templateId: ids.service })).status).toBe(404);
    for (const each of [id, planned]) {
      await run(each);
      expect(await row(each)).toMatchObject({ status: 'paused', pause_reason: null, failed_count: 0 });
      expect(await statuses(each)).toEqual(['pending', 'pending']);
      expect(await waiting(each)).toEqual([]);
      expect(await notices(each)).toEqual([]);
      expect(await resume(each)).toMatchObject({ status: 409, body: { code: 'sms_off' } });
    }
    expect(sent).toEqual([]);
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    expect((await resume(id)).status).toBe(202);
    await run(id);
    expect(sent.length).toBe(2);
  });

  it('refuses another workspace, a viewer, a request without proof, and a template that is not ready', async () => {
    await people(1);
    await contact(YES, b);
    await connect(b);
    const foreign = await template(b);
    const body = { templateId: ids.service };
    expect(await create(body, 'agent', b)).toMatchObject({ status: 404, body: { code: 'sms_template_not_found' } });
    expect((await estimate(body, 'agent', b)).status).toBe(404);
    expect((await create(body, 'viewer')).status).toBe(403);
    expect((await estimate(body, 'viewer')).status).toBe(403);
    expect((await create(body, 'agent', a, { omitCsrf: true })).status).toBe(403);
    // campaigns.send turned off for agents: both routes, and the transaction itself.
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'agent','campaigns.send',$2)", [a.accountId, a.users.owner.userId]);
    try {
      expect((await create(body)).status).toBe(403);
      expect((await estimate(body)).status).toBe(403);
      await expect(createSmsBroadcast(a.users.agent.context, { name: 'Sale', template: await seen(ids.service), audience: { type: 'all' }, variables: {}, ...body })).rejects.toThrow('turned off for your role');
    } finally { await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [a.accountId]); }
    const id = await campaign(ids.service);
    expect((await resume(id, 'pending', 'agent', b)).status).toBe(404);
    expect((await deliverSmsBroadcast(b.accountId, id, { assertLease: () => {} })).remaining).toBe(0);
    expect((await create({ templateId: foreign })).status).toBe(404);
    const refused = async (templateId: string, extra: Record<string, unknown> = {}, role: FixtureRole = 'agent') => { const r = await create({ templateId, ...extra }, role); return `${r.status} ${r.body.code}`; };
    expect(await refused(await template(a, { tested_at: null }))).toBe('409 sms_template_untested');
    expect(await refused(await template(a, { archived_at: new Date() }))).toBe('409 sms_template_archived');
    expect(await refused(await template(a, { is_code: true }))).toBe('400 sms_template_code');
    // An agent cannot vouch for an opt-out in the text; an admin can.
    expect(await refused(ids.promo)).toBe('400 sms_opt_out_missing');
    expect(await refused(ids.promo, { optOutInText: true })).toBe('400 sms_opt_out_missing');
    expect((await create({ templateId: ids.promo, optOutInText: true }, 'admin')).status).toBe(202);
    expect(await refused(ids.stop, { variables: { ...STOP_VALUES, name: { type: 'static', value: 'call 9876543210' } } })).toBe('400 contact_details_in_value');
    expect(await refused(ids.stop, { variables: { name: STOP_VALUES.name } })).toBe('400 campaign_input');
    await q("UPDATE sms_templates SET url_host='other.example' WHERE id=$1", [ids.stop]);
    expect(await refused(ids.stop, { variables: STOP_VALUES })).toBe('400 sms_stop_link_host');
    await q('UPDATE contacts SET blocked_at=now() WHERE account_id=$1', [a.accountId]);
    expect(await refused(ids.service)).toBe('400 sms_nobody');
    await q('DELETE FROM sms_connections WHERE account_id=$1', [a.accountId]);
    expect(await refused(ids.service)).toBe('409 sms_not_connected');
    expect(sent).toEqual([]);
  });

  it('a repeated request makes one campaign, and its people take no room of the plan\'s monthly messages', async () => {
    await people(2, {});
    const committed = () => smsWorkerTx(a.accountId, (tx) => outboundMessagesCommitted(tx, a.accountId));
    const before = await committed(), clientRequestId = randomUUID();
    const first = await create({ templateId: ids.service, clientRequestId }), second = await create({ templateId: ids.service, clientRequestId });
    expect([first.status, second.status]).toEqual([202, 200]);
    expect(second.body).toEqual(first.body);
    expect(first.body).toMatchObject({ recipients: 2 });
    expect(await committed()).toBe(before);
    // The same people waiting for WhatsApp do count.
    await q("UPDATE broadcasts SET channel='whatsapp' WHERE id=$1", [first.body.id]);
    expect(await committed()).toBe(before + 2);
  });

  it('all workers of one connection share one rate below the provider\'s', async () => {
    const interval = smsIntervalMs('exotel');
    expect(60_000 / interval).toBeLessThan(200);
    const waits = (await Promise.all([1, 2, 3].map(() => reserveSmsSlot(a.accountId, 5_000)))).sort((x, y) => x - y);
    expect(waits[0]).toBe(0);
    expect(waits[1]).toBeGreaterThan(4_000);
    expect(waits[2]).toBeGreaterThan(9_000);
    expect(await reserveSmsSlot(b.accountId, 5_000)).toBe(0);
    await getWorkerPrisma().$queryRaw`SELECT 1`;
  });
});
