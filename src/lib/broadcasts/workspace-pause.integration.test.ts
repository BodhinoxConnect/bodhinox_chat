// S11 on PostgreSQL: a completed category change pauses the scheduled and sending campaigns of that template once, only where
// the workspace asked for it; the advance notice, another workspace, sent and API campaigns are untouched; Resume before the
// campaign's time puts it back in the schedule and sends nothing early. Templates are matched to campaigns as the sender does
// it, and of two workspaces on one WhatsApp Business account only the connected one is paused. Meta is the only fake.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: meta.send,
}));

import { createAdminClient } from '@/lib/data/admin';
import { pauseBroadcast } from '@/lib/broadcasts/pause';
import { databaseAdmin } from '@/lib/automations/admin-client';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { withJobScope } from '@/lib/jobs/scope';
import { createBroadcast } from '@/lib/whatsapp/broadcast-core';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { handleTemplateWebhookChange } from '@/lib/whatsapp/template-webhook';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const seed = String(Date.now()).slice(-6);
const PATH = '/api/account/campaign-settings';
let phones = 0, events = 0;

describe.skipIf(!fixtureDatabaseUrls())('pause on a template category change (S11)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const templates = new Map<string, { id: string; metaId: string; waba: string }>();
  const wants = (t: TenantFixture, on: boolean) => q(`INSERT INTO workspace_campaign_settings(account_id,pause_on_category_change) VALUES($1,$2)
    ON CONFLICT(account_id) DO UPDATE SET pause_on_category_change=$2`, [t.accountId, on]);
  const campaign = async (t: TenantFixture, set: { status?: string; scheduledAt?: Date; kind?: string; template?: string } = {}) => {
    const { broadcastId: id } = await createBroadcast(createAdminClient({ accountId: t.accountId, role: 'owner' }), t.accountId, t.users.owner.userId,
      { name: 'Offer', templateName: set.template ?? 'promo', recipients: [0, 1].map(() => ({ to: `+9197${seed}${String(phones++).padStart(2, '0')}` })) });
    // A dashboard campaign: made by the agent, its first job waits for its time.
    await q('UPDATE broadcasts SET status=$2, scheduled_at=$3, kind=COALESCE($4,kind), user_id=$5 WHERE id=$1',
      [id, set.status ?? 'sending', set.scheduledAt ?? null, set.kind ?? null, t.users.agent.userId]);
    if (set.scheduledAt) await q('UPDATE jobs SET run_at=$2 WHERE dedupe_key=$1', [`broadcast:${id}:initial`, set.scheduledAt]);
    return id;
  };
  const state = async (id: string) => (await q('SELECT status, pause_reason, scheduled_at FROM broadcasts WHERE id=$1', [id]))[0];
  const firstJob = async (id: string) => (await q('SELECT status, run_at, payload FROM jobs WHERE dedupe_key=$1', [`broadcast:${id}:initial`]))[0];
  const people = async (id: string) => (await q('SELECT status FROM broadcast_recipients WHERE broadcast_id=$1', [id])).map((r) => r.status);
  const pass = (t: TenantFixture, id: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch',
    tenant_id: t.accountId, payload: { broadcastId: id, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  /** Meta's webhook for this workspace's template, and the jobs it queued. */
  const webhook = async (t: TenantFixture, value: Record<string, unknown>, time = ++events) => {
    const template = templates.get(`${t.accountId}:promo`)!;
    await withJobScope({ accountId: t.accountId, role: 'owner' }, () => handleTemplateWebhookChange(
      { field: 'template_category_update', value: { message_template_id: template.metaId, ...value }, wabaId: template.waba, entryTime: time } as never, databaseAdmin()));
    const jobs = await q("SELECT id, type, tenant_id, payload FROM jobs WHERE type='broadcast.category_changed' AND tenant_id=$1 AND status='pending'", [t.accountId]);
    for (const job of jobs) {
      await handleJob({ ...job, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
      await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
    }
    return jobs.length;
  };
  const changed = { previous_category: 'UTILITY', new_category: 'MARKETING' };
  const resume = async (user: FixtureUser, id: string) => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    return callRoute(POST, await signedRequest(user, 'POST', `/api/whatsapp/broadcast/${id}/resume`, {}), { id });
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'category-pause' });
    for (const t of [pair.a, pair.b]) {
      const [{ waba_id: waba }] = await q('SELECT waba_id FROM whatsapp_config WHERE id=$1', [t.whatsappConfigId]);
      for (const name of ['promo', 'other']) {
        const metaId = String(Math.floor(Math.random() * 1e12));
        const [{ id }] = await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,meta_template_id,waba_id)
          VALUES($1,$2,$3,'en_US','Utility','APPROVED','Hello',$4,$5) RETURNING id`, [t.accountId, t.users.owner.userId, name, metaId, waba]);
        templates.set(`${t.accountId}:${name}`, { id, metaId, waba });
      }
    }
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_CATEGORY_PAUSE_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    meta.send.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await wants(pair.a, true);
    await wants(pair.b, false);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      const ids = [pair.a.accountId, pair.b.accountId];
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [ids]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [ids]);
      await cleanupTenants(ids);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('answers 404 while off, every member reads, only admins save, each workspace its own', async () => {
    const { GET, PUT } = await import('@/app/api/account/campaign-settings/route');
    const read = async (user: FixtureUser) => callRoute(GET, await signedRequest(user, 'GET', PATH));
    const put = async (user: FixtureUser, body: unknown) => callRoute(PUT, await signedRequest(user, 'PUT', PATH, body));
    await q('DELETE FROM workspace_campaign_settings WHERE account_id=$1', [pair.a.accountId]);
    const first = await read(pair.a.users.viewer);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(await first.json()).toEqual({ settings: { pause_on_category_change: false } });
    expect(await (await put(pair.a.users.admin, { pause_on_category_change: true })).json()).toEqual({ settings: { pause_on_category_change: true } });
    expect((await put(pair.a.users.agent, { pause_on_category_change: false })).status).toBe(403);
    const bad = await put(pair.a.users.admin, { pause_on_category_change: 'yes' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'invalid_setting' });
    expect(await (await read(pair.a.users.agent)).json()).toEqual({ settings: { pause_on_category_change: true } });
    expect(await (await read(pair.b.users.owner)).json()).toEqual({ settings: { pause_on_category_change: false } });
    expect(await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='campaigns.settings_updated'", [pair.a.accountId]))
      .toEqual([{ user_id: pair.a.users.admin.userId, metadata: { pause_on_category_change: true } }]);
    vi.stubEnv('CAMPAIGN_CATEGORY_PAUSE_ENABLED', 'TRUE');
    expect((await read(pair.a.users.owner)).status).toBe(404);
    expect((await put(pair.a.users.owner, { pause_on_category_change: true })).status).toBe(404);
  });

  it('pauses scheduled and sending campaigns of that template only, keeps the time, and tells the creator and admins once', async () => {
    const at = new Date(Date.now() + 3_600_000);
    const sending = await campaign(pair.a), scheduled = await campaign(pair.a, { status: 'scheduled', scheduledAt: at });
    const sent = await campaign(pair.a, { status: 'sent' }), api = await campaign(pair.a, { kind: 'api' }), other = await campaign(pair.a, { template: 'other' });
    const foreign = await campaign(pair.b);
    expect(await webhook(pair.a, changed)).toBe(1);
    expect(await state(sending)).toEqual({ status: 'paused', pause_reason: 'category_changed', scheduled_at: null });
    expect(await state(scheduled)).toEqual({ status: 'paused', pause_reason: 'category_changed', scheduled_at: at });
    expect((await state(sent)).status).toBe('sent');
    for (const id of [api, other, foreign]) expect(await state(id)).toMatchObject({ status: 'sending', pause_reason: null });
    expect(await q("SELECT metadata->>'reason' AS reason FROM audit_logs WHERE action='campaigns.paused_by_setting' AND resource_id=ANY($1::text[])", [[sending, scheduled]]))
      .toEqual([{ reason: 'category_changed' }, { reason: 'category_changed' }]);
    const told = await q("SELECT user_id FROM notifications WHERE account_id=$1 AND title='Campaign paused: template category changed'", [pair.a.accountId]);
    const { owner, admin, agent } = pair.a.users;
    expect(told.map((r) => r.user_id).sort()).toEqual([owner.userId, admin.userId, agent.userId].sort());
    for (const id of [sending, scheduled]) await pass(pair.a, id);
    expect(meta.send).not.toHaveBeenCalled();
    await q("UPDATE broadcasts SET status='cancelled' WHERE id=ANY($1::uuid[])", [[sending, scheduled, api, other, foreign]]);
  });

  it('does nothing for the advance notice, a workspace that did not ask, no real change, or the switch off', async () => {
    const id = await campaign(pair.a), foreign = await campaign(pair.b);
    expect(await webhook(pair.a, { new_category: 'UTILITY', correct_category: 'MARKETING', category_update_timestamp: Math.floor(Date.now() / 1000) + 86_400 })).toBe(0);
    expect(await webhook(pair.a, { previous_category: 'MARKETING', new_category: 'MARKETING' })).toBe(0);
    expect(await webhook(pair.b, changed)).toBe(1);
    vi.stubEnv('CAMPAIGN_CATEGORY_PAUSE_ENABLED', '');
    expect(await webhook(pair.a, changed)).toBe(0);
    for (const c of [id, foreign]) expect(await state(c)).toMatchObject({ status: 'sending', pause_reason: null });
    await q("UPDATE broadcasts SET status='cancelled' WHERE id=ANY($1::uuid[])", [[id, foreign]]);
  });

  it('sends the rest after Resume, and the same webhook again pauses nothing', async () => {
    const id = await campaign(pair.a);
    await q("UPDATE jobs SET status='done', payload=payload || $2 WHERE dedupe_key=$1", [`broadcast:${id}:initial`, JSON.stringify({ headerMediaUrl: 'https://cdn.example.test/own.jpg' })]);
    await webhook(pair.a, changed, 900_001);
    expect((await state(id)).status).toBe('paused');
    expect((await resume(pair.a.users.agent, id)).status).toBe(202);
    expect(await state(id)).toMatchObject({ status: 'sending', pause_reason: null });
    const job = await firstJob(id);
    // The header picture chosen for this campaign is kept.
    expect(job).toMatchObject({ status: 'pending', payload: { headerMediaUrl: 'https://cdn.example.test/own.jpg' } });
    expect(await webhook(pair.a, changed, 900_001)).toBe(0);
    expect(await state(id)).toMatchObject({ status: 'sending' });
    await pass(pair.a, id);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await people(id)).toEqual(['sent', 'sent']);
  });

  it('the database takes every reason a campaign can be paused for, and no other', async () => {
    const id = await campaign(pair.a);
    for (const reason of ['spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid', 'awaiting_template', 'template_changed', 'cost_cap',
      'products_unavailable', 'max_price', 'offer_ended', 'plan_limit', 'not_sending', 'held_dropped', 'marketing_off', 'category_changed', null])
      await q("UPDATE broadcasts SET status='paused', pause_reason=$2 WHERE id=$1", [id, reason]);
    await expect(q("UPDATE broadcasts SET pause_reason='other' WHERE id=$1", [id])).rejects.toThrow(/broadcasts_pause_reason_check/);
  });

  it('goes back to scheduled when its time is still ahead, sends nothing early, and sends then', async () => {
    const at = new Date(Date.now() + 3_600_000);
    const id = await campaign(pair.a, { status: 'scheduled', scheduledAt: at });
    await webhook(pair.a, changed);
    expect((await resume(pair.a.users.agent, id)).status).toBe(202);
    expect(await state(id)).toEqual({ status: 'scheduled', pause_reason: null, scheduled_at: at });
    expect(await firstJob(id)).toMatchObject({ status: 'pending', run_at: at });
    await pass(pair.a, id);
    expect(meta.send).not.toHaveBeenCalled();
    await q("UPDATE broadcasts SET scheduled_at=now() - interval '1 second' WHERE id=$1", [id]);
    await pass(pair.a, id);
    expect(meta.send).toHaveBeenCalledTimes(2);
  });

  it('sends at once when its time passed while it was paused', async () => {
    const id = await campaign(pair.a, { status: 'scheduled', scheduledAt: new Date(Date.now() + 3_600_000) });
    await webhook(pair.a, changed);
    // Its time came and went: the job ran, found it paused and finished.
    await q("UPDATE broadcasts SET scheduled_at=now() - interval '1 minute' WHERE id=$1", [id]);
    await pass(pair.a, id);
    await q("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`broadcast:${id}:initial`]);
    expect(meta.send).not.toHaveBeenCalled();
    expect((await resume(pair.a.users.agent, id)).status).toBe(202);
    expect((await state(id)).status).toBe('sending');
    expect((await firstJob(id)).status).toBe('pending');
    await pass(pair.a, id);
    expect(meta.send).toHaveBeenCalledTimes(2);
  });

  it('pauses an A/B campaign by the template of a version somebody may still get', async () => {
    const id = await campaign(pair.a, { template: 'other' });
    await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language) VALUES($1,$2,0,'other','en_US'),($1,$2,1,'promo','en_US')`, [pair.a.accountId, id]);
    await webhook(pair.a, changed);
    expect(await state(id)).toMatchObject({ status: 'paused', pause_reason: 'category_changed' });
  });

  it('matches the template language as the sender does: en is sent with the en_US copy, unless en has its own', async () => {
    const bare = await campaign(pair.a), hindi = await campaign(pair.a), version = await campaign(pair.a, { template: 'other' });
    await q("UPDATE broadcasts SET template_language='en' WHERE id=$1", [bare]);
    await q("UPDATE broadcasts SET template_language='hi' WHERE id=$1", [hindi]);
    await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language) VALUES($1,$2,0,'other','en_US'),($1,$2,1,'promo','en')`, [pair.a.accountId, version]);
    await webhook(pair.a, changed);
    for (const id of [bare, version]) expect(await state(id)).toMatchObject({ status: 'paused', pause_reason: 'category_changed' });
    expect(await state(hindi)).toMatchObject({ status: 'sending' });
    await q("UPDATE broadcasts SET status='sending', pause_reason=NULL WHERE id=ANY($1::uuid[])", [[bare, version]]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'promo','en','Utility','APPROVED','Hello')`,
      [pair.a.accountId, pair.a.users.owner.userId]);
    await webhook(pair.a, changed);
    for (const id of [bare, version]) expect(await state(id)).toMatchObject({ status: 'sending' });
    await q("DELETE FROM message_templates WHERE account_id=$1 AND name='promo' AND language='en'", [pair.a.accountId]);
    await q("UPDATE broadcasts SET status='cancelled' WHERE id=ANY($1::uuid[])", [[bare, hindi, version]]);
  });

  it('keeps the chosen header link after an ordinary pause too', async () => {
    const id = await campaign(pair.a), headerMediaUrl = 'https://cdn.example.test/own.jpg';
    await q("UPDATE jobs SET status='done', payload=payload || $2 WHERE dedupe_key=$1", [`broadcast:${id}:initial`, JSON.stringify({ headerMediaUrl })]);
    expect(await pauseBroadcast(pair.a.users.agent.context, id)).toBe(true);
    expect((await resume(pair.a.users.agent, id)).status).toBe(202);
    expect(await firstJob(id)).toMatchObject({ status: 'pending', payload: { headerMediaUrl } });
    await q("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [id]);
  });

  it('pauses only the connected one of two workspaces on one WhatsApp Business account', async () => {
    const { metaId } = templates.get(`${pair.a.accountId}:promo`)!;
    const waba = String(Date.now()); // Meta's ids are numbers, unlike the fixture's.
    await wants(pair.b, true);
    const mine = await campaign(pair.a), theirs = await campaign(pair.b);
    // Meta has one template on that account; both workspaces synced it.
    await q("UPDATE message_templates SET waba_id=$2, meta_template_id=$3 WHERE account_id=ANY($1::uuid[]) AND name='promo'", [[pair.a.accountId, pair.b.accountId], waba, metaId]);
    const number = async (t: TenantFixture) => (await q('SELECT access_token, status FROM whatsapp_config WHERE id=$1', [t.whatsappConfigId]))[0];
    const connected = { a: await number(pair.a), b: await number(pair.b) };
    const connect = (t: TenantFixture, to: { access_token: string; status: string }) =>
      q('UPDATE whatsapp_config SET waba_id=$2, access_token=$3, status=$4 WHERE id=$1', [t.whatsappConfigId, waba, to.access_token, to.status]);
    const gone = { access_token: '', status: 'disconnected' };
    /** Meta's own request: one entry for the business account, whoever uses it here. */
    const fromMeta = async () => {
      await processWebhook({ entry: [{ id: waba, time: ++events + 5_000_000, changes: [{ field: 'template_category_update', value: { message_template_id: metaId, ...changed } }] }] } as never);
      const jobs = await q("SELECT id, type, tenant_id, payload FROM jobs WHERE type='broadcast.category_changed' AND tenant_id=ANY($1::uuid[]) AND status='pending'", [[pair.a.accountId, pair.b.accountId]]);
      for (const job of jobs) {
        await handleJob({ ...job, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
        await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
      }
      return jobs.map((job) => job.tenant_id);
    };
    await connect(pair.b, gone);
    await connect(pair.a, connected.a);
    expect(await fromMeta()).toEqual([pair.a.accountId]);
    expect(await state(mine)).toMatchObject({ status: 'paused', pause_reason: 'category_changed' });
    expect(await state(theirs)).toMatchObject({ status: 'sending', pause_reason: null });
    // The account moved to the other workspace.
    await q("UPDATE broadcasts SET status='sending', pause_reason=NULL WHERE id=$1", [mine]);
    await connect(pair.a, gone);
    await connect(pair.b, connected.b);
    expect(await fromMeta()).toEqual([pair.b.accountId]);
    expect(await state(mine)).toMatchObject({ status: 'sending', pause_reason: null });
    expect(await state(theirs)).toMatchObject({ status: 'paused', pause_reason: 'category_changed' });
  });
});
