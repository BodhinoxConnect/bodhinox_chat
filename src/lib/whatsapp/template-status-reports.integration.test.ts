/// <reference types="vite/client" />
// Template reports with statuses Meta added later (backlog 70 a) on a real PostgreSQL: reinstated and archived ones, ones the
// app does not know, Meta's recommendation in the history, and the one extra sync an hour. Meta is a stub.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { queueTemplateSync, runScheduledTemplateSync } from './template-sync-job';
import { handleTemplateWebhookChange } from './template-webhook';

const HOUR = 3_600_000;
const seed = String(Date.now()).slice(-9);
const WABA_A = `71${seed}`, WABA_B = `72${seed}`, META_ID = `73${seed}`, NAME = `report_${seed}`;

describe.skipIf(!fixtureDatabaseUrls())('template status reports (real database)', { timeout: 60_000 }, () => {
  let pair: TenantPair;
  let templateId: string;
  let otherId: string;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const ids = () => [pair.a.accountId, pair.b.accountId];
  const report = (value: Record<string, unknown>, metaId = META_ID, wabaId = WABA_A) => handleTemplateWebhookChange(
    { field: 'message_template_status_update', wabaId, value: { message_template_id: metaId, message_template_name: NAME, message_template_language: 'en_US', ...value } },
    createAdminClient({ accountId: pair.a.accountId, role: 'owner' }));
  const stored = async (id = templateId) => (await q('SELECT status, rejection_reason, category FROM message_templates WHERE id=$1', [id]))[0];
  const history = (id = templateId) => q('SELECT status, reason, source FROM template_status_events WHERE template_id=$1 ORDER BY created_at, id', [id]);
  const syncs = () => q("SELECT tenant_id::text, status, run_at, dedupe_key FROM jobs WHERE type='whatsapp.template_sync' AND tenant_id=ANY($1::uuid[]) ORDER BY run_at", [ids()]);
  const campaign = async () => (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients)
    VALUES($1,$2,'Report campaign',$3,'en_US','sending',1) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, NAME]))[0].id as string;
  const campaignState = async (id: string) => (await q('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [id]))[0];
  const add = async (accountId: string, userId: string, wabaId: string, status: string) => (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,body_text,status,meta_template_id,waba_id)
    VALUES($1,$2,$3,'en_US','Marketing','Hi',$4,$5,$6) RETURNING id::text`, [accountId, userId, NAME, status, META_ID, wabaId]))[0].id as string;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'tplreports' });
    await q('UPDATE whatsapp_config SET waba_id=$2 WHERE account_id=$1', [pair.a.accountId, WABA_A]);
    await q('UPDATE whatsapp_config SET waba_id=$2 WHERE account_id=$1', [pair.b.accountId, WABA_B]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('TEMPLATE_HELP_ENABLED', '');
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])", [ids()]);
    await q('DELETE FROM broadcasts WHERE account_id=$1 AND template_name=$2', [pair.a.accountId, NAME]);
    await q('DELETE FROM message_templates WHERE account_id=ANY($1::uuid[]) AND name=$2', [ids(), NAME]);
    templateId = await add(pair.a.accountId, pair.a.users.owner.userId, WABA_A, 'APPROVED');
    otherId = await add(pair.b.accountId, pair.b.users.owner.userId, WABA_B, 'APPROVED');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants(ids());
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it.each(['FLAGGED', 'LOCKED', 'UNARCHIVED', 'DELETED', 'LIMIT_EXCEEDED', 'SOMETHING_NEW'])(
    'keeps the stored status for %s, notes it once and queues one sync, for its own workspace only', async (event) => {
      const id = await campaign();
      for (let i = 0; i < 2; i++) await report({ event, reason: 'NONE', message_template_category: 'UTILITY' });
      expect(await stored()).toEqual({ status: 'APPROVED', rejection_reason: null, category: 'Marketing' });
      expect(await history()).toEqual([{ status: 'APPROVED', reason: event, source: 'webhook' }]);
      expect(await campaignState(id)).toMatchObject({ status: 'sending' });
      expect((await syncs()).map((job) => job.tenant_id)).toEqual([pair.a.accountId]);
      expect(await stored(otherId)).toMatchObject({ status: 'APPROVED' });
      expect(await history(otherId)).toEqual([]);
    });

  it('keeps a paused template paused when Meta reports it as flagged', async () => {
    await q("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [templateId]);
    await report({ event: 'FLAGGED' });
    expect(await stored()).toMatchObject({ status: 'PAUSED' });
  });

  it('queues a sync, and makes no template, for an unknown status of a template it never saw', async () => {
    await report({ event: 'FLAGGED', message_template_name: `${NAME}_new` }, `${META_ID}9`);
    expect(await q('SELECT 1 FROM message_templates WHERE meta_template_id=$1', [`${META_ID}9`])).toEqual([]);
    expect(await syncs()).toHaveLength(1);
  });

  it('stores a reinstated template as approved; the campaign it paused stays paused', async () => {
    const id = await campaign();
    await report({ event: 'DISABLED' });
    expect(await campaignState(id)).toEqual({ status: 'paused', pause_reason: 'template_unavailable' });
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    await report({ event: 'REINSTATED' });
    expect(await stored()).toMatchObject({ status: 'APPROVED', rejection_reason: null });
    expect(await campaignState(id)).toEqual({ status: 'paused', pause_reason: 'template_unavailable' });
    expect(await q("SELECT 1 FROM jobs WHERE payload->>'broadcastId'=$1", [id])).toEqual([]);
  });

  it('stores an archived template as disabled with its reason, twice the same, and pauses its campaign', async () => {
    const id = await campaign();
    for (let i = 0; i < 2; i++) await report({ event: 'ARCHIVED', reason: 'NONE' });
    expect(await stored()).toMatchObject({ status: 'DISABLED', rejection_reason: 'ARCHIVED' });
    expect(await history()).toEqual([{ status: 'DISABLED', reason: 'ARCHIVED', source: 'webhook' }]);
    expect(await campaignState(id)).toEqual({ status: 'paused', pause_reason: 'template_unavailable' });
  });

  it("keeps Meta's recommendation in the history while the help is on, once, and only the code otherwise", async () => {
    const rejected = { event: 'REJECTED', reason: 'INVALID_FORMAT', rejection_info: { reason: 'Two variables\nin a row.', recommendation: '<b>Add</b> text between them.' } };
    await report(rejected);
    expect(await history()).toEqual([{ status: 'REJECTED', reason: 'INVALID_FORMAT', source: 'webhook' }]);
    vi.stubEnv('TEMPLATE_HELP_ENABLED', 'true');
    for (let i = 0; i < 2; i++) await report(rejected);
    const lines = await history();
    expect(lines).toHaveLength(2);
    expect(lines[1].reason).toBe('INVALID_FORMAT\nTwo variables in a row.\n<b>Add</b> text between them.');
    // The template itself carries the code alone: alerts and outgoing webhooks are unchanged.
    expect(await stored()).toMatchObject({ status: 'REJECTED', rejection_reason: 'INVALID_FORMAT' });
    vi.stubGlobal('fetch', meta('REJECTED', 'INVALID_FORMAT'));
    await runScheduledTemplateSync(pair.a.accountId);
    expect(await history()).toHaveLength(2);
  });

  const meta = (status: string, rejected_reason = 'NONE') => vi.fn(async () => Response.json({ data: [{
    id: META_ID, name: NAME, language: 'en_US', status, category: 'MARKETING', rejected_reason, components: [{ type: 'BODY', text: 'Hi' }],
  }] }));

  it('reads the same statuses in the sync', async () => {
    vi.stubGlobal('fetch', meta('FLAGGED'));
    for (let i = 0; i < 2; i++) await runScheduledTemplateSync(pair.a.accountId);
    expect(await stored()).toMatchObject({ status: 'APPROVED' });
    expect(await history()).toEqual([{ status: 'APPROVED', reason: 'FLAGGED', source: 'sync' }]);
    vi.stubGlobal('fetch', meta('ARCHIVED'));
    await runScheduledTemplateSync(pair.a.accountId);
    expect(await stored()).toMatchObject({ status: 'DISABLED', rejection_reason: 'ARCHIVED' });
    // Unknown again: neither the status nor its reason is touched.
    vi.stubGlobal('fetch', meta('LOCKED'));
    await runScheduledTemplateSync(pair.a.accountId);
    expect(await stored()).toMatchObject({ status: 'DISABLED', rejection_reason: 'ARCHIVED' });
    vi.stubGlobal('fetch', meta('REINSTATED'));
    await runScheduledTemplateSync(pair.a.accountId);
    expect(await stored()).toMatchObject({ status: 'APPROVED', rejection_reason: null });
  });

  it('gives no approval alert for a flagged report between two syncs', async () => {
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    await q("INSERT INTO template_status_events(account_id,template_id,status,source,created_at) VALUES($1,$2,'PENDING','submit',now()-interval '9 days'),($1,$2,'APPROVED','sync',now()-interval '8 days')", [pair.a.accountId, templateId]);
    await report({ event: 'FLAGGED' });
    vi.stubGlobal('fetch', meta('APPROVED'));
    await runScheduledTemplateSync(pair.a.accountId);
    expect(await q("SELECT 1 FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'template-approved:%'", [pair.a.accountId])).toEqual([]);
  });

  it('queues at most one extra sync an hour, and the next hour when this one already ran', async () => {
    const now = Date.now();
    const next = new Date((Math.floor(now / HOUR) + 1) * HOUR);
    for (let i = 0; i < 3; i++) await queueTemplateSync(pair.a.accountId, now);
    expect(await syncs()).toHaveLength(1);
    await q("UPDATE jobs SET status='done' WHERE type='whatsapp.template_sync' AND tenant_id=$1", [pair.a.accountId]);
    for (let i = 0; i < 2; i++) await queueTemplateSync(pair.a.accountId, now);
    const jobs = await syncs();
    expect(jobs.map((job) => job.status)).toEqual(['done', 'pending']);
    expect(jobs[1].run_at).toEqual(next);
  });
});
