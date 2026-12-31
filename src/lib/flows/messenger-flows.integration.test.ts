// v2.3-g, piece B, on PostgreSQL: a Messenger flow is stored, published, listed, ordered and tried out as its own channel, stays in its
// workspace, and goes live only while MESSENGER_AUTOMATION_ENABLED is on and the plan has Messenger.
// Needs the migrations flows_scope_messenger and flow_versions_scope_messenger (piece A).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { prepareStartFlow } from '@/lib/api/v1/start-flow';
import { readFlowScope } from '@/app/(dashboard)/flows/_lib/legacy-target';
import { createScopedClient } from '@/lib/data/server';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { assertFlowChannelOpen, assertScopeChangeAllowed, ownScopeRefusal } from './channel-section';
import { parseDryRunRequest, runDryRun } from './dry-run';
import { createFolder, moveFlowToFolder } from './folders';
import { loadFlowSettings, saveFlowSettings, setFavouriteFlow } from './settings';
import { pauseFlow, publishFlow } from './versions';

const ownerUrl = process.env.TEST_DATABASE_URL, appUrl = process.env.TEST_APP_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const tenantA: TenantContext = { accountId: A, userId: ownerA, role: 'owner' }, tenantB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const flowA = randomUUID(), badA = randomUUID(), whatsappA = randomUUID(), flowB = randomUUID(), contactA = randomUUID();
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const switchOn = () => { for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', MESSENGER_AUTOMATION_ENABLED: 'true', META_APP_ID: '100000000000001',
  META_APP_SECRET: 'test-only-secret', MESSENGER_LOGIN_CONFIG_ID: '100000000000003', META_PAGE_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' }))
  vi.stubEnv(key, value); };
