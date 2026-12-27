/// <reference types="vite/client" />
// Plan feature locks (migration 20261229000000_plan_feature_locks) on PostgreSQL: the seven new
// keys are refused with 402 plan_limit on free and allowed on a plan that has them, inbound with
// AI off is stored and gets no AI reply, a stored member channel restriction stays enforced when
// the feature is locked, /api/v1 answers 402 without api_access, a workspace without a
// subscription keeps every feature, and the archive job the migration queues never deletes.
// fetch is stubbed: no provider call can escape.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { generateApiKey } from '@/lib/api-keys/keys';
import { encrypt } from '@/lib/whatsapp/encryption';
import { createAgent } from '@/lib/ai/agents';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { createApiCampaign } from '@/lib/broadcasts/api-campaign';
import { allowsNumber, channelAccessFor, setMemberChannels } from '@/lib/inbox/channel-access';
import { handleJob } from '@/lib/jobs/handlers';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool,
  type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { FEATURES, SWITCHED_PLAN_KEYS, type Feature } from './entitlements-catalogue';

// The keys 20261229000000 published. Switched V1.2 keys (web_chat) are on no plan until the owner decides.
const SWITCHED: readonly string[] = SWITCHED_PLAN_KEYS.features;
const LOCK_FEATURES = FEATURES.filter((f) => !SWITCHED.includes(f));
import { getEntitlements, PlanLimitError } from './entitlements';
import { requirePlanFeature } from './feature-gate';

const databases = fixtureDatabaseUrls();
const NEW_KEYS: Feature[] = ['broadcasts', 'ai_assistant', 'meta_ads', 'api_access', 'advanced_reports', 'member_channel_access', 'audit_log'];
const pool = () => fixtureOwnerPool();

