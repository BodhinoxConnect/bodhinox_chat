// Console data on a real PostgreSQL: owners and their workspaces (main = the
// oldest, stable keyset paging), owner detail (MFA, trial), a workspace's
// channels, activity and team, and the tenant detail's new fields. Each
// function returns only the asked owner or workspace, no payload carries a
// secret column or a seeded secret, and only bodhinox_platform can execute
// them. Runs only against an isolated *test* database.
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { getOwner, getTenantActivity, getTenantChannels, getTenantMembers, listOwners } from './console-data';
import { getTenant } from './tenants';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
// Two owners with the same sign-up time, so paging must break the tie on the user id.
const ownerX = randomUUID(), ownerY = randomUUID(), adminX = randomUUID(), agentX = randomUUID();
const mainX = randomUUID(), secondX = randomUUID(), onlyY = randomUUID();
const numberId = randomUUID(), igId = randomUUID();
const users = [ownerX, ownerY, adminX, agentX];
const accounts = [mainX, secondX, onlyY];
// Secrets and content that must never reach the console.
const SECRET = {
  token: `EAAG-secret-${tag}`, verify: `verify-${tag}`, verifyHash: createHash('sha256').update(`vhash-${tag}`).digest('hex'), formsKey: `forms-priv-${tag}`, formsPublic: `forms-pub-${tag}`,
  igToken: `ig-enc-${tag}`, password: `pwhash-${tag}`, mfa: `mfa-secret-${tag}`, recovery: `recovery-${tag}`, csrf: `csrf-${tag}`,
  providerSub: `sub_secret_${tag}`, providerCustomer: `cust_secret_${tag}`, body: `private message ${tag}`, metaDetail: `meta detail ${tag}`,
  revenue: 987654321,
};
const FUNCTIONS = ['crm_platform_owners(text,timestamptz,uuid,integer)', 'crm_platform_owner(uuid)', 'crm_platform_tenant_channels(uuid)',
  'crm_platform_tenant_activity(uuid,integer)', 'crm_platform_tenant_members(uuid)', 'crm_platform_tenant(uuid)'];
let owner: pg.Client, platform: pg.Client;

