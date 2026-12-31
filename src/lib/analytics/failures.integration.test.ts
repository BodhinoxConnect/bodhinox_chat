// The failed-message report on PostgreSQL: grouping by Meta code, one count per campaign message,
// uncertain sends, the range, channel and number filters (legacy rows on the default number),
// tenancy and RLS, per-number access for limited members, and the admin-only retry counts. A second
// workspace covers campaign thread messages after "Retry failed", Instagram campaigns and chats, the
// campaign look-back bound, retry counts under a number filter and Meta limits the retry got past.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { failureReport, type FailureReport } from './failures';
import type { InsightFilters } from './insights';
import { parseRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), admin = randomUUID(), granted = randomUUID(), noGrants = randomUUID(), unscoped = randomUUID(), viewer = randomUUID(), ownerB = randomUUID();
const users = [owner, admin, granted, noGrants, unscoped, viewer, ownerB];
const [n1, n2] = [randomUUID(), randomUUID()];
const [k1, k2, k3, kB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [conv1, conv2, convLegacy, convB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [b1, b2, bLegacy, bB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const seed = `${Date.now()}`.slice(-8);
const wamid = (n: string) => `wamid.fail-${seed}-${n}`;
const OCTOBER = parseRange({ from: '2026-10-01', to: '2026-10-31' }, 'UTC', new Date('2026-12-15T00:00:00Z'));
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

const report = (userId: string, role: AccountRole, filters: InsightFilters = {}, accountId = A, asAccount = A): Promise<FailureReport> =>
  withTenant({ accountId: asAccount, userId, role }, (tx) => failureReport(tx, accountId, OCTOBER, filters, role));
const counts = (r: FailureReport) => Object.fromEntries(r.reasons.map((x) => [`${x.code ?? 'none'}:${x.reason}`, [x.chat, x.campaign]]));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('failed-message report on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Failures', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Failures A',$2),($3,'Failures B',$4)", [A, owner, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'agent'),($1,$7,'viewer'),($8,$9,'owner')`,
      [A, owner, admin, granted, noGrants, unscoped, viewer, B, ownerB]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default,created_at) VALUES
      ($1,$3,$4,$5,'unused','disconnected',true,now()-interval '2 days'),($2,$3,$4,$6,'unused','disconnected',false,now()-interval '1 day')`,
    [n1, n2, A, owner, `71${seed}`, `72${seed}`]);
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$3,$4,'A','9195'||$6),($2,$5,$7,'B','9196'||$6),
      ($8,$3,$4,'A2','9197'||$6),($9,$3,$4,'A3','9198'||$6)`, [k1, kB, A, owner, B, seed, ownerB, k2, k3]);
    await q(`INSERT INTO conversations(id,account_id,user_id,contact_id,status,whatsapp_config_id) VALUES
      ($1,$5,$6,$7,'open',$8),($2,$5,$6,$13,'open',$9),($3,$5,$6,$14,'open',NULL),($4,$10,$11,$12,'open',NULL)`,
    [conv1, conv2, convLegacy, convB, A, owner, k1, n1, n2, B, ownerB, kB, k2, k3]);
    // A legacy row from before numbers (the insert trigger now fills in the default number).
    await q('UPDATE conversations SET whatsapp_config_id = NULL WHERE id = $1', [convLegacy]);
    // Limited members: one granted number 1 only, one scoped with no grants; `unscoped` has no scope row.
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2),($1,$3)', [A, granted, noGrants]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, granted, n1]);

    const msg = (account: string, conv: string, sender: string, status: string, code: number | null, id: string | null, at: string) =>
      q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,error_code,error_title,error_details,message_id,created_at)
         VALUES($1,$2,$3,'text','SECRET-CONTENT',$4,$5,'SECRET-TITLE','SECRET-DETAILS',$6,$7)`, [account, conv, sender, status, code, id, at]);
    await msg(A, conv1, 'bot', 'failed', 131047, wamid('m1'), '2026-10-10T10:00:00Z');
    await msg(A, conv2, 'bot', 'failed', 131049, wamid('m2'), '2026-10-10T10:00:00Z');
    await msg(A, convLegacy, 'bot', 'failed', null, null, '2026-10-10T10:00:00Z');
    await msg(A, conv1, 'customer', 'failed', 131047, wamid('cust'), '2026-10-10T10:00:00Z'); // ignored: from the customer
    await msg(A, conv1, 'bot', 'sent', 131047, wamid('sent'), '2026-10-10T10:00:00Z'); // ignored: not failed
    await msg(A, conv1, 'bot', 'failed', 131047, wamid('old'), '2026-09-15T10:00:00Z'); // ignored: before the range
    await msg(A, conv1, 'bot', 'failed', 131048, wamid('c1'), '2026-10-05T10:00:00Z'); // the campaign message of r1
    await msg(B, convB, 'bot', 'failed', 131047, wamid('b'), '2026-10-10T10:00:00Z');

    await q(`INSERT INTO broadcasts(id,account_id,user_id,name,template_name,status,created_at,started_at,whatsapp_config_id) VALUES
      ($1,$5,$6,'SECRET-CAMPAIGN','promo','sent','2026-10-05T09:00:00Z','2026-10-05T09:30:00Z',$7),
      ($2,$5,$6,'Two','promo','sent','2026-10-07T09:00:00Z','2026-10-07T09:00:00Z',$8),
      ($3,$5,$6,'Legacy','promo','sent','2026-10-08T09:00:00Z','2026-10-08T09:00:00Z',NULL),
      ($4,$9,$10,'B','promo','sent','2026-10-08T09:00:00Z','2026-10-08T09:00:00Z',NULL)`,
    [b1, b2, bLegacy, bB, A, owner, n1, n2, B, ownerB]);
    const rec = (account: string, broadcast: string, status: string, code: number | null, id: string | null, sentAt: string | null, uncertain = false) =>
      q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,error_code,error_message,whatsapp_message_id,sent_at,outcome_uncertain_at)
         VALUES($1,$2,$3,$4,$5,'SECRET-ERROR',$6,$7,$8)`, [account, broadcast, account === A ? k1 : kB, status, code, id, sentAt, uncertain ? '2026-10-06T00:00:00Z' : null]);
    await rec(A, b1, 'failed', 131048, wamid('c1'), '2026-10-06T10:00:00Z'); // same Meta id as the messages row, a day later: counted once, on the earlier day
    await rec(A, b1, 'failed', 131026, null, null); // refused before sending: dated by the campaign start
    await rec(A, b1, 'failed', 132015, wamid('u'), '2026-10-06T10:00:00Z', true); // uncertain: outcome_unclear
    await rec(A, b1, 'failed', 131049, wamid('late'), '2026-11-05T10:00:00Z'); // ignored: after the range
    await rec(A, b1, 'delivered', null, wamid('ok'), '2026-10-05T10:00:00Z'); // ignored: not failed
    await rec(A, b2, 'failed', 131048, wamid('r6'), '2026-10-07T10:00:00Z');
    await rec(A, bLegacy, 'failed', 4, wamid('r7'), '2026-10-08T10:00:00Z');
    await rec(B, bB, 'failed', 131048, wamid('rb'), '2026-10-08T10:00:00Z');

    const log = (account: string, conv: string, outcome: string, reason: string, at: string) =>
      q(`INSERT INTO send_retry_log(account_id,source,conversation_id,attempt,outcome,reason_code,created_at) VALUES($1,'flow',$2,1,$3,$4,$5)`, [account, conv, outcome, reason, at]);
    await log(A, conv1, 'retrying', 'meta_131048', '2026-10-05T10:00:00Z');
    await log(A, conv1, 'retrying', 'meta_131048', '2026-10-05T10:01:00Z');
    await log(A, conv1, 'sent', 'meta_131048', '2026-10-05T10:02:00Z'); // not a retry
    await log(A, conv1, 'retrying', 'meta_131048', '2026-09-05T10:00:00Z'); // before the range
    await log(A, conv1, 'retrying', 'outcome_uncertain', '2026-10-05T10:00:00Z'); // not a Meta code
    await log(B, convB, 'retrying', 'meta_131048', '2026-10-05T10:00:00Z');
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('groups by reason, counts a campaign message once and keeps uncertain sends apart', async () => {
    const r = await report(owner, 'owner');
    expect(r).toMatchObject({ total: 8, chat: 3, campaign: 5, maxDays: 92 });
    expect(counts(r)).toEqual({
      '131048:spam_rate_limit': [0, 2],
      '131047:window_closed': [1, 0],
      '131049:marketing_limit': [1, 0],
      'none:no_code': [1, 0],
      '131026:cannot_receive': [0, 1],
      '132015:outcome_unclear': [0, 1],
      '4:app_rate_limit': [0, 1],
    });
    expect(r.metaLimits.map((x) => x.reason).sort()).toEqual(['app_rate_limit', 'marketing_limit', 'spam_rate_limit']);
    expect(r.groups.find((g) => g.group === 'meta_limit')?.total).toBe(4);
    expect(r.reasons.find((x) => x.reason === 'outcome_unclear')?.retry).toBe('never');
    // Per day: a campaign message counted once lands on the day it was sent.
    expect(r.series).toHaveLength(31);
    expect(r.series.find((p) => p.key === '2026-10-05')).toEqual({ key: '2026-10-05', chat: 0, campaign: 2 });
    expect(r.series.reduce((n, p) => n + p.chat + p.campaign, 0)).toBe(r.total);
  });

  it("names a dropped held message by the person's code, not Meta's general one in the chat (backlog 70 b)", async () => {
    // Other days, so the counts of the other tests stay.
    const november = parseRange({ from: '2026-11-10', to: '2026-11-12' }, 'UTC', new Date('2026-12-15T00:00:00Z'));
    for (const [id, code] of [['held-b', 135000], ['held-t', 132015], ['general', 135000]] as const) {
      const at = '2026-11-11T10:00:00Z';
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,error_code,message_id,created_at,interactive_payload)
        VALUES($1,$2,'bot','template','x','failed',$3,$4,$5,jsonb_build_object('broadcast_id',$6::text))`, [A, conv1, code, wamid(id), at, b1]);
      await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,error_code,whatsapp_message_id,sent_at)
        VALUES($1,$2,$3,'failed',$4,$5,$6)`, [A, b1, k1, id === 'general' ? code : -code, wamid(id), at]);
    }
    const r = await withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => failureReport(tx, A, november, {}, 'owner'));
    expect(counts(r)).toEqual({ 'none:campaign_held_business': [0, 1], 'none:campaign_held_template': [0, 1], '135000:invalid_request': [0, 1] });
  });

  it('never returns Meta text, content or names', async () => {
    const text = JSON.stringify(await report(owner, 'owner'));
    expect(text).not.toMatch(/SECRET|error_title|error_details|error_message|content|phone/);
  });

  it('filters by channel and number, reading legacy rows as the default number', async () => {
    expect((await report(owner, 'owner', { channel: 'whatsapp' })).total).toBe(8);
    expect((await report(owner, 'owner', { channel: 'instagram' })).total).toBe(0);
    const one = await report(owner, 'owner', { whatsappConfigId: n1 });
    expect(one).toMatchObject({ total: 6, chat: 2, campaign: 4 });
    const two = await report(owner, 'owner', { whatsappConfigId: n2 });
    expect(counts(two)).toEqual({ '131049:marketing_limit': [1, 0], '131048:spam_rate_limit': [0, 1] });
  });

  it('keeps workspaces apart, by filter and by RLS', async () => {
    const b = await report(ownerB, 'owner', {}, B, B);
    expect(counts(b)).toEqual({ '131047:window_closed': [1, 0], '131048:spam_rate_limit': [0, 1] });
    expect(b.reasons.find((x) => x.code === 131048)?.autoRetried).toBe(1);
    // A's tenant context asking for B's account id sees nothing: RLS hides B's rows.
    expect((await report(owner, 'owner', {}, B, A)).total).toBe(0);
    const seen = await withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => tx.$queryRaw<{ n: number }[]>`
      SELECT ((SELECT count(*) FROM messages WHERE account_id=${B}::uuid) + (SELECT count(*) FROM broadcast_recipients WHERE account_id=${B}::uuid)
        + (SELECT count(*) FROM send_retry_log WHERE account_id=${B}::uuid))::int AS n`);
    expect(seen[0].n).toBe(0);
  });

  it('shows limited members only their numbers', async () => {
    const mine = await report(granted, 'agent');
    expect(mine).toMatchObject({ total: 4, chat: 1, campaign: 3 });
    expect(counts(mine)).toEqual({
      '131048:spam_rate_limit': [0, 1], '131047:window_closed': [1, 0], '131026:cannot_receive': [0, 1], '132015:outcome_unclear': [0, 1],
    });
    expect([mine.series.reduce((n, p) => n + p.chat, 0), mine.series.reduce((n, p) => n + p.campaign, 0)]).toEqual([mine.chat, mine.campaign]);
    expect((await report(noGrants, 'agent')).total).toBe(0);
    expect((await report(unscoped, 'agent')).total).toBe(8);
    expect((await report(admin, 'admin')).total).toBe(8);
    expect((await report(viewer, 'viewer')).total).toBe(8);
  });

  it('adds automatic retries for owners and admins only', async () => {
    for (const [user, role] of [[owner, 'owner'], [admin, 'admin']] as const) {
      const r = await report(user, role);
      expect(r.reasons.find((x) => x.reason === 'spam_rate_limit')?.autoRetried).toBe(2);
      expect(r.reasons.find((x) => x.reason === 'app_rate_limit')?.autoRetried).toBe(0);
    }
    for (const [user, role] of [[unscoped, 'agent'], [viewer, 'viewer']] as const)
      expect((await report(user, role)).reasons.every((x) => x.autoRetried === null)).toBe(true);
  });
});

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('failed-message report: campaign markers, Instagram and retries', { timeout: 120_000 }, () => {
  const C = randomUUID();
  const [ownerC, agentWa, agentIg] = [randomUUID(), randomUUID(), randomUUID()];
  const cUsers = [ownerC, agentWa, agentIg];
  const [m1, m2] = [randomUUID(), randomUUID()];
  const [kc1, kc2, kc3] = [randomUUID(), randomUUID(), randomUUID()];
  const [cv1, cv2] = [randomUUID(), randomUUID()];
  const [bc, bNoNum, bOld, bIg] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let ig = '';
  let cvIg = '';
  let rc = '';
  const cReport = (userId: string, role: AccountRole, filters: InsightFilters = {}) =>
    withTenant({ accountId: C, userId, role }, (tx) => failureReport(tx, C, OCTOBER, filters, role));

  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Failures C', 'test-only-hash' FROM unnest($1::uuid[]) x", [cUsers]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Failures C',$2)", [C, ownerC]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent')", [C, ownerC, agentWa, agentIg]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default,created_at) VALUES
      ($1,$3,$4,$5,'unused','disconnected',true,now()-interval '2 days'),($2,$3,$4,$6,'unused','disconnected',false,now()-interval '1 day')`,
    [m1, m2, C, ownerC, `73${seed}`, `74${seed}`]);
    ig = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id,status)
      VALUES($1,$2,$3,'enc',$4,'active') RETURNING id`, [C, `75${seed}`, `fail_${seed}`, ownerC])).rows[0].id;
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$4,$5,'C1','9181'||$6),($2,$4,$5,'C2','9182'||$6),($3,$4,$5,'C3','9183'||$6)`,
      [kc1, kc2, kc3, C, ownerC, seed]);
    await q(`INSERT INTO conversations(id,account_id,user_id,contact_id,status,whatsapp_config_id) VALUES($1,$3,$4,$5,'open',$6),($2,$3,$4,$7,'open',$8)`,
      [cv1, cv2, C, ownerC, kc1, m1, kc2, m2]);
    cvIg = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,status,channel,instagram_account_id) VALUES($1,$2,$3,'open','instagram',$4) RETURNING id`,
      [C, ownerC, kc3, ig])).rows[0].id;
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2),($1,$3)', [C, agentWa, agentIg]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [C, agentWa, m1]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,instagram_account_id) VALUES($1,$2,$3)', [C, agentIg, ig]);

    await q(`INSERT INTO broadcasts(id,account_id,user_id,name,template_name,status,created_at,started_at,whatsapp_config_id) VALUES
      ($1,$4,$5,'Retried','promo','sent','2026-10-05T09:00:00Z','2026-10-05T09:00:00Z',$6),
      ($2,$4,$5,'No number','promo','sent','2026-10-05T09:00:00Z','2026-10-05T09:00:00Z',NULL),
      ($3,$4,$5,'Old','promo','sent','2026-06-01T09:00:00Z','2026-06-01T09:00:00Z',$6)`,
    [bc, bNoNum, bOld, C, ownerC, m1]);
    await q(`INSERT INTO broadcasts(id,account_id,user_id,name,template_name,message_text,channel,status,created_at,started_at)
      VALUES($1,$2,$3,'IG','promo','hi','instagram','sent','2026-10-06T09:00:00Z','2026-10-06T09:00:00Z')`, [bIg, C, ownerC]);

    const msg = (conv: string, code: number | null, id: string | null, broadcast: string | null) =>
      q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,error_code,message_id,interactive_payload,created_at)
         VALUES($1,$2,'bot','template','SECRET-CONTENT','failed',$3,$4,$5::jsonb,'2026-10-10T10:00:00Z')`,
      [C, conv, code, id, broadcast ? JSON.stringify({ broadcast_id: broadcast, broadcast_name: 'SECRET-CAMPAIGN' }) : null]);
    // The first attempt of a recipient that "Retry failed" re-queued: the recipient lost its Meta id.
    await msg(cv1, 131048, wamid('c-first'), bc);
    // A campaign thread message whose recipient row is no longer failed.
    await msg(cv1, 131049, wamid('c-sent'), bc);
    // A campaign with no number: hidden from limited members, its thread message is still a campaign.
    await msg(cv1, 131026, wamid('c-nonum'), bNoNum);
    // An Instagram chat failure: the WhatsApp catalogue is never applied to its code.
    await msg(cvIg, 100, null, null);

    const rec = (broadcast: string, contact: string, status: string, code: number | null, id: string | null, sentAt: string | null, conv: string | null = null) =>
      q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,error_code,whatsapp_message_id,sent_at,conversation_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [C, broadcast, contact, status, code, id, sentAt, conv]);
    rc = (await rec(bc, kc1, 'failed', 131026, null, null)).rows[0].id; // after the retry: no Meta id, dated by the start
    await rec(bc, kc2, 'sent', null, wamid('c-sent'), '2026-10-05T10:00:00Z');
    await rec(bOld, kc1, 'failed', 131026, wamid('old'), '2026-10-03T10:00:00Z'); // campaign created over 92 days before the range
    await rec(bIg, kc3, 'failed', null, null, '2026-10-06T10:00:00Z', cvIg);

    await q(`INSERT INTO send_retry_log(account_id,source,broadcast_id,recipient_id,attempt,outcome,reason_code,created_at)
      VALUES($1,'campaign',$2,$3,1,'retrying','meta_130429','2026-10-05T10:00:00Z')`, [C, bc, rc]);
    await q(`INSERT INTO send_retry_log(account_id,source,conversation_id,attempt,outcome,reason_code,created_at)
      VALUES($1,'flow',$2,1,'retrying','meta_130429','2026-10-05T10:00:00Z')`, [C, cv2]);
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = $1', [C]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [cUsers]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('counts campaign thread messages as campaigns after a retry and for members who cannot see the campaign', async () => {
    const r = await cReport(ownerC, 'owner', { channel: 'whatsapp' });
    expect(counts(r)).toEqual({
      '131048:spam_rate_limit': [0, 1], '131049:marketing_limit': [0, 1], '131026:cannot_receive': [0, 2],
    });
    expect(r).toMatchObject({ chat: 0, campaign: 4 });
    // Granted number 1 only: sees the thread messages on number 1 (as campaigns), not the unnumbered campaign's recipient.
    const mine = await cReport(agentWa, 'agent');
    expect(mine).toMatchObject({ chat: 0, campaign: 4 });
    expect(counts(mine)['131026:cannot_receive']).toEqual([0, 2]);
  });

  it('skips campaigns created more than 92 days before the range', async () => {
    const r = await cReport(ownerC, 'owner');
    expect(r.total).toBe(6);
    expect(counts(r)['131026:cannot_receive']).toEqual([0, 2]);
  });

  it('reports Instagram chats and campaigns without a code, to the members granted that account', async () => {
    const r = await cReport(ownerC, 'owner', { channel: 'instagram' });
    expect(counts(r)).toEqual({ 'none:no_code': [1, 1] });
    const igMember = await cReport(agentIg, 'agent', { channel: 'instagram' });
    expect(igMember).toMatchObject({ total: 2, chat: 1, campaign: 1 });
    expect((await cReport(agentWa, 'agent', { channel: 'instagram' })).total).toBe(0);
  });

  it('scopes automatic retries by number and shows Meta limits the retry got past', async () => {
    const all = await cReport(ownerC, 'owner');
    expect(all.metaLimits.find((x) => x.code === 130429)).toMatchObject({ total: 0, autoRetried: 2 });
    expect(all.reasons.some((x) => x.code === 130429)).toBe(false);
    expect((await cReport(ownerC, 'owner', { whatsappConfigId: m1 })).metaLimits.find((x) => x.code === 130429)?.autoRetried).toBe(1);
    const two = await cReport(ownerC, 'owner', { whatsappConfigId: m2 });
    expect(two.total).toBe(0);
    expect(two.metaLimits.find((x) => x.code === 130429)?.autoRetried).toBe(1);
    expect((await cReport(ownerC, 'owner', { channel: 'instagram' })).metaLimits).toEqual([]);
    expect((await cReport(agentWa, 'agent')).metaLimits.every((x) => x.autoRetried === null)).toBe(true);
  });
});
