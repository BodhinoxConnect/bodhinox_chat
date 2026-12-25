// The lead form auto-reply (ie-d) on a real PostgreSQL with the app and worker roles: webhook -> fetch -> one template.
// Only the Graph read and the template send itself are mocked.
import { randomInt, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32); });
const mocks = vi.hoisted(() => ({ getLead: vi.fn(), send: vi.fn() }));
vi.mock('./graph', async (orig) => ({ ...(await orig<typeof import('./graph')>()), getLead: mocks.getLead }));
vi.mock('@/lib/automations/meta-send', async (orig) => ({ ...(await orig<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: mocks.send }));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { localDay, localMidnight } from '@/lib/analytics/range';
import * as dispatch from '@/lib/jobs/dispatch';
import { NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import * as resolver from '@/lib/whatsapp/resolve-conversation';
import {
  deleteLeadFollowupRule, handleLeadFollowupJob, LeadFollowupRuleError, leadFollowupSettings, listLeadFollowupRules, saveLeadFollowupRule,
  type LeadFollowupRuleInput,
} from './lead-followup';
import { deleteLead, exportLeadsCsv, handleLeadgenFetchJob, handlePageWebhookJob, listLeads, listLeadsByAd, storeFetchedLeadTx } from './leads';
import type { MetaLead } from './graph';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const admin = randomUUID(), agent = randomUUID(), ownerB = randomUUID();
const connA = randomUUID(), connB = randomUUID(), numberA = randomUUID(), numberB = randomUUID();
const pageA = String(randomInt(1e9, 2e9)), pageB = String(randomInt(2e9, 3e9));
const FORM = String(randomInt(1e9, 2e9));
const asAdmin = { accountId: accountA, userId: admin, role: 'admin' as const };
const asAgent = { accountId: accountA, userId: agent, role: 'agent' as const };
const asB = { accountId: accountB, userId: ownerB, role: 'owner' as const };
const env: Record<string, string> = {
  META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 'test-secret', META_ADS_LOGIN_CONFIG_ID: '2', AD_LEAD_FOLLOWUP_ENABLED: 'true',
};
const saved: Record<string, string | undefined> = {};
let owner: pg.Client;
let nextLead = randomInt(1e8, 9e8) * 1000;
let nextPhone = randomInt(1e5, 9e5) * 100;

const rule: LeadFollowupRuleInput = { formId: FORM, enabled: true, templateName: 'lead_hello', templateLanguage: 'en', variableMap: { 1: 'first_name', 2: 'form_name' }, consentConfirmed: true };
const saveRule = (patch: Partial<LeadFollowupRuleInput> = {}) => withTenant(asAdmin, (tx) => saveLeadFollowupRule(tx, asAdmin, { ...rule, ...patch }));
const q = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) => (await owner.query<T>(sql, values)).rows;
const count = async (sql: string, values: unknown[]) => (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values))[0].n;

/** Meta times have whole seconds; the rule was switched on an hour ago, so "now" is after it. */
const metaTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+0000');
const metaLead = (patch: Partial<MetaLead> & { phone?: string | null } = {}): MetaLead => {
  const { phone = `+91 98${String(nextPhone++).padStart(8, '0')}`, ...rest } = patch;
  return {
    id: String(nextLead++), createdTime: metaTime(Date.now() - 60_000), formId: FORM, adId: '777', adsetId: null, campaignId: null, adName: 'Diwali', campaignName: 'Festive',
    fieldData: [{ name: 'full_name', values: ['Asha Rao'] }, ...(phone ? [{ name: 'phone_number', values: [phone] }] : [])], ...rest,
  };
};
const store = (lead: MetaLead, account = accountA, conn = connA, page = pageA) =>
  withTenant({ accountId: account, role: 'owner' }, (tx) => storeFetchedLeadTx(tx, account, conn, page, lead), getWorkerPrisma());