const noSecrets = (payload: unknown) => {
  const text = JSON.stringify(payload);
  for (const value of Object.values(SECRET)) expect(text).not.toContain(String(value));
  for (const key of ['access_token', 'access_token_enc', 'verify_token', 'verify_token_hash', 'forms_private_key_enc', 'forms_public_key',
    'password_hash', 'secret_encrypted', 'recovery_hashes', 'provider_subscription_id', 'provider_customer_id', 'revenue_minor', 'content_text',
    'meta_account_detail', 'accessToken', 'revenueMinor', 'providerSubscriptionId'])
    expect(text).not.toContain(`"${key}"`);
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Platform console data on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [owner, platform]) await c.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => owner.query(sql, values);
    for (const [id, name] of [[ownerX, `Xavier ${tag}`], [ownerY, `Yara ${tag}`], [adminX, 'Admin'], [agentX, 'Agent']])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash,created_at) VALUES($1,$2,$3,$4,'2026-11-01T10:00:00.123456Z')",
        [id, `${id}@example.invalid`, name, SECRET.password]);
    await q(`INSERT INTO accounts(id,name,slug,owner_user_id,created_at) VALUES
      ($1,$2,$3,$4,now()-interval '3 days'),($5,$6,NULL,$4,now()-interval '1 day'),($7,$8,NULL,$9,now()-interval '2 days')`,
    [mainX, `Console main ${tag}`, `cm-${tag}`, ownerX, secondX, `Console second ${tag}`, onlyY, `Console only ${tag}`, ownerY]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$2,'owner'),($6,$7,'owner')`, [mainX, ownerX, adminX, agentX, secondX, onlyY, ownerY]);
    // mainX: authorised provider subscription; secondX: created but never authorised.
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,status,provider,provider_subscription_id,provider_customer_id) VALUES
      ($1,'pro','active','razorpay',$2,$3),($4,'pro','incomplete','razorpay',$5,NULL)`,
    [mainX, SECRET.providerSub, SECRET.providerCustomer, secondX, `${SECRET.providerSub}-2`]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,verify_token,verify_token_hash,status,
        display_name,is_default,quality_rating,health_error,health_error_at,forms_public_key,forms_private_key_enc,meta_account_event,meta_account_detail,meta_account_event_at)
      VALUES($1,$2,$3,$4,'waba1',$5,$6,$7,'connected','Main line',true,'GREEN','token',now(),$8,$9,'ACCOUNT_RESTRICTION',$10,now())`,
    [numberId, mainX, ownerX, `pn${tag}`, SECRET.token, SECRET.verify, SECRET.verifyHash, SECRET.formsPublic, SECRET.formsKey, SECRET.metaDetail]);
    await q(`INSERT INTO instagram_accounts(id,account_id,ig_user_id,username,access_token_enc,status,disconnected_at,last_error_code)
      VALUES($1,$2,$3,'shop_ig',$4,'disconnected',now(),'190')`, [igId, mainX, `17${Date.now()}`, SECRET.igToken]);
    await q("INSERT INTO workspace_channels(account_id,channel,enabled,enabled_at) VALUES($1,'whatsapp',true,now()),($1,'instagram',false,NULL)", [mainX]);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [mainX, agentX]);
    // Sessions: ownerX signs in to both workspaces; the agent only to mainX; an older admin session.
    await q(`INSERT INTO auth_sessions(user_id,account_id,csrf_hash,expires_at,created_at) VALUES
      ($1,$2,$5,now()+interval '1 hour',now()-interval '5 hours'),($1,$3,$5,now()+interval '1 hour',now()-interval '1 hour'),
      ($4,$2,$5,now()+interval '1 hour',now()-interval '2 hours')`, [ownerX, mainX, secondX, agentX, SECRET.csrf]);
    await q('INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at,recovery_hashes) VALUES($1,$2,now(),ARRAY[$3])', [ownerX, SECRET.mfa, SECRET.recovery]);
    await q("INSERT INTO billing_trials(user_id,account_id,plan_id,started_at,ends_at) VALUES($1,$2,'pro',now()-interval '3 days',now()+interval '4 days')", [ownerX, mainX]);
    const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [mainX, ownerX, `91${Date.now()}`.slice(0, 12), 'Contact'])).rows[0].id;
    const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [mainX, ownerX, contact])).rows[0].id;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_text) VALUES($1,$2,'customer',$3)", [mainX, conversation, SECRET.body]);
    // Two rollup days in the window and one outside 90 days.
    const today = "(now() AT TIME ZONE 'Asia/Kolkata')::date";
    await q(`INSERT INTO analytics_daily(account_id,day,messages_in,messages_out,messages_by_channel,conversations_opened,conversations_resolved,
        ai_replies,ai_handoffs,paid_orders,revenue_minor,bookings) VALUES
      ($1,${today},10,4,'{"whatsapp":{"in":8,"out":3},"instagram":{"in":2,"out":1}}',3,1,2,1,1,$2,1),
      ($1,${today}-6,5,5,'{"whatsapp":{"in":5,"out":5}}',1,1,0,0,2,$2,0),
      ($1,${today}-120,99,99,'{}',9,9,9,9,9,$2,9)`, [mainX, JSON.stringify({ INR: SECRET.revenue })]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM analytics_daily WHERE account_id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM billing_trials WHERE user_id = ANY($1::uuid[])', [users]);
      await owner.query('DELETE FROM auth_sessions WHERE user_id = ANY($1::uuid[])', [users]);
      await owner.query('DELETE FROM auth_mfa_factors WHERE user_id = ANY($1::uuid[])', [users]);
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
      await owner.end().catch(() => {});
    }
    await platform?.end().catch(() => {});
    await disconnectDatabases();
  });

  it('lists owners with their workspaces, main = the oldest, and pages stably on ties', async () => {
    const page = await listOwners({ search: tag, cursor: null, limit: 50 });
    expect(page.owners.map((o) => o.userId).sort()).toEqual([ownerX, ownerY].sort());
    // Same sign-up time: newest first falls back to the higher user id.
    expect(page.owners.map((o) => o.userId)).toEqual([ownerX, ownerY].sort().reverse());
    expect(page.nextCursor).toBeNull();
    const x = page.owners.find((o) => o.userId === ownerX)!;
    expect(x).toMatchObject({ name: `Xavier ${tag}`, email: `${ownerX}@example.invalid`, workspaceCount: 2 });
    expect(new Date(x.lastSignInAt!).getTime()).toBeGreaterThan(Date.now() - 2 * 3_600_000);
    expect(x.workspaces.map((w) => [w.accountId, w.isMain])).toEqual([[mainX, true], [secondX, false]]);
    expect(x.workspaces[0]).toMatchObject({ slug: `cm-${tag}`, isDemo: false, planId: 'pro', subscriptionState: 'paid', lifecycleStatus: 'active',
      whatsappNumbers: 1, instagramAccounts: 0, memberCount: 3 });
    expect(x.workspaces[1]).toMatchObject({ planId: 'free', planVersion: null, subscriptionStatus: 'incomplete', subscriptionState: 'cancelled', memberCount: 1 });
    const y = page.owners.find((o) => o.userId === ownerY)!;
    expect(y.workspaces.map((w) => [w.accountId, w.isMain, w.planId])).toEqual([[onlyY, true, 'enterprise']]);
    expect(y.lastSignInAt).toBeNull();
    noSecrets(page);

    // One per page: both owners, no repeat, then the end.
    const first = await listOwners({ search: tag, cursor: null, limit: 1 });
    const [at, userId] = first.nextCursor!.split('|');
    const second = await listOwners({ search: tag, cursor: { at, userId }, limit: 1 });
    expect([...first.owners, ...second.owners].map((o) => o.userId)).toEqual(page.owners.map((o) => o.userId));
    const [at2, userId2] = second.nextCursor!.split('|');
    expect((await listOwners({ search: tag, cursor: { at: at2, userId: userId2 }, limit: 1 })).owners).toEqual([]);

    // Search by owner email, workspace link name, or an exact workspace id.
    expect((await listOwners({ search: `${ownerY}@example`, cursor: null, limit: 50 })).owners.map((o) => o.userId)).toEqual([ownerY]);
    expect((await listOwners({ search: `cm-${tag}`, cursor: null, limit: 50 })).owners.map((o) => o.userId)).toEqual([ownerX]);
    expect((await listOwners({ search: secondX, cursor: null, limit: 50 })).owners.map((o) => o.userId)).toEqual([ownerX]);
    expect((await listOwners({ search: `100%_${tag}`, cursor: null, limit: 50 })).owners).toEqual([]);

    // Raw rows: exactly these columns.
    const raw = await platform.query('SELECT * FROM crm_platform_owners($1, NULL, NULL, 50)', [tag]);
    expect(Object.keys(raw.rows[0]).sort()).toEqual(['cursor_at', 'email', 'last_sign_in_at', 'name', 'signed_up_at', 'user_id', 'workspace_count', 'workspaces']);
    expect(Object.keys(raw.rows[0].workspaces[0]).sort()).toEqual(['account_id', 'created_at', 'instagram_accounts', 'is_demo', 'is_main', 'lifecycle_status',
      'member_count', 'name', 'plan_id', 'plan_version', 'slug', 'subscription_state', 'subscription_status', 'whatsapp_numbers']);
    noSecrets(raw.rows);
  });

  it('shows one owner with MFA and the trial record, and nothing for a non-owner', async () => {
    const x = await getOwner(ownerX.toUpperCase());
    expect(x).toMatchObject({ userId: ownerX, mfaEnrolled: true, workspaceCount: 2, trial: { accountId: mainX, accountName: `Console main ${tag}` } });
    expect(x!.workspaces.map((w) => w.accountId)).toEqual([mainX, secondX]);
    expect((await getOwner(ownerY))).toMatchObject({ mfaEnrolled: false, trial: null, workspaces: [{ accountId: onlyY }] });
    expect(await getOwner(agentX)).toBeNull();
    expect(await getOwner(randomUUID())).toBeNull();
    const raw = (await platform.query('SELECT crm_platform_owner($1) AS o', [ownerX])).rows[0].o;
    expect(Object.keys(raw).sort()).toEqual(['email', 'last_sign_in_at', 'mfa_enrolled', 'name', 'signed_up_at', 'trial', 'user_id', 'workspace_count', 'workspaces']);
    expect(Object.keys(raw.trial).sort()).toEqual(['account_id', 'account_name', 'ends_at', 'started_at']);
    noSecrets(raw);
    noSecrets(x);
  });

  it("lists a workspace's channels, a disconnected Instagram account included, without tokens or keys", async () => {
    const channels = await getTenantChannels(mainX);
    expect(channels!.whatsappNumbers).toEqual([expect.objectContaining({ id: numberId, displayName: 'Main line', phoneNumberId: `pn${tag}`,
      wabaId: 'waba1', status: 'connected', isDefault: true, qualityRating: 'GREEN', healthError: 'token', metaAccountEvent: 'ACCOUNT_RESTRICTION' })]);
    expect(channels!.instagramAccounts).toEqual([expect.objectContaining({ id: igId, username: 'shop_ig', status: 'disconnected', lastErrorCode: '190' })]);
    expect(channels!.instagramAccounts[0].disconnectedAt).not.toBeNull();
    expect(channels!.channels).toEqual([{ channel: 'instagram', enabled: false, enabledAt: null }, expect.objectContaining({ channel: 'whatsapp', enabled: true })]);
    noSecrets(channels);
    // Another workspace sees none of it; an unknown one is null.
    expect(await getTenantChannels(onlyY)).toEqual({ whatsappNumbers: [], instagramAccounts: [], channels: [] });
    expect(await getTenantChannels(randomUUID())).toBeNull();
    const raw = (await platform.query('SELECT crm_platform_tenant_channels($1) AS c', [mainX])).rows[0].c;
    expect(Object.keys(raw.whatsapp_numbers[0]).sort()).toEqual(['connected_at', 'display_name', 'health_checked_at', 'health_error', 'id', 'is_default',
      'messaging_limit_tier', 'meta_account_event', 'meta_account_event_at', 'name_status', 'phone_number_id', 'quality_rating', 'status', 'waba_id']);
    expect(Object.keys(raw.instagram_accounts[0]).sort()).toEqual(['connected_at', 'connection_kind', 'disconnected_at', 'id', 'last_error_code',
      'last_webhook_at', 'name', 'status', 'token_expires_at', 'username', 'webhook_subscribed_at']);
    noSecrets(raw);
  });

  it('sums the daily rollups in the window, counts only, with a full per-day series', async () => {
    const week = await getTenantActivity(mainX, 7);
    expect(week).toMatchObject({ days: 7, messagesIn: 15, messagesOut: 9, conversationsOpened: 4, conversationsResolved: 2, aiReplies: 2,
      aiHandoffs: 1, paidOrders: 3, bookings: 1, messagesByChannel: { whatsapp: { in: 13, out: 8 }, instagram: { in: 2, out: 1 } } });
    expect(week!.series).toHaveLength(7);
    expect(week!.series[0]).toMatchObject({ day: week!.from, messagesIn: 5, messagesOut: 5 });
    expect(week!.series[6]).toMatchObject({ day: week!.to, messagesIn: 10, messagesOut: 4 });
    expect(week!.series.slice(1, 6).every((d) => d.messagesIn === 0 && d.messagesOut === 0)).toBe(true);
    // The 120-day-old row stays outside even the longest window; SQL clamps out-of-range days.
    expect((await getTenantActivity(mainX, 90))!.messagesIn).toBe(15);
    expect((await platform.query('SELECT crm_platform_tenant_activity($1, 1000) AS a', [mainX])).rows[0].a.days).toBe(90);
    expect((await platform.query('SELECT crm_platform_tenant_activity($1, 1) AS a', [mainX])).rows[0].a.days).toBe(7);
    expect(await getTenantActivity(onlyY, 30)).toMatchObject({ messagesIn: 0, messagesOut: 0, messagesByChannel: {}, paidOrders: 0 });
    expect(await getTenantActivity(randomUUID(), 30)).toBeNull();
    const raw = (await platform.query('SELECT crm_platform_tenant_activity($1, 30) AS a', [mainX])).rows[0].a;
    expect(Object.keys(raw).sort()).toEqual(['ai_handoffs', 'ai_replies', 'bookings', 'conversations_opened', 'conversations_resolved', 'days', 'from',
      'messages_by_channel', 'messages_in', 'messages_out', 'paid_orders', 'series', 'to']);
    noSecrets(raw);
  });

  it("ends the activity window on today in the workspace's own time zone (India time when unset or unknown)", async () => {
    const today = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    expect((await getTenantActivity(onlyY, 7))!.to).toBe(today('Asia/Kolkata'));
    // Kiritimati (UTC+14) and Pago Pago (UTC-11) are a day apart for most of every day.
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      await owner.query(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2)
        ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone`, [onlyY, zone]);
      expect((await getTenantActivity(onlyY, 7))!.to).toBe(today(zone));
    }
    await owner.query("UPDATE workspace_inbox_settings SET timezone='Not/AZone' WHERE account_id=$1", [onlyY]);
    expect((await getTenantActivity(onlyY, 7))!.to).toBe(today('Asia/Kolkata'));
  });

  it("lists a workspace's team with roles, sign-ins in that workspace and channel limits", async () => {
    const members = await getTenantMembers(mainX);
    expect(members!.map((m) => [m.userId, m.role, m.channelLimited])).toEqual([[ownerX, 'owner', false], [adminX, 'admin', false], [agentX, 'agent', true]]);
    // ownerX's newest session is in secondX (1 hour ago); in mainX it is 5 hours ago.
    expect(Date.now() - new Date(members![0].lastSignInAt!).getTime()).toBeGreaterThan(4 * 3_600_000);
    expect(members![1].lastSignInAt).toBeNull();
    expect(members![0]).toMatchObject({ name: `Xavier ${tag}`, email: `${ownerX}@example.invalid` });
    expect((await getTenantMembers(onlyY))!.map((m) => m.userId)).toEqual([ownerY]);
    expect(await getTenantMembers(randomUUID())).toBeNull();
    const raw = (await platform.query('SELECT crm_platform_tenant_members($1) AS m', [mainX])).rows[0].m;
    expect(Object.keys(raw[0]).sort()).toEqual(['channel_limited', 'email', 'joined_at', 'last_sign_in_at', 'name', 'role', 'user_id']);
    noSecrets(raw);
  });

  it('adds owner, main, demo, payment method and trial to the tenant detail and keeps every earlier field', async () => {
    const main = await getTenant(mainX);
    expect(main).toMatchObject({ account_id: mainX, owner_user_id: ownerX, owner_name: `Xavier ${tag}`, is_main: true, is_demo: false,
      payment_method_on_file: true, plan_id: 'pro', subscription: { status: 'active', has_provider_subscription: true } });
    expect(main!.trial).toEqual({ started_at: expect.any(String), ends_at: expect.any(String) });
    // A created-but-unauthorised provider subscription is not a payment method on file.
    expect(await getTenant(secondX)).toMatchObject({ is_main: false, payment_method_on_file: false, trial: null });
    expect(await getTenant(onlyY)).toMatchObject({ is_main: true, payment_method_on_file: false, subscription: null, plan_id: 'enterprise' });
    expect(Object.keys(main!).sort()).toEqual(['account_id', 'created_at', 'deletion_order', 'is_demo', 'is_main', 'lifecycle', 'members', 'name',
      'open_reconciliation_items', 'owner_email', 'owner_name', 'owner_user_id', 'payment_method_on_file', 'plan_id', 'plan_version', 'slug',
      'subscription', 'support_grants', 'trial', 'usage']);
    noSecrets(main);
  });

  it('is executable by bodhinox_platform only; the workspace-list helper by no login role', async () => {
    const { rows } = await owner.query<{ fn: string; role: string; allowed: boolean }>(`
      SELECT f AS fn, r AS role, has_function_privilege(r, f, 'EXECUTE') AS allowed
      FROM unnest($1::text[]) f, unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_worker','bodhinox_platform']) r`, [FUNCTIONS]);
    for (const row of rows) expect(row.allowed, `${row.role} ${row.fn}`).toBe(row.role === 'bodhinox_platform');
    const helper = await owner.query<{ allowed: boolean }>(`
      SELECT bool_or(has_function_privilege(r, 'crm_platform_owner_workspaces(uuid[])', 'EXECUTE')) AS allowed
      FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_worker','bodhinox_platform','public']) r`);
    expect(helper.rows[0].allowed).toBe(false);
    await expect(platform.query('SELECT * FROM crm_platform_owner_workspaces($1::uuid[])', [[ownerX]])).rejects.toMatchObject({ code: '42501' });
    // The tenant roles cannot call them through their own logins either.
    for (const url of [appUrl!, authUrl!, workerUrl!]) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await expect(client.query('SELECT crm_platform_owner($1)', [ownerX])).rejects.toMatchObject({ code: '42501' });
        await expect(client.query('SELECT * FROM crm_platform_owners(NULL, NULL, NULL, 10)')).rejects.toMatchObject({ code: '42501' });
        await expect(client.query('SELECT crm_platform_tenant_channels($1)', [mainX])).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.end().catch(() => {});
      }
    }
    const volatility = await owner.query<{ name: string; v: string; definer: boolean }>(`
      SELECT p.proname AS name, p.provolatile AS v, p.prosecdef AS definer FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN ('crm_platform_owners','crm_platform_owner','crm_platform_tenant_channels',
        'crm_platform_tenant_activity','crm_platform_tenant_members','crm_platform_tenant')`);
    expect(volatility.rows).toHaveLength(6);
    for (const row of volatility.rows) expect(row, row.name).toMatchObject({ v: 's', definer: true });
  });
});