const publish = (tenant: TenantContext, flowId: string) => withTenant(tenant, async (tx) => {
  await assertFlowChannelOpen(tx, tenant.accountId, flowId);
  return publishFlow(tx, { accountId: tenant.accountId, flowId, userId: tenant.userId!, role: 'owner', caps: {} });
});

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('[v2.3-g] Messenger flows on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Messenger flows', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Messenger flows A',$2),($3,'Messenger flows B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Anna','+919800000001')", [contactA, A, ownerA]);
    await q(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES
      ($1,$5,$6,'Page welcome','keyword','{"keywords":["hi"]}','start','messenger'),($2,$5,$6,'Page template','keyword','{"keywords":["buy"]}','start','messenger'),
      ($3,$5,$6,'WhatsApp','keyword','{"keywords":["hi"]}','start','whatsapp'),($4,$7,$8,'Page of B','keyword','{"keywords":["hi"]}','start','messenger')`,
    [flowA, badA, whatsappA, flowB, A, ownerA, B, ownerB]);
    for (const [account, id, type, config] of [[A, flowA, 'send_message', { text: 'Welcome' }], [A, badA, 'send_template', { template_name: 'x', language: 'en' }],
      [B, flowB, 'send_message', { text: 'Welcome' }]] as const)
      await q(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,'start','start','{"next_node_key":"hi"}'),($1,$2,'hi',$3,$4)`,
        [account, id, type, JSON.stringify(config)]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('goes live only while the switch is on and the plan has Messenger, and keeps its channel in the version', async () => {
    await expect(publish(tenantA, flowA)).rejects.toMatchObject({ code: 'channel_disabled', channel: 'messenger' });
    switchOn();
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"messenger":false}','{}','test','t@example.invalid')`, [A]);
    try {
      expect(await withTenant(tenantA, (tx) => ownScopeRefusal(tx, A, 'messenger'))).toBe('unavailable');
      await expect(publish(tenantA, flowA)).rejects.toMatchObject({ code: 'channel_disabled' });
      await q(`UPDATE account_entitlement_overrides SET features='{"messenger":true}' WHERE account_id=$1`, [A]);
      expect(await withTenant(tenantA, (tx) => ownScopeRefusal(tx, A, 'messenger'))).toBeNull();
      const { flow, version } = await publish(tenantA, flowA);
      expect(flow).toMatchObject({ status: 'active', channel_scope: 'messenger' });
      expect((await q('SELECT channel_scope FROM flow_versions WHERE id=$1', [version.id])).rows).toEqual([{ channel_scope: 'messenger' }]);
      // A step Messenger does not have stops it, and nothing is stored.
      await expect(publish(tenantA, badA)).rejects.toMatchObject({ code: 'invalid', status: 422 });
      expect((await q('SELECT status, published_version_id FROM flows WHERE id=$1', [badA])).rows).toEqual([{ status: 'draft', published_version_id: null }]);
      // Off again: it can be paused, not set live.
      vi.unstubAllEnvs();
      expect((await withTenant(tenantA, (tx) => pauseFlow(tx, { accountId: A, flowId: flowA, userId: ownerA, cancelActive: false }))).flow.status).toBe('paused');
      await expect(publish(tenantA, flowA)).rejects.toMatchObject({ code: 'channel_disabled' });
      switchOn();
      expect((await publish(tenantA, flowA)).reused).toBe(true);
    } finally {
      await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [A]);
    }
  });

  it('never changes channel, and is never seen from another workspace', async () => {
    await expect(withTenant(tenantA, (tx) => assertScopeChangeAllowed(tx, A, badA, 'whatsapp'))).rejects.toMatchObject({ code: 'channel_locked', channel: 'messenger' });
    await expect(withTenant(tenantA, (tx) => assertScopeChangeAllowed(tx, A, whatsappA, 'messenger'))).rejects.toMatchObject({ code: 'channel_locked' });
    expect(await withTenant(tenantA, (tx) => readFlowScope(tx, A, flowB))).toBeNull();
    const listed = await createScopedClient(tenantA).from('flows').select('id').eq('channel_scope', 'messenger');
    expect((listed.data as unknown as { id: string }[]).map((row) => row.id).sort()).toEqual([flowA, badA].sort());
    const main = await createScopedClient(tenantA).from('flows').select('id').neq('channel_scope', 'webchat').neq('channel_scope', 'messenger');
    expect((main.data as unknown as { id: string }[]).map((row) => row.id)).toEqual([whatsappA]);
  });

  it('has its own place in the order and a star, and fits no folder of another channel', async () => {
    switchOn();
    await publish(tenantA, flowA);
    expect((await loadFlowSettings(tenantA, true)).live_flows).toEqual([{ id: flowA, name: 'Page welcome', channel: 'messenger', kinds: ['keyword'], draft_differs: false }]);
    expect((await saveFlowSettings(tenantA, { flow_order: [flowA, whatsappA], previous_order: [] })).flow_order).toEqual([flowA, whatsappA]);
    await expect(saveFlowSettings(tenantA, { flow_order: [flowB], previous_order: [flowA, whatsappA] })).rejects.toMatchObject({ code: 'flow_not_found' });
    expect(await setFavouriteFlow(tenantA, { flow_id: flowA, favourite: true })).toEqual([flowA]);
    for (const channel of ['whatsapp', 'instagram'] as const) {
      const folder = await createFolder(tenantA, channel, `Folder ${channel}`);
      await expect(moveFlowToFolder(tenantA, flowA, folder.id)).rejects.toMatchObject({ code: 'wrong_channel' });
    }
    await expect(moveFlowToFolder(tenantA, flowA, null)).resolves.toBeUndefined();
  });

  it('can be tried out in the editor, by its own workspace only', async () => {
    const result = await runDryRun(tenantA, flowA, parseDryRunRequest({})!);
    expect(result.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(result.trace.some((message) => message.from === 'bot')).toBe(true);
    expect((await runDryRun(tenantA, badA, parseDryRunRequest({})!)).issues.some((issue) => issue.node_key === 'hi' && issue.message.includes('Messenger'))).toBe(true);
    await expect(runDryRun(tenantB, flowA, parseDryRunRequest({})!)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('is never started by the public API', async () => {
    await q("INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3)", [A, ownerA, contactA]);
    await q("UPDATE flows SET status='active' WHERE id=$1", [flowA]);
    expect(await prepareStartFlow(createScopedClient(tenantA), A, contactA, flowA)).toEqual({ ok: false, reason: 'no_conversation' });
  });
});
