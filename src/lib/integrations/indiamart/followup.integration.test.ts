// The IndiaMART auto-reply (ie-g) on a real PostgreSQL with the app and worker roles: enquiry -> one template. Only the send is mocked.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/automations/meta-send', async (orig) => ({ ...(await orig<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: mocks.send }));

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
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
  const run = async (leadId: string) => {
    const [job] = await jobsOf(leadId);
    return withLeaseScope(() => {}, () => handleIndiamartFollowupJob(a.accountId, { accountId: a.accountId, leadId }), job?.id);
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
    await run(one.id);
    expect(await followup(one.id)).toEqual({ status: 'sent', reason: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    const two = await arrive();
    lost();
    await expect(run(two.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    await q("UPDATE jobs SET status='failed' WHERE tenant_id=$1 AND payload->>'leadId'=$2", [a.accountId, two.id]);
    const [item] = (await listNeedsReview(admin(a))).items;
    expect(await resolveNeedsReview(admin(a), item.id, 'send_again')).toMatchObject({ requeued: true });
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