async function arrive(patch: Parameters<typeof metaLead>[0] = {}): Promise<{ id: string; lead: MetaLead; contactId: string | null }> {
  const lead = metaLead(patch);
  await store(lead);
  const [row] = await q<{ id: string; contact_id: string | null }>('SELECT id::text, contact_id::text FROM meta_leads WHERE account_id=$1 AND leadgen_id=$2', [accountA, lead.id]);
  return { id: row.id, lead, contactId: row.contact_id };
}
const followup = async (leadId: string) => (await q<{ status: string; reason: string | null }>('SELECT status, reason FROM meta_lead_followups WHERE lead_id=$1', [leadId]))[0];
const intents = (leadId: string) => q<{ status: string }>('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:ad-lead:${leadId}`]);
const jobsOf = (leadId: string) => q<{ id: string; dedupe_key: string; max_attempts: number }>(
  "SELECT id::text, dedupe_key, max_attempts FROM jobs WHERE type='meta.lead_followup' AND tenant_id=$1 AND payload->>'leadId'=$2 ORDER BY created_at", [accountA, leadId]);
/** Runs the lead's queued job the way the worker does (dispatchOnce records the job id). */
const run = async (leadId: string, attempt?: { attempts: number; maxAttempts: number }) => {
  const [job] = await jobsOf(leadId);
  return withLeaseScope(() => {}, () => handleLeadFollowupJob(accountA, { accountId: accountA, leadId }, attempt), job?.id);
};

const claimed = async (leadId: string) => (await count('meta_lead_followups WHERE lead_id=$1 AND send_claimed_at IS NOT NULL', [leadId])) === 1;
const alerts = () => q<{ user_id: string; type: string; link: string; body: string; dedupe_key: string }>(
  "SELECT user_id::text, type, link, body, dedupe_key FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'ad-lead-daily-limit:%'", [accountA]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('lead form auto-reply on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Followup test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[admin, agent, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Followup A',$2),($3,'Followup B',$4)", [accountA, admin, accountB, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($4,$5,'owner')", [accountA, admin, agent, accountB, ownerB]);
    const scopes = ['leads_retrieval', 'pages_manage_metadata', 'pages_read_engagement', 'pages_manage_ads'];
    await q(`INSERT INTO meta_ad_connections(id,account_id,connected_by,status,page_id,page_token_enc,scopes) VALUES
      ($1,$2,$3,'active',$4,$5,$6),($7,$8,$9,'active',$10,$5,$6)`, [connA, accountA, admin, pageA, encrypt('PAGE-TOKEN'), scopes, connB, accountB, ownerB, pageB]);
    await q(`INSERT INTO meta_lead_forms(account_id,connection_id,form_id,name) VALUES($1,$2,$3,'Spring form')`, [accountA, connA, FORM]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES
      ($1,$2,$3,$4,'test-token','connected',true),($5,$6,$7,$8,'test-token','connected',true)`,
    [numberA, accountA, admin, `pn-${accountA}`, numberB, accountB, ownerB, `pn-${accountB}`]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES
      ($1,$2,'lead_hello','en','Marketing','APPROVED','Hi {{1}}, thanks for filling in {{2}}'),($3,$4,'lead_hello','en','Marketing','APPROVED','Hi {{1}} {{2}}')`,
    [accountA, admin, accountB, ownerB]);
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[admin, agent, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    process.env.AD_LEAD_FOLLOWUP_ENABLED = 'true';
    mocks.send.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.x' });
    await q('DELETE FROM meta_lead_followup_rules WHERE account_id = ANY($1::uuid[])', [[accountA, accountB]]);
    await saveRule();
    await q("UPDATE meta_lead_followup_rules SET enabled_at = now() - interval '1 hour' WHERE account_id=$1", [accountA]);
  });

  /** A webhook delivery and its fetch, as the worker runs them. */
  async function webhook(lead: MetaLead) {
    await handlePageWebhookJob({ object: 'page', entry: [{ id: pageA, changes: [{ field: 'leadgen', value: { leadgen_id: lead.id, page_id: pageA, form_id: FORM } }] }] });
    mocks.getLead.mockResolvedValue(lead);
    await handleLeadgenFetchJob(accountA, { leadgenId: lead.id });
    return (await q<{ id: string }>('SELECT id::text FROM meta_leads WHERE account_id=$1 AND leadgen_id=$2', [accountA, lead.id]))[0].id;
  }

  it('does nothing while the switch is off', async () => {
    delete process.env.AD_LEAD_FOLLOWUP_ENABLED;
    const id = await webhook(metaLead());
    expect(await count("meta_leads WHERE id=$1 AND status='fetched'", [id])).toBe(1);
    expect(await followup(id)).toBeUndefined();
    expect(await jobsOf(id)).toEqual([]);
    await handleLeadFollowupJob(accountA, { leadId: id });
    expect(await followup(id)).toBeUndefined();

    // Switched off while a job waits: it settles before any place in the daily limit is taken.
    process.env.AD_LEAD_FOLLOWUP_ENABLED = 'true';
    const queued = await arrive();
    delete process.env.AD_LEAD_FOLLOWUP_ENABLED;
    await q("DELETE FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'ad-lead-daily-limit:%'", [accountA]);
    await run(queued.id);
    expect(await followup(queued.id)).toEqual({ status: 'skipped', reason: 'disabled' });
    expect(await claimed(queued.id)).toBe(false);
    expect(await intents(queued.id)).toEqual([]);
    expect(await alerts()).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('sends the template once for a lead, whatever is delivered or run again', async () => {
    const lead = metaLead();
    const id = await webhook(lead);
    expect(await followup(id)).toEqual({ status: 'queued', reason: null });
    await run(id);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ accountId: accountA, templateName: 'lead_hello', language: 'en', params: ['Asha', 'Spring form'], bodyValuesOnly: true });
    expect(await followup(id)).toEqual({ status: 'sent', reason: null });
    expect(await intents(id)).toEqual([{ status: 'accepted' }]);

    await webhook(lead); // Meta delivers the same webhook again
    await store(lead); // the 15-minute backfill reads it again
    await run(id);
    await run(id);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(await jobsOf(id)).toEqual([expect.objectContaining({ dedupe_key: `meta-lead-followup:${accountA}:${id}`, max_attempts: 3 })]);
    // The lead is still not opted in to anything.
    expect(await count('contacts c JOIN meta_leads l ON l.contact_id=c.id WHERE l.id=$1 AND c.opted_in_at IS NOT NULL', [id])).toBe(0);
  });

  it('sends once when two workers run the job at the same time', async () => {
    const { id } = await arrive();
    mocks.send.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({}), 300)));
    const results = await Promise.allSettled([run(id), run(id)]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(UncertainDispatchError);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    // The slower worker may have noted 'unclear' while the first was sending; the first one's result stands.
    expect(await followup(id)).toEqual({ status: 'sent', reason: null });
  });

  it('needs the recorded consent: the database refuses a live rule without it, and nothing is queued', async () => {
    await expect(q('UPDATE meta_lead_followup_rules SET consent_confirmed_at=NULL WHERE account_id=$1', [accountA])).rejects.toThrow(/consent_check/);
    const off = await saveRule({ enabled: false, consentConfirmed: false });
    expect(off).toMatchObject({ enabled: false, consentConfirmedAt: null });
    const { id } = await arrive();
    expect(await followup(id)).toBeUndefined();
    expect(await jobsOf(id)).toEqual([]);
  });

  it('never messages leads from before the rule was on, and records one that came too late', async () => {
    const before = await arrive({ createdTime: metaTime(Date.now() - 2 * 3_600_000) });
    expect(await followup(before.id)).toBeUndefined();
    const undated = await arrive({ createdTime: null });
    expect(await followup(undated.id)).toBeUndefined();
    await q("UPDATE meta_lead_followup_rules SET enabled_at = now() - interval '3 days' WHERE account_id=$1", [accountA]);
    const late = await arrive({ createdTime: metaTime(Date.now() - 25 * 3_600_000) });
    expect(await followup(late.id)).toEqual({ status: 'skipped', reason: 'lead_too_old' });
    expect(await jobsOf(late.id)).toEqual([]);
    // Off and on again starts from now.
    await saveRule({ enabled: false });
    await saveRule();
    expect(await followup((await arrive()).id)).toBeUndefined();
  });

  it('skips opted-out and blocked contacts, leads without a number, and a second lead within a day', async () => {
    const cases: [string, (contactId: string | null) => Promise<unknown>, Parameters<typeof metaLead>[0]][] = [
      ['contact_opted_out', (c) => q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [c]), {}],
      ['contact_blocked', (c) => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [c]), {}],
      ['no_phone', async () => undefined, { phone: null }],
      ['missing_value', async () => undefined, { fieldData: [{ name: 'phone_number', values: ['+91 9812345670'] }] }],
    ];
    for (const [reason, change, patch] of cases) {
      const { id, contactId } = await arrive(patch);
      await change(contactId);
      await run(id);
      expect(await followup(id), reason).toEqual({ status: 'skipped', reason });
      expect(await intents(id)).toEqual([]);
    }
    const phone = '+91 9811112222';
    const first = await arrive({ phone }), second = await arrive({ phone });
    await run(first.id);
    await run(second.id);
    expect(await followup(first.id)).toEqual({ status: 'sent', reason: null });
    expect(await followup(second.id)).toEqual({ status: 'skipped', reason: 'recent_followup' });
    expect(await intents(second.id)).toEqual([]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing from a suspended or closing workspace, and says so instead of "unclear"', async () => {
    for (const status of ['admin_suspended', 'closing']) {
      const { id } = await arrive();
      await q(status === 'closing'
        ? "INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now() + interval '30 days')"
        : "INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [accountA]);
      try {
        await run(id);
      } finally {
        await q('DELETE FROM account_lifecycle WHERE account_id=$1', [accountA]);
      }
      expect(await followup(id), status).toEqual({ status: 'skipped', reason: 'workspace_suspended' });
      expect(await intents(id)).toEqual([]);
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('keeps an unclear send for review: marked sent never sends again, send again sends exactly once', async () => {
    const lost = () => mocks.send.mockRejectedValueOnce(new TypeError('fetch failed'));
    const one = await arrive();
    lost();
    await expect(run(one.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(await intents(one.id)).toEqual([{ status: 'unknown' }]);
    expect(await followup(one.id)).toEqual({ status: 'unclear', reason: 'outcome_unknown' });
    await expect(run(one.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(mocks.send).toHaveBeenCalledTimes(1);

    const listed = (await listNeedsReview(asAdmin)).items;
    expect(listed).toEqual([expect.objectContaining({ kind: 'other', contact: { id: one.contactId, name: 'Asha Rao' }, can_send_again: true })]);
    expect((await listNeedsReview(asB)).items).toEqual([]);
    await resolveNeedsReview(asAdmin, listed[0].id, 'was_sent');
    expect((await jobsOf(one.id)).map((j) => j.dedupe_key)).toContain(`needs-review:${listed[0].id}`);
    expect(await jobsOf(one.id)).toHaveLength(2);
    await run(one.id);
    expect(await followup(one.id)).toEqual({ status: 'sent', reason: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    const two = await arrive();
    lost();
    await expect(run(two.id)).rejects.toBeInstanceOf(UncertainDispatchError);
    await q("UPDATE jobs SET status='failed' WHERE tenant_id=$1 AND payload->>'leadId'=$2", [accountA, two.id]);
    // Reviewed days later: the admin's "send again" still sends.
    await q("UPDATE meta_leads SET lead_created_at = now() - interval '3 days' WHERE id=$1", [two.id]);
    const [item] = (await listNeedsReview(asAdmin)).items;
    expect(await resolveNeedsReview(asAdmin, item.id, 'send_again')).toMatchObject({ requeued: true });
    expect(await jobsOf(two.id)).toHaveLength(2);
    await run(two.id);
    await run(two.id);
    expect(mocks.send).toHaveBeenCalledTimes(3); // one, two (lost), two again
    expect(await followup(two.id)).toEqual({ status: 'sent', reason: null });
  });

  it('records a refusal by Meta and does not try again', async () => {
    const { id } = await arrive();
    mocks.send.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 400 } as never));
    await run(id);
    expect(await followup(id)).toEqual({ status: 'failed', reason: 'provider_rejected' });
    await run(id);
    expect(mocks.send).toHaveBeenCalledTimes(1);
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

  it('never leaves a lead queued after the last attempt, and a job queued again can still send', async () => {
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
    expect(await intents(id)).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
    await run(id);
    expect(await followup(id)).toEqual({ status: 'sent', reason: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('stops when the rule, the switch, the lead or the connection changed between queue and run', async () => {
    const changes: [string, (leadId: string) => Promise<unknown>][] = [
      ['rule_disabled', () => saveRule({ enabled: false })],
      ['disabled', async () => { process.env.AD_LEAD_FOLLOWUP_ENABLED = 'false'; }],
      ['lead_erased', (leadId) => deleteLead({ accountId: accountA, userId: admin }, leadId)],
      ['no_rule', () => withTenant(asAdmin, (tx) => deleteLeadFollowupRule(tx, asAdmin, FORM))],
    ];
    for (const [reason, change] of changes) {
      process.env.AD_LEAD_FOLLOWUP_ENABLED = 'true';
      await saveRule();
      await q("UPDATE meta_lead_followup_rules SET enabled_at = now() - interval '1 hour' WHERE account_id=$1", [accountA]);
      const { id } = await arrive();
      await change(id);
      await run(id);
      expect(await followup(id), reason).toEqual({ status: 'skipped', reason });
    }
    process.env.AD_LEAD_FOLLOWUP_ENABLED = 'true';
    await saveRule();
    await q("UPDATE meta_lead_followup_rules SET enabled_at = now() - interval '1 hour' WHERE account_id=$1", [accountA]);
    // A lead of the ad account that was connected before.
    const old = randomUUID();
    await q("INSERT INTO meta_ad_connections(id,account_id,connected_by,status,page_id,page_token_enc,scopes) VALUES($1,$2,$3,'disconnected',$4,'','{}')", [old, accountA, admin, pageA]);
    const lead = metaLead();
    await store(lead, accountA, old);
    const [{ id }] = await q<{ id: string }>('SELECT id::text FROM meta_leads WHERE leadgen_id=$1 AND account_id=$2', [lead.id, accountA]);
    await run(id);
    expect(await followup(id)).toEqual({ status: 'skipped', reason: 'connection_changed' });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('checks a rule when it is saved, and audits it without content', async () => {
    const refused = async (patch: Partial<LeadFollowupRuleInput>, code: string) => {
      const error = await saveRule(patch).then(() => null, (e: unknown) => e);
      expect(error, code).toBeInstanceOf(LeadFollowupRuleError);
      expect((error as LeadFollowupRuleError).code).toBe(code);
    };
    await refused({ formId: '42' }, 'form_not_found');
    await refused({ templateName: 'nope' }, 'template_not_found');
    await refused({ whatsappConfigId: numberB }, 'number_not_found');
    await refused({ variableMap: { 1: 'full_name' } }, 'variables_invalid');
    await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,header_type,header_content) VALUES($1,$2,'lead_header','en','Marketing','APPROVED','Hi','text','Hi {{1}}')", [accountA, admin]);
    await refused({ templateName: 'lead_header', variableMap: {} }, 'template_refused');

    const [first] = await q<{ consent_confirmed_at: Date; consent_confirmed_by: string }>('SELECT consent_confirmed_at, consent_confirmed_by::text FROM meta_lead_followup_rules WHERE account_id=$1', [accountA]);
    expect(first.consent_confirmed_by).toBe(admin);
    await saveRule({ whatsappConfigId: numberA });
    expect((await q('SELECT consent_confirmed_at, consent_confirmed_by::text FROM meta_lead_followup_rules WHERE account_id=$1', [accountA]))[0]).toEqual(first);
    const [audit] = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='meta_leads.followup_rule' LIMIT 1", [accountA]);
    expect(audit).toEqual({ metadata: { formId: FORM, enabled: true, consent: true } });
    const settings = await withTenant(asAgent, (tx) => leadFollowupSettings(tx, accountA));
    expect(settings.rules).toHaveLength(1);
    expect(settings.templates.find((t) => t.name === 'lead_hello')?.variable_count).toBe(2);
  });

  it('keeps workspaces and roles apart', async () => {
    const { id } = await arrive();
    await withTenant(asB, async (tx) => {
      expect(await listLeadFollowupRules(tx, accountA)).toEqual([]);
      expect(await tx.$queryRaw<unknown[]>`SELECT 1 FROM meta_lead_followups`).toEqual([]);
      expect(await tx.$executeRaw`UPDATE meta_lead_followup_rules SET enabled=false WHERE account_id=${accountA}::uuid`).toBe(0);
      expect(await deleteLeadFollowupRule(tx, asB, FORM)).toBe(false);
    });
    await expect(withTenant(asB, (tx) => saveLeadFollowupRule(tx, asB, rule))).rejects.toMatchObject({ code: 'form_not_found' });

    // B has a rule for the same form id; A's lead never uses it.
    await q('INSERT INTO meta_lead_forms(account_id,connection_id,form_id,name) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [accountB, connB, FORM, 'B form']);
    await withTenant(asB, (tx) => saveLeadFollowupRule(tx, asB, rule));
    await q("UPDATE meta_lead_followup_rules SET enabled_at = now() - interval '1 hour' WHERE account_id=$1", [accountB]);
    await q('DELETE FROM meta_lead_followup_rules WHERE account_id=$1', [accountA]);
    expect(await followup((await arrive()).id)).toBeUndefined();
    await run(id);
    expect(await followup(id)).toEqual({ status: 'skipped', reason: 'no_rule' });
    expect(await count('meta_lead_followups WHERE account_id=$1', [accountB])).toBe(0);
    await saveRule();

    // The app role never writes results; an agent and the worker never write rules.
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO meta_lead_followups(account_id,lead_id) VALUES(${accountA}::uuid,${id}::uuid)`)).rejects.toThrow();
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE meta_lead_followups SET status='sent'`)).rejects.toThrow();
    expect(await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE meta_lead_followup_rules SET enabled=false`)).toBe(0);
    await expect(withTenant(asAgent, (tx) => tx.$executeRaw`INSERT INTO meta_lead_followup_rules(account_id,form_id,template_name) VALUES(${accountA}::uuid,'9','x')`)).rejects.toThrow();
    await expect(withTenant({ accountId: accountA, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE meta_lead_followup_rules SET enabled=false`, getWorkerPrisma())).rejects.toThrow();
  });

  it('counts leads per ad, and shows the follow-up on a lead and in the CSV only while on', async () => {
    const adId = String(randomInt(1e9, 2e9));
    const kept = await arrive({ adId }), erased = await arrive({ adId });
    await arrive({ adId });
    await deleteLead({ accountId: accountA, userId: admin }, erased.id);
    await store(metaLead({ adId }), accountB, connB, pageB);
    const mine = (await listLeadsByAd(asAgent, {})).find((row) => row.adId === adId);
    expect(mine).toMatchObject({ adName: 'Diwali', campaignName: 'Festive', leads: 2 });
    expect((await listLeadsByAd(asB, {})).find((row) => row.adId === adId)).toMatchObject({ leads: 1 });

    const find = async () => (await listLeads(asAdmin, { adId })).leads.find((l) => l.id === kept.id)!;
    expect((await find()).followup).toEqual({ status: 'queued', reason: null });
    expect((await exportLeadsCsv(asAdmin, { adId })).csv).toContain('Auto-reply');
    delete process.env.AD_LEAD_FOLLOWUP_ENABLED;
    expect('followup' in (await find())).toBe(false);
    expect((await exportLeadsCsv(asAdmin, { adId })).csv).not.toContain('Auto-reply');
  });

  describe('daily limit', () => {
    const setLimit = (dailyLimit: number) => saveRule({ dailyLimit });
    const skipped = { status: 'skipped', reason: 'daily_limit' }, sent = { status: 'sent', reason: null };
    const reset = async () => {
      await q('UPDATE meta_lead_followups SET send_claimed_at=NULL WHERE account_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM meta_lead_followup_settings WHERE account_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [accountA]);
      await q('DELETE FROM notifications WHERE account_id=$1', [accountA]);
    };
    beforeEach(reset);
    afterAll(reset);
    const setZone = (zone: string) => q(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2)
      ON CONFLICT(account_id) DO UPDATE SET timezone=EXCLUDED.timezone`, [accountA, zone]);

    it('holds under parallel jobs, and a lead over it is never messaged later', async () => {
      await setLimit(3);
      const leads = [];
      for (let i = 0; i < 8; i++) leads.push(await arrive());
      await Promise.all(leads.map((lead) => run(lead.id)));
      expect(mocks.send).toHaveBeenCalledTimes(3);
      const over: string[] = [];
      for (const { id } of leads) {
        const result = await followup(id);
        const isSent = result.status === 'sent';
        expect(result).toEqual(isSent ? sent : skipped);
        expect(await claimed(id)).toBe(isSent);
        expect(await intents(id)).toHaveLength(isSent ? 1 : 0);
        if (!isSent) over.push(id);
      }
      expect(over).toHaveLength(5);

      // Once the limit is reached, a further lead does not open an empty conversation either.
      const late = await arrive();
      await run(late.id);
      expect(await followup(late.id)).toEqual(skipped);
      expect(await count('conversations WHERE account_id=$1 AND contact_id=$2', [accountA, late.contactId])).toBe(0);

      await setLimit(5000);
      await run(over[0]);
      await q(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('meta.lead_followup',$1::uuid,$2::jsonb,$3)`,
        [accountA, JSON.stringify({ accountId: accountA, leadId: over[0] }), `again:${over[0]}`]);
      await run(over[0], { attempts: 3, maxAttempts: 3 });
      expect(await followup(over[0])).toEqual(skipped);
      expect(mocks.send).toHaveBeenCalledTimes(3);
      const next = await arrive();
      await run(next.id);
      expect(await followup(next.id)).toEqual(sent);
    });

    it('counts unclear and refused sends too', async () => {
      await setLimit(1);
      for (const [error, result] of [
        [new TypeError('fetch failed'), { status: 'unclear', reason: 'outcome_unknown' }],
        [new MetaApiError('refused', { httpStatus: 400 } as never), { status: 'failed', reason: 'provider_rejected' }],
      ] as const) {
        await q('UPDATE meta_lead_followups SET send_claimed_at=NULL WHERE account_id=$1', [accountA]);
        const one = await arrive(), two = await arrive();
        mocks.send.mockRejectedValueOnce(error);
        await run(one.id).catch((e: unknown) => expect(e).toBeInstanceOf(UncertainDispatchError));
        expect(await followup(one.id)).toEqual(result);
        expect(await claimed(one.id)).toBe(true);
        await run(two.id);
        expect(await followup(two.id)).toEqual(skipped);
      }
      expect(mocks.send).toHaveBeenCalledTimes(2);
      await q("DELETE FROM outbound_intents WHERE account_id=$1 AND status='unknown'", [accountA]);
    });

    it('does not count a retried job twice or refuse it for its own place', async () => {
      await setLimit(1);
      const { id } = await arrive();
      const broken = vi.spyOn(dispatch, 'dispatchOnce').mockRejectedValueOnce(new Error('connection lost'));
      try {
        await expect(run(id, { attempts: 1, maxAttempts: 3 })).rejects.toThrow('connection lost');
      } finally {
        broken.mockRestore();
      }
      expect(await claimed(id)).toBe(true);
      expect(mocks.send).not.toHaveBeenCalled();
      await run(id);
      expect(await followup(id)).toEqual(sent);
      expect(await count('meta_lead_followups WHERE account_id=$1 AND send_claimed_at IS NOT NULL', [accountA])).toBe(1);
    });

    it('never refuses an admin\'s "Send again", also for a lead from before the limit existed', async () => {
      await setLimit(1);
      const old = await arrive(), first = await arrive();
      await run(first.id);
      // Unclear, no intent (Needs review removed it) and no place in the limit.
      await q("UPDATE meta_lead_followups SET status='unclear', reason='outcome_unknown', settled_at=now() WHERE lead_id=$1", [old.id]);
      await run(old.id);
      expect(await followup(old.id)).toEqual(sent);
      expect(await claimed(old.id)).toBe(true);
      expect(mocks.send).toHaveBeenCalledTimes(2);
      const next = await arrive();
      await run(next.id);
      expect(await followup(next.id)).toEqual(skipped);
    });

    it("starts again at midnight in the workspace's time zone (India time when none is set)", async () => {
      await setLimit(1);
      for (const stored of ['Asia/Kolkata', 'Pacific/Honolulu', null]) {
        if (stored) await setZone(stored); else await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [accountA]);
        const zone = stored ?? 'Asia/Kolkata';
        await q('UPDATE meta_lead_followups SET send_claimed_at=NULL WHERE account_id=$1', [accountA]);
        const first = await arrive();
        await run(first.id);
        expect(await followup(first.id), zone).toEqual(sent);
        const midnight = localMidnight(localDay(new Date(), zone), zone).getTime();
        const move = (leadId: string, at: number) => q('UPDATE meta_lead_followups SET send_claimed_at=$2 WHERE lead_id=$1', [leadId, new Date(at)]);
        await move(first.id, midnight);
        const today = await arrive();
        await run(today.id);
        expect(await followup(today.id), zone).toEqual(skipped);
        await move(first.id, midnight - 1000);
        const next = await arrive();
        await run(next.id);
        expect(await followup(next.id), zone).toEqual(sent);
      }
    });

    it('tells the owner and the admins once a day each per limit, with the number only', async () => {
      await setLimit(1);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountA, ownerB]);
      try {
        for (let i = 0; i < 3; i++) await run((await arrive()).id);
        // Raised and reached again on the same day: told again, once.
        await setLimit(2);
        for (let i = 0; i < 3; i++) await run((await arrive()).id);
        expect(mocks.send).toHaveBeenCalledTimes(2);
      } finally {
        await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [accountA, ownerB]);
      }
      const rows = await alerts();
      expect(rows).toHaveLength(4);
      for (const limit of [1, 2]) {
        const told = rows.filter((row) => row.dedupe_key === `ad-lead-daily-limit:${localDay(new Date(), 'Asia/Kolkata')}:${limit}`);
        expect(told.map((row) => row.user_id).sort()).toEqual([admin, ownerB].sort());
        for (const row of told) expect(row).toMatchObject({ type: 'automation_notice', link: '/ads', body: expect.stringContaining(`daily limit of ${limit} automatic`) });
      }
      expect(rows[0].body).not.toMatch(/Asha|Spring|98\d/);
    });

    it('is 200 until an admin changes it, and is audited as a number', async () => {
      const settings = () => withTenant(asAgent, (tx) => leadFollowupSettings(tx, accountA));
      expect((await settings()).dailyLimit).toBe(200);
      await q(`WITH l AS (INSERT INTO meta_leads(account_id,connection_id,leadgen_id,form_id,status)
          SELECT $1::uuid,$2::uuid,(700000000000 + n)::text,$3,'erased' FROM generate_series(1,199) n RETURNING id)
        INSERT INTO meta_lead_followups(account_id,lead_id,form_id,status,settled_at,send_claimed_at) SELECT $1::uuid,id,$3,'sent',now(),now() FROM l`, [accountA, connA, FORM]);
      const last = await arrive(), over = await arrive();
      await run(last.id);
      await run(over.id);
      expect(await followup(last.id)).toEqual(sent);
      expect(await followup(over.id)).toEqual(skipped);

      await setLimit(50);
      expect((await settings()).dailyLimit).toBe(50);
      await saveRule();
      expect((await settings()).dailyLimit).toBe(50);
      expect(await q('SELECT daily_limit, updated_by::text FROM meta_lead_followup_settings WHERE account_id=$1', [accountA])).toEqual([{ daily_limit: 50, updated_by: admin }]);
      expect(await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='meta_leads.followup_rule' AND metadata ? 'dailyLimit' AND metadata->>'dailyLimit'='50'", [accountA]))
        .toEqual([{ metadata: { formId: FORM, enabled: true, consent: true, dailyLimit: 50 } }]);
      for (const bad of [0, 5001])
        await expect(q('UPDATE meta_lead_followup_settings SET daily_limit=$2 WHERE account_id=$1', [accountA, bad])).rejects.toThrow(/daily_limit_check/);
    });

    it('keeps workspaces and roles apart', async () => {
      await q('INSERT INTO meta_lead_followup_settings(account_id,daily_limit) VALUES($1,1)', [accountB]);
      const other = metaLead();
      await store(other, accountB, connB, pageB);
      await q(`INSERT INTO meta_lead_followups(account_id,lead_id,status,settled_at,send_claimed_at)
        SELECT account_id,id,'sent',now(),now() FROM meta_leads WHERE account_id=$1 AND leadgen_id=$2
        ON CONFLICT(account_id,lead_id) DO UPDATE SET send_claimed_at=now()`, [accountB, other.id]);
      // B's limit row (1) does not apply to A, and B's claim does not count against A's limit of 2.
      await setLimit(2);
      for (const expected of [sent, sent, skipped]) {
        const { id } = await arrive();
        await run(id);
        expect(await followup(id)).toEqual(expected);
      }

      await withTenant(asB, async (tx) => {
        expect(await tx.$queryRaw`SELECT daily_limit FROM meta_lead_followup_settings`).toEqual([{ daily_limit: 1 }]);
        expect(await tx.$executeRaw`UPDATE meta_lead_followup_settings SET daily_limit=9 WHERE account_id=${accountA}::uuid`).toBe(0);
      });
      expect(await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE meta_lead_followup_settings SET daily_limit=9`)).toBe(0);
      await expect(withTenant(asB, (tx) => tx.$executeRaw`INSERT INTO meta_lead_followup_settings(account_id) VALUES(${accountA}::uuid)`)).rejects.toThrow();
      const worker = { accountId: accountA, role: 'owner' as const };
      await expect(withTenant(worker, (tx) => tx.$executeRaw`UPDATE meta_lead_followup_settings SET daily_limit=9`, getWorkerPrisma())).rejects.toThrow();
      await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE meta_lead_followups SET send_claimed_at=NULL`)).rejects.toThrow();
      expect(await q('SELECT daily_limit FROM meta_lead_followup_settings WHERE account_id=$1', [accountA])).toEqual([{ daily_limit: 2 }]);
    });
  });
});
