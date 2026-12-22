// The IndiaMART auto-reply (ie-g) on a real PostgreSQL with the app and worker roles: enquiry -> one template. Only the send is mocked.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/automations/meta-send', async (orig) => ({ ...(await orig<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: mocks.send }));

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { claimJob, finishJob } from '@/lib/jobs/queue';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import * as resolver from '@/lib/whatsapp/resolve-conversation';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { indiamartKeyFingerprint, type IndiamartLead } from './api';
import { disconnectIndiamart, getIndiamartSettings, saveIndiamartRule } from './connection';
import { handleIndiamartFollowupJob } from './followup';
import { storeIndiamartLeadTx } from './leads';

const HOUR = 3_600_000;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let next = Date.now() % 1e8;

describe.skipIf(!fixtureDatabaseUrls())('IndiaMART auto-reply (ie-g, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  const admin = (t: TenantFixture) => ({ accountId: t.accountId, userId: t.users.admin.userId, role: 'admin' as const });
  const rule = { enabled: true, templateName: 'im_hello', templateLanguage: 'en', whatsappConfigId: null, variableMap: { 1: 'first_name', 2: 'product' }, consentConfirmed: true };
  /** Saves the rule as if it had been switched on this long ago. */
  const saveRule = async (patch: Record<string, unknown> = {}, ago = HOUR) => {
    await saveIndiamartRule(admin(a), { ...rule, ...patch });
    await q("UPDATE indiamart_connections SET followup_enabled_at = now() - $2::float8 * interval '1 millisecond' WHERE account_id=$1 AND followup_enabled", [a.accountId, ago]);
  };
  const connection = async (t: TenantFixture) => (await q<{ id: string }>(`INSERT INTO indiamart_connections(account_id,credentials_enc,key_fingerprint,key_last4)
    VALUES($1,$2,$3,'test') RETURNING id::text`, [t.accountId, encrypt('test-key'), indiamartKeyFingerprint(t.accountId)]))[0].id;
  const arrive = async (patch: Partial<IndiamartLead> = {}, t = a) => {
    const [conn] = await q<{ id: string }>('SELECT id::text FROM indiamart_connections WHERE account_id=$1', [t.accountId]);
    const id = String(next++);
    const lead: IndiamartLead = {
      uniqueQueryId: id, queryType: 'W', queryTime: new Date(Date.now() - 60_000), name: 'Asha Rao', phone: `919${id.padStart(9, '0')}`, email: null,
      company: null, city: null, state: null, countryIso: 'IN', subject: null, product: 'Steel pipe', message: 'Need 10', ...patch,
    };
    await withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => storeIndiamartLeadTx(tx, t.accountId, conn.id, lead), getWorkerPrisma());
    return (await q<{ id: string; contact_id: string | null }>('SELECT id::text, contact_id::text FROM indiamart_leads WHERE account_id=$1 AND unique_query_id=$2', [t.accountId, id]))[0];
  };
  const followup = async (leadId: string) => (await q('SELECT followup_status AS status, followup_reason AS reason FROM indiamart_leads WHERE id=$1', [leadId]))[0];
  const intents = (leadId: string) => q<{ status: string }>('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:indiamart-lead:${leadId}`]);
  const jobsOf = (leadId: string) => q<{ id: string; dedupe_key: string; max_attempts: number }>(
    "SELECT id::text, dedupe_key, max_attempts FROM jobs WHERE type='indiamart.lead_followup' AND payload->>'leadId'=$1 ORDER BY created_at", [leadId]);
  /** Runs the enquiry's job the way the worker does (dispatchOnce records the job id). */
  const run = async (leadId: string, attempt?: { attempts: number; maxAttempts: number }) => {
    const [job] = await jobsOf(leadId);
    return withLeaseScope(() => {}, () => handleIndiamartFollowupJob(a.accountId, { accountId: a.accountId, leadId }, attempt), job?.id);
  };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    pair = await createTenantPair({ label: 'iegf' });
    ({ a, b } = pair);
    for (const t of [a, b])
      await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES
        ($1,$2,'im_hello','en','Marketing','APPROVED','Hi {{1}}, thanks for asking about {{2}}')`, [t.accountId, t.users.owner.userId]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('INDIAMART_ENABLED', 'true');
    mocks.send.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.x' });
    const accounts = [[a.accountId, b.accountId]];
    await q('DELETE FROM indiamart_leads WHERE account_id=ANY($1::uuid[])', accounts);
    await q('DELETE FROM indiamart_connections WHERE account_id=ANY($1::uuid[])', accounts);
    await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', accounts);
    await connection(a);
    await saveRule();
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('sends the template once for an enquiry, whatever runs again', async () => {
    const { id, contact_id } = await arrive();
    expect(await followup(id)).toEqual({ status: 'queued', reason: null });
    expect(await jobsOf(id)).toEqual([expect.objectContaining({ dedupe_key: `indiamart-followup:${a.accountId}:${id}`, max_attempts: 3 })]);
    await run(id);
    await run(id);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ accountId: a.accountId, contactId: contact_id, templateName: 'im_hello', language: 'en', params: ['Asha', 'Steel pipe'], bodyValuesOnly: true });
    expect(await followup(id)).toEqual({ status: 'sent', reason: null });
    expect(await intents(id)).toEqual([{ status: 'accepted' }]);
    // The buyer is still not opted in to anything.
    expect(await q('SELECT opted_in_at FROM contacts WHERE id=$1', [contact_id])).toEqual([{ opted_in_at: null }]);
  });

  it('sends once when two workers run the job at the same time', async () => {
    const { id } = await arrive();
    mocks.send.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({}), 300)));
    const results = await Promise.allSettled([run(id), run(id)]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(UncertainDispatchError);
    expect(await followup(id)).toEqual({ status: 'sent', reason: null });
  });

  it('needs the recorded consent, keeps who gave it first, and checks the template', async () => {
    await expect(q('UPDATE indiamart_connections SET consent_confirmed_at=NULL WHERE account_id=$1', [a.accountId])).rejects.toThrow(/consent_check/);
    const consent = () => q('SELECT consent_confirmed_at, consent_confirmed_by::text AS by FROM indiamart_connections WHERE account_id=$1', [a.accountId]);
    const first = await consent();
    expect(first[0].by).toBe(a.users.admin.userId);
    await saveRule({ whatsappConfigId: a.whatsappConfigId });
    expect(await consent()).toEqual(first);
    const refused = (patch: Record<string, unknown>) => saveIndiamartRule(admin(a), { ...rule, ...patch }).then(() => null, (e: { code?: string }) => e.code);
    expect(await refused({ consentConfirmed: false })).toBe('consent_required');
    expect(await refused({ templateName: 'nope' })).toBe('template_not_found');
    expect(await refused({ whatsappConfigId: b.whatsappConfigId })).toBe('number_not_found');
    expect(await refused({ variableMap: { 1: 'first_name' } })).toBe('variables_invalid');
    expect(await saveIndiamartRule(admin(b), rule).then(() => null, (e: { code?: string }) => e.code)).toBe('not_connected');
    await saveRule({ enabled: false, consentConfirmed: false });
    expect(await consent()).toEqual([{ consent_confirmed_at: null, by: null }]);
    const { id } = await arrive();
    expect(await followup(id)).toEqual({ status: null, reason: null });
    expect(await jobsOf(id)).toEqual([]);
    expect((await getIndiamartSettings(admin(a))).rule).toMatchObject({ enabled: false, templateName: 'im_hello', consentConfirmedAt: null });
  });

  it('can always be switched off, also when the template, its variables or the number are no longer valid', async () => {
    const state = async () => (await q(`SELECT followup_enabled AS on, consent_confirmed_at IS NOT NULL AS consent, consent_confirmed_by::text AS by,
      template_name, variable_map FROM indiamart_connections WHERE account_id=$1`, [a.accountId]))[0];
    const kept = { template_name: 'im_hello', variable_map: rule.variableMap };
    const off = { ...rule, enabled: false, consentConfirmed: false };
    try {
      await q("UPDATE message_templates SET status='PAUSED' WHERE account_id=$1 AND name='im_hello'", [a.accountId]);
      // The card no longer knows the paused template's variables and sends none.
      await saveIndiamartRule(admin(a), { ...off, variableMap: {} });
      expect(await state()).toEqual({ on: false, consent: false, by: null, ...kept });
      // Nothing left to stop: the problem is reported again, and it can not be switched on.
      for (const body of [off, rule]) await expect(saveIndiamartRule(admin(a), body)).rejects.toMatchObject({ code: 'template_not_found' });
    } finally {
      await q("UPDATE message_templates SET status='APPROVED' WHERE account_id=$1 AND name='im_hello'", [a.accountId]);
    }
    for (const patch of [{ whatsappConfigId: b.whatsappConfigId }, { variableMap: { 1: 'first_name' } }]) {
      await saveRule();
      await saveIndiamartRule(admin(a), { ...rule, ...patch, enabled: false });
      expect(await state()).toEqual({ on: false, consent: true, by: a.users.admin.userId, ...kept });
    }
  });

  it('answers only enquiries from after the rule was on, in time, and of a type where the buyer wrote to us', async () => {
    const at = (ago: number) => ({ queryTime: new Date(Date.now() - ago) });
    for (const patch of [at(2 * HOUR), { queryTime: null }]) expect(await followup((await arrive(patch)).id)).toEqual({ status: null, reason: null });
    for (const queryType of ['P', 'BIZ', null]) {
      const { id } = await arrive({ queryType });
      expect(await followup(id)).toEqual({ status: 'skipped', reason: 'type_not_answered' });
      expect(await jobsOf(id)).toEqual([]);
    }
    for (const queryType of ['B', 'WA']) expect(await followup((await arrive({ queryType })).id)).toMatchObject({ status: 'queued' });
    await saveRule({}, 72 * HOUR);
    expect(await followup((await arrive(at(25 * HOUR))).id)).toEqual({ status: 'skipped', reason: 'lead_too_old' });
    const waited = await arrive();
    await q("UPDATE indiamart_leads SET query_time=now() - interval '25 hours' WHERE id=$1", [waited.id]);
    await run(waited.id);
    expect(await followup(waited.id)).toEqual({ status: 'skipped', reason: 'lead_too_old' });
    // Off and on again starts from now.
    await saveIndiamartRule(admin(a), { ...rule, enabled: false });
    await saveIndiamartRule(admin(a), rule);
    expect(await followup((await arrive()).id)).toEqual({ status: null, reason: null });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('skips opted-out and blocked contacts, buyers without a number or a value, and a second enquiry within a day', async () => {
    const cases: [string, string | null, Partial<IndiamartLead>][] = [
      ['contact_opted_out', 'UPDATE contacts SET opted_out_at=now() WHERE id=$1', {}], ['contact_blocked', 'UPDATE contacts SET blocked_at=now() WHERE id=$1', {}],
      ['no_phone', null, { phone: null }], ['missing_value', null, { product: null }],
    ];
    for (const [reason, sql, patch] of cases) {
      const { id, contact_id } = await arrive(patch);
      if (sql) await q(sql, [contact_id]);
      await run(id);
      expect(await followup(id), reason).toEqual({ status: 'skipped', reason });
      expect(await intents(id)).toEqual([]);
    }
    const phone = `9198${String(next++).padStart(8, '0')}`;
    const first = await arrive({ phone }), second = await arrive({ phone });
    await run(first.id);
    await run(second.id);
    expect(await followup(first.id)).toEqual({ status: 'sent', reason: null });
    expect(await followup(second.id)).toEqual({ status: 'skipped', reason: 'recent_followup' });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('sends one template for two enquiries of one buyer in the same pull, however many workers there are', async () => {
    await q("DELETE FROM jobs WHERE type='indiamart.lead_followup' AND tenant_id=$1", [a.accountId]);
    const phone = `9197${String(next++).padStart(8, '0')}`;
    const first = await arrive({ phone }), second = await arrive({ phone }), other = await arrive();
    // Ahead of any due job another test file left behind.
    await q("UPDATE jobs SET run_at=to_timestamp(0) + (run_at - now()) + interval '1 day' WHERE type='indiamart.lead_followup' AND tenant_id=$1", [a.accountId]);
    const work = (job: NonNullable<Awaited<ReturnType<typeof claimJob>>>) =>
      withLeaseScope(() => {}, () => handleIndiamartFollowupJob(a.accountId, job.payload), job.id).then(() => finishJob(job));
    const one = (await claimJob('inbound'))!;
    expect(one.payload.leadId).toBe(first.id);
    // The buyer's second enquiry waits; another buyer's does not.
    const next2 = (await claimJob('inbound'))!;
    expect(next2.payload.leadId).toBe(other.id);
    expect(await q("SELECT payload->>'leadId' AS lead FROM jobs WHERE type='indiamart.lead_followup' AND tenant_id=$1 AND status='pending'", [a.accountId])).toEqual([{ lead: second.id }]);
    await Promise.all([work(one), work(next2)]);
    const last = (await claimJob('inbound'))!;
    expect(last.payload.leadId).toBe(second.id);
    await work(last);
    expect(mocks.send.mock.calls.filter(([args]) => args.contactId === first.contact_id)).toHaveLength(1);
    expect(await followup(first.id)).toEqual({ status: 'sent', reason: null });
    expect(await followup(second.id)).toEqual({ status: 'skipped', reason: 'recent_followup' });
  });

  it('says so when the send was refused before Meta was called', async () => {
    for (const [error, reason] of [[new NoNumberError('disconnected'), 'number_unavailable'], [new NotDispatchedError('refused'), 'error']] as const) {
      const { id } = await arrive();
      mocks.send.mockRejectedValueOnce(error);
      await run(id);
      expect(await followup(id)).toEqual({ status: 'failed', reason });
      expect(await intents(id)).toEqual([{ status: 'failed' }]);
    }
  });

  it('never leaves an enquiry waiting after the last attempt, and a job queued again can still send', async () => {
    const { id } = await arrive();
    const broken = vi.spyOn(resolver, 'resolveConversationByPhone').mockRejectedValue(new Error('database gone'));
    try {
      await expect(run(id, { attempts: 2, maxAttempts: 3 })).rejects.toThrow('database gone');
      expect(await followup(id)).toEqual({ status: 'queued', reason: null });
      await expect(run(id, { attempts: 3, maxAttempts: 3 })).rejects.toThrow('database gone');
    } finally {
      broken.mockRestore();
    }
    expect(await followup(id)).toEqual({ status: 'failed', reason: 'error' });
    expect(mocks.send).not.toHaveBeenCalled();
    await run(id);
    expect(await followup(id)).toEqual({ status: 'sent', reason: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('keeps an unclear send for review: marked sent never sends again, send again sends exactly once', async () => {
    const lost = () => mocks.send.mockRejectedValueOnce(new TypeError('fetch failed'));
    const one = await arrive();
    lost();
    await expect(run(one.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(await followup(one.id)).toEqual({ status: 'unclear', reason: 'outcome_unknown' });
    await expect(run(one.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const listed = (await listNeedsReview(admin(a))).items;
    expect(listed).toEqual([expect.objectContaining({ kind: 'other', contact: { id: one.contact_id, name: 'Asha Rao' }, can_send_again: true })]);
    expect((await listNeedsReview(admin(b))).items).toEqual([]);
    await resolveNeedsReview(admin(a), listed[0].id, 'was_sent');
    expect((await jobsOf(one.id)).map((j) => j.dedupe_key)).toContain(`needs-review:${listed[0].id}`);
    expect(await q("SELECT DISTINCT lane_key FROM jobs WHERE payload->>'leadId'=$1", [one.id])).toEqual([{ lane_key: `indiamart-followup:${a.accountId}:${one.contact_id}` }]);
    await run(one.id);
    expect(await followup(one.id)).toEqual({ status: 'sent', reason: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    const two = await arrive();
    lost();
    await expect(run(two.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    await q("UPDATE jobs SET status='failed' WHERE tenant_id=$1 AND payload->>'leadId'=$2", [a.accountId, two.id]);
    const [item] = (await listNeedsReview(admin(a))).items;
    expect(await resolveNeedsReview(admin(a), item.id, 'send_again')).toMatchObject({ requeued: true });
    // Reviewed days later: the admin's "send again" still sends.
    await q("UPDATE indiamart_leads SET query_time=now() - interval '3 days' WHERE id=$1", [two.id]);
    await run(two.id);
    await run(two.id);
    expect(mocks.send).toHaveBeenCalledTimes(3); // one, two (lost), two again
    expect(await followup(two.id)).toEqual({ status: 'sent', reason: null });
  });

  it('records a refusal by Meta and does not try again', async () => {
    const { id } = await arrive();
    mocks.send.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 400 } as never));
    await run(id);
    await run(id);
    expect(await followup(id)).toEqual({ status: 'failed', reason: 'provider_rejected' });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing from a suspended or closing workspace, and says so instead of "unclear"', async () => {
    for (const status of ['admin_suspended', 'closing']) {
      const { id } = await arrive();
      await q(status === 'closing'
        ? "INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now() + interval '30 days')"
        : "INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [a.accountId]);
      try {
        await run(id);
      } finally {
        await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]);
      }
      expect(await followup(id), status).toEqual({ status: 'skipped', reason: 'workspace_suspended' });
      expect(await intents(id)).toEqual([]);
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('stops when the rule, the switch or the connection changed between queue and run', async () => {
    const changes: [string, () => Promise<unknown>][] = [
      ['rule_disabled', () => saveIndiamartRule(admin(a), { ...rule, enabled: false })],
      ['disabled', async () => { vi.stubEnv('INDIAMART_ENABLED', 'false'); }],
      ['not_connected', () => disconnectIndiamart(admin(a))],
      ['connection_changed', async () => { await disconnectIndiamart(admin(a)); await connection(a); await saveRule(); }],
    ];
    for (const [reason, change] of changes) {
      vi.stubEnv('INDIAMART_ENABLED', 'true');
      if (!(await q('SELECT 1 FROM indiamart_connections WHERE account_id=$1', [a.accountId])).length) await connection(a);
      await saveRule();
      const { id } = await arrive();
      await change();
      await run(id);
      expect(await followup(id), reason).toEqual({ status: 'skipped', reason });
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('erasing the contact empties the enquiry, and its waiting auto-reply never goes out', async () => {
    const { id, contact_id } = await arrive({ email: 'asha@example.com', company: 'Rao Traders', city: 'Pune', state: 'MH', subject: 'Pipe' });
    expect(await runContactErasure(a.accountId, { contactId: contact_id, requestedBy: a.users.owner.userId })).toMatchObject({ indiamartLeads: 1 });
    expect(await q(`SELECT status, sender_name, sender_phone, sender_email, sender_company, sender_city, sender_state, subject, product_name, message, contact_id
      FROM indiamart_leads WHERE id=$1`, [id])).toEqual([{ status: 'erased', sender_name: null, sender_phone: null, sender_email: null, sender_company: null,
      sender_city: null, sender_state: null, subject: null, product_name: null, message: null, contact_id: null }]);
    await run(id);
    expect(await followup(id)).toEqual({ status: 'skipped', reason: 'lead_erased' });
    expect(mocks.send).not.toHaveBeenCalled();
    expect((await getIndiamartSettings(admin(a))).recent).toEqual([]);
  });

  it("never runs another workspace's enquiry", async () => {
    const { id } = await arrive();
    await handleIndiamartFollowupJob(b.accountId, { accountId: b.accountId, leadId: id });
    expect(await followup(id)).toEqual({ status: 'queued', reason: null });
    expect(mocks.send).not.toHaveBeenCalled();
    await expect(handleIndiamartFollowupJob(a.accountId, { leadId: "x' OR 1=1" })).rejects.toThrow('Invalid job identifier');
  });
});