/** Puts a workspace on a plan, pinned to that plan's current version (as billing does). */
async function subscribe(accountId: string, plan: string) {
  await pool().query(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
    SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id=$2
    ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, plan_version_id=EXCLUDED.plan_version_id`, [accountId, plan]);
}

async function expectPlanLimit(action: Promise<unknown>, what: string) {
  const error = await action.then(() => null, (e: unknown) => e);
  expect(error, what).toBeInstanceOf(PlanLimitError);
  expect((error as PlanLimitError).status, what).toBe(402);
  expect((error as PlanLimitError).code, what).toBe('plan_limit');
}

describe.skipIf(!databases)('plan feature locks on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  // a: free (every new key off). b: scale (every key on).
  let a: TenantFixture, b: TenantFixture;
  let adminA: TenantContext & { userId: string }, adminB: TenantContext & { userId: string };
  const fetchSpy = vi.fn(async () => { throw new Error('network disabled in plan feature tests'); });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'locks' });
    ({ a, b } = pair);
    adminA = { ...a.users.admin.context, userId: a.users.admin.userId };
    adminB = { ...b.users.admin.context, userId: b.users.admin.userId };
    vi.stubGlobal('fetch', fetchSpy);
  }, 60000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (pair) {
      await pool().query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('publishes the plan values and leaves a workspace without a subscription with every feature', async () => {
    const plans = Object.fromEntries((await pool().query(`SELECT p.id, p.features, v.note FROM plans p
      JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version`)).rows.map((r) => [r.id, r]));
    const on = (plan: string) => LOCK_FEATURES.filter((f) => plans[plan].features[f] === true);
    expect(on('free')).toEqual(['instagram']);
    expect(on('basic').sort()).toEqual(['ai_assistant', 'appointments', 'broadcasts', 'campaign_scheduling', 'click_tracking',
      'contact_export', 'instagram', 'meta_ads', 'storefront']);
    expect(on('pro')).not.toContain('audit_log');
    expect(on('pro')).toHaveLength(LOCK_FEATURES.length - 1);
    expect(on('scale')).toEqual([...LOCK_FEATURES]);
    expect(on('enterprise')).toEqual([...LOCK_FEATURES]);
    // Every key is written explicitly (a missing key would read as off). link_page_plus and link_page came later
    // (20270303100020_link_page_plus_all_plans, 20270309300100_link_page_all_plans: on for every plan).
    for (const plan of ['free', 'basic', 'pro', 'scale', 'enterprise']) {
      expect(Object.keys(plans[plan].features).sort(), plan).toEqual([...LOCK_FEATURES, 'link_page_plus', 'link_page', 'sms', 'messenger'].sort());
      expect(plans[plan].features.link_page_plus, plan).toBe(true);
      expect(plans[plan].features.link_page, plan).toBe(true);
      // 20270412100300_plan_feature_sms: SMS follows campaigns.
      expect(plans[plan].features.sms, plan).toBe(plans[plan].features.broadcasts);
      // 20270415100800_messenger_plan_keys: Messenger follows Instagram.
      expect(plans[plan].features.messenger, plan).toBe(plans[plan].features.instagram);
    }
    // The feature-locks version was published for every plan (later migrations publish on top of it,
    // e.g. 20270110000000_ai_knowledge_limits, keeping its features).
    const locks = (await pool().query(`SELECT DISTINCT plan_id FROM plan_versions WHERE note LIKE '%20261229000000_plan_feature_locks%'`)).rows
      .map((r) => r.plan_id);
    expect(locks).toEqual(expect.arrayContaining(['free', 'basic', 'pro', 'scale', 'enterprise']));

    // Neither workspace has a subscription yet: the live enterprise row, every feature on.
    const e = await withTenant(a.context, (tx) => getEntitlements(tx, a.accountId));
    expect(e.planId).toBe('enterprise');
    for (const feature of LOCK_FEATURES) expect(e.features[feature], feature).toBe(true);
    for (const key of NEW_KEYS) await requirePlanFeature(a.context, key);
  });

  it('refuses each new feature with 402 plan_limit on free and allows it on a plan that has it', async () => {
    await subscribe(a.accountId, 'free');
    await subscribe(b.accountId, 'scale');
    // The gate every route-level check uses (meta ads, reports, audit log, API keys and webhooks).
    for (const key of NEW_KEYS) {
      await expectPlanLimit(requirePlanFeature(a.context, key), key);
      await expect(requirePlanFeature(b.context, key), key).resolves.toBeUndefined();
    }

    // broadcasts: creating a campaign (checked before API campaigns, and before any recipient is committed).
    const template = (await pool().query("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,'locks_tpl','en_US','Hi','APPROVED') RETURNING id",
      [b.accountId, b.users.owner.userId])).rows[0].id;
    const templateA = (await pool().query("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,'locks_tpl','en_US','Hi','APPROVED') RETURNING id",
      [a.accountId, a.users.owner.userId])).rows[0].id;
    await expectPlanLimit(createApiCampaign(adminA, { name: 'Locked', templateId: templateA }), 'broadcasts');
    const before = (await pool().query('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [a.accountId])).rows[0].n;
    expect((await createApiCampaign(adminB, { name: 'Allowed', templateId: template })).id).toBeTruthy();
    expect((await pool().query('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [a.accountId])).rows[0].n).toBe(before);

    // ai_assistant: creating an AI agent.
    await expectPlanLimit(createAgent(adminA, { name: 'Helper', instructions: 'Answer questions.' }), 'ai_assistant');
    expect((await createAgent(adminB, { name: 'Helper', instructions: 'Answer questions.' })).id).toBeTruthy();

    // member_channel_access: limiting a member to some channels.
    await expectPlanLimit(setMemberChannels(adminA, a.users.agent.userId, { mode: 'selected', whatsapp: [a.whatsappConfigId], instagram: [] }), 'member_channel_access');
    expect(await setMemberChannels(adminB, b.users.agent.userId, { mode: 'selected', whatsapp: [b.whatsappConfigId], instagram: [] }))
      .toEqual({ whatsapp: [b.whatsappConfigId], instagram: [] });
  });

  it('answers /api/v1 with 402 plan_limit without api_access, and keeps the key', async () => {
    const keys = await Promise.all([a, b].map(async (t) => {
      const key = generateApiKey();
      await pool().query("INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,'locks',$3,$4,$5)",
        [t.accountId, t.users.owner.userId, key.prefix, key.hash, ['contacts:read']]);
      return key.plaintext;
    }));
    const { GET } = await import('@/app/api/v1/contacts/route');
    const refusedResponse = await GET(apiKeyRequest(keys[0], 'GET', '/api/v1/contacts'));
    expect(refusedResponse.status).toBe(402);
    expect(await refusedResponse.json()).toMatchObject({ error: { code: 'plan_limit' } });
    expect((await GET(apiKeyRequest(keys[1], 'GET', '/api/v1/contacts'))).status).toBe(200);
    expect((await pool().query("SELECT count(*)::int AS n FROM api_keys WHERE account_id=$1 AND name='locks' AND revoked_at IS NULL", [a.accountId])).rows[0].n).toBe(1);
  });

  it('stores an inbound message with ai_assistant off and sends no AI reply', async () => {
    // The fixture's own AI config is replaced by one with auto-reply on (one config per workspace).
    await pool().query('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
    await pool().query(`INSERT INTO ai_configs(account_id,provider,model,base_url,api_key,is_active,auto_reply_enabled,created_by)
      VALUES($1,'openai_compatible','test-model','https://8.8.8.8/v1',$2,true,true,$3)`, [a.accountId, encrypt('test-only-ai-key'), a.users.owner.userId]);
    const metaId = `wamid.${randomUUID()}`;
    const inbound = (await pool().query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
      VALUES($1,$2,'customer','text','What are your opening hours?',$3) RETURNING id`, [a.accountId, a.conversationId, metaId])).rows[0].id;
    const info = vi.spyOn(console, 'info');
    try {
      await dispatchInboundToAiReply({ accountId: a.accountId, conversationId: a.conversationId, contactId: a.contactId,
        configOwnerUserId: a.users.owner.userId, inboundMessageId: metaId });
      expect(info).toHaveBeenCalledWith('[ai auto-reply] skipped', { reason: 'plan_feature' });
    } finally {
      info.mockRestore();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = (await pool().query('SELECT id, sender_type, ai_generated FROM messages WHERE conversation_id=$1', [a.conversationId])).rows;
    expect(rows.some((r) => r.id === inbound)).toBe(true);
    expect(rows.filter((r) => r.ai_generated)).toEqual([]);
    expect((await pool().query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type LIKE 'ai.%'", [a.accountId])).rows[0].n).toBe(0);
  });

  it('keeps a stored member channel restriction enforced when member_channel_access is locked', async () => {
    const other = (await pool().query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,'locks-waba',$4,'connected',false) RETURNING id`, [b.accountId, b.users.owner.userId, String(Date.now()), encrypt('test-only-meta-key')])).rows[0].id;
    const agent = b.users.agent.context;
    let access = await channelAccessFor(agent);
    expect(allowsNumber(access, b.whatsappConfigId)).toBe(true);
    expect(allowsNumber(access, other)).toBe(false);

    // The workspace drops to free: the restriction set while the plan allowed it still holds.
    await subscribe(b.accountId, 'free');
    access = await channelAccessFor(agent);
    expect(allowsNumber(access, b.whatsappConfigId)).toBe(true);
    expect(allowsNumber(access, other)).toBe(false);
    // Changing the limit needs the feature; opening the member up to every channel never does.
    await expectPlanLimit(setMemberChannels(adminB, b.users.agent.userId, { mode: 'selected', whatsapp: [other], instagram: [] }), 'member_channel_access');
    expect(allowsNumber(await channelAccessFor(agent), other)).toBe(false);
    expect(await setMemberChannels(adminB, b.users.agent.userId, { mode: 'all' })).toBeNull();
    expect(allowsNumber(await channelAccessFor(agent), other)).toBe(true);
  });

  it('runs the queued archive job safely twice: excess archived, nothing deleted', async () => {
    // free allows 3 segments; 5 exist (created while the workspace was unrestricted).
    for (let i = 0; i < 5; i++)
      await pool().query("INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,'{\"conditions\":[]}')", [a.accountId, a.users.owner.userId, `Locks ${i}`]);
    const job = { id: randomUUID(), type: 'billing.enforce_plan_limits', tenant_id: a.accountId, payload: {}, attempts: 0, max_attempts: 5, lease_token: randomUUID() };
    await handleJob(job);
    await handleJob(job);
    const counts = (await pool().query('SELECT count(*)::int AS total, count(*) FILTER (WHERE archived_at IS NULL)::int AS live FROM segments WHERE account_id=$1', [a.accountId])).rows[0];
    expect(counts).toEqual({ total: 5, live: 3 });
  });
});
