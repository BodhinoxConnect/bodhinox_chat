// igp-b on a real PostgreSQL: an account's own limits for public comment replies (per hour, per post, 1 in N) skip a
// reply before any outbound intent exists, hold under parallel calls, stay inside one Instagram account, and never turn
// an unclear outcome into a second reply; also the switch off, the settings service, the grants and the checks. The DM
// limit is in private-reply.integration.test.ts. Meta is never called: fetch is stubbed per test.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { getAutomationSettings, updateAutomationSettings } from './automation-settings';
import { InstagramGraphInputError } from './graph';
import { sampledIn } from './owner-limits';
import { postCommentPublicReply } from './private-reply';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SWITCH = 'INSTAGRAM_OWNER_LIMITS_ENABLED', THREAD_SWITCH = 'INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED';
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', [SWITCH]: 'true', [THREAD_SWITCH]: '',
};
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const admin = { accountId: accountA, userId: ownerA, role: 'owner' as const };
const agent = { accountId: accountA, userId: agentA, role: 'agent' as const };
const adminB = { accountId: accountB, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9);
const HOUR = 61 * 60_000;
let owner: pg.Client;
let igA = '', igA2 = '', igB = '';
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const graph = (answer: () => Promise<Response> = async () => json(200, { id: next('179') })) => {
  const stub = vi.fn(answer);
  vi.stubGlobal('fetch', stub);
  return stub;
};
async function addEvent(input: { ig?: string; account?: string; media?: string | null } = {}) {
  const commentId = next('18');
  const id = (await owner.query<{ id: string }>(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid)
    VALUES($1,$2,$3,$4,$5) RETURNING id`, [input.account ?? accountA, input.ig ?? igA, commentId, input.media === undefined ? next('17') : input.media, next('7')])).rows[0].id;
  return { id, commentId };
}
const limits = (sql: string, ig = igA) => owner.query(`UPDATE instagram_accounts SET ${sql} WHERE id=$1`, [ig]);
const at = async (id: string) => (await owner.query<{ at: Date | null }>('SELECT public_reply_at AS at FROM instagram_comment_events WHERE id=$1', [id])).rows[0].at;
const intent = async (commentId: string) => (await owner.query<{ status: string }>(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:ig-comment-reply:${commentId}`])).rows[0]?.status ?? null;
const post = (id: string, opts: { sample?: boolean; now?: Date } = {}) => postCommentPublicReply(accountA, id, 'Sent you a DM', opts);
const audits = async () => (await owner.query<{ metadata: unknown }>(
  "SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='instagram.automation_settings.update' ORDER BY created_at", [accountA])).rows.map((r) => r.metadata);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram owner limits on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Owner limit test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Owner limits A',$2),($3,'Owner limits B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')",
      [accountA, ownerA, agentA, accountB, ownerB]);
    const addAccount = async (accountId: string, userId: string) => (await owner.query<{ id: string }>(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [accountId, next('86'), encrypt('test-only-ig-token'), SCOPES, userId])).rows[0].id;
    igA = await addAccount(accountA, ownerA);
    igA2 = await addAccount(accountA, ownerA);
    igB = await addAccount(accountB, ownerB);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await owner.query('DELETE FROM instagram_comment_events WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
    await owner.query(`UPDATE instagram_accounts SET dm_hourly_limit=NULL, public_reply_hourly_limit=NULL, public_reply_post_limit=NULL,
      public_reply_every_n=NULL WHERE account_id=ANY($1::uuid[])`, [[accountA, accountB]]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('public replies', () => {
    it('per hour: the next one is skipped without an intent, and a later comment posts again', async () => {
      const meta = graph();
      await limits('public_reply_hourly_limit=1');
      const first = await addEvent(), second = await addEvent(), later = await addEvent();
      expect(await post(first.id)).toBe('posted');
      expect(await at(first.id)).toBeInstanceOf(Date);
      expect(await post(second.id)).toBe('capped_hour');
      expect(await intent(second.commentId)).toBeNull();
      expect(await at(second.id)).toBeNull();
      expect(await post(later.id, { now: new Date(Date.now() + HOUR) })).toBe('posted');
      // A step run again for a posted comment neither counts nor posts again, at the limit or not.
      expect(await post(first.id)).toBe('posted');
      expect(meta).toHaveBeenCalledTimes(2);
    });

    it('per post: only comments on the full post are skipped', async () => {
      graph();
      await limits('public_reply_post_limit=1');
      const media = next('17');
      expect(await post((await addEvent({ media })).id)).toBe('posted');
      const second = await addEvent({ media });
      expect(await post(second.id, { now: new Date(Date.now() + HOUR) })).toBe('capped_post');
      expect(await intent(second.commentId)).toBeNull();
      expect(await post((await addEvent()).id)).toBe('posted');
      expect(await post((await addEvent({ media: null })).id)).toBe('posted');
      expect(await post((await addEvent({ media: null })).id)).toBe('posted');
    });

    it('1 in N: the comment id decides, and sample: false ignores it', async () => {
      graph();
      await limits('public_reply_every_n=3');
      const skipped: { id: string; commentId: string }[] = [];
      for (let i = 0; i < 40; i++) {
        const event = await addEvent();
        const keep = sampledIn(event.commentId, 3);
        expect(await post(event.id)).toBe(keep ? 'posted' : 'capped_sample');
        if (!keep) skipped.push(event);
      }
      expect(skipped.length).toBeGreaterThan(0);
      expect(skipped.length).toBeLessThan(40);
      expect(await intent(skipped[0].commentId)).toBeNull();
      expect(await post(skipped[0].id, { sample: false })).toBe('posted');
    });

    it('switch off: stored limits are ignored and the time is still recorded', async () => {
      graph();
      vi.stubEnv(SWITCH, '');
      await limits('public_reply_hourly_limit=1, public_reply_post_limit=1, public_reply_every_n=100');
      const media = next('17');
      for (let i = 0; i < 3; i++) {
        const event = await addEvent({ media });
        expect(await post(event.id)).toBe('posted');
        expect(await at(event.id)).toBeInstanceOf(Date);
      }
    });

    it('a refusal by Meta frees the slot; a later call for that comment does not take one or reach Meta', async () => {
      const meta = graph(async () => json(400, { error: { message: 'no', code: 100 } }));
      await limits('public_reply_hourly_limit=1');
      const refused = await addEvent();
      expect(await post(refused.id)).toBe('rejected');
      expect(await at(refused.id)).toBeNull();
      expect(await post(refused.id)).toBe('unknown');
      expect(await at(refused.id)).toBeNull();
      expect(meta).toHaveBeenCalledTimes(1);
      graph();
      expect(await post((await addEvent()).id)).toBe('posted');
    });

    it('a send refused before Meta frees the slot for the next comment', async () => {
      const meta = graph(async () => { throw new InstagramGraphInputError('Invalid Instagram object id'); });
      await limits('public_reply_hourly_limit=1, public_reply_post_limit=1');
      const media = next('17');
      const refused = await addEvent({ media });
      await expect(post(refused.id)).rejects.toThrow(InstagramGraphInputError);
      expect(meta).toHaveBeenCalledTimes(1);
      expect(await intent(refused.commentId)).toBe('failed');
      expect(await at(refused.id)).toBeNull();
      graph();
      expect(await post((await addEvent({ media })).id)).toBe('posted');
    });

    it('a posted reply whose outcome the database could not record keeps its slot', async () => {
      const meta = graph();
      await limits('public_reply_hourly_limit=1');
      const sent = await addEvent();
      await owner.query(`CREATE FUNCTION owner_limits_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test only'; END $$;
        CREATE TRIGGER owner_limits_test_fail BEFORE UPDATE ON outbound_intents FOR EACH ROW
          WHEN (NEW.idempotency_key = '${accountA}:ig-comment-reply:${sent.commentId}') EXECUTE FUNCTION owner_limits_test_fail()`);
      try {
        await expect(post(sent.id)).rejects.toThrow();
      } finally {
        await owner.query('DROP TRIGGER owner_limits_test_fail ON outbound_intents; DROP FUNCTION owner_limits_test_fail()');
      }
      expect(await at(sent.id)).toBeInstanceOf(Date);
      expect(await post((await addEvent()).id)).toBe('capped_hour');
      expect(meta).toHaveBeenCalledTimes(1);
    });

    it('an unclear outcome keeps its slot and is never sent again, also once the limit is full or gone', async () => {
      const meta = graph(async () => { throw new Error('socket closed'); });
      await limits('public_reply_hourly_limit=1');
      const unclear = await addEvent();
      expect(await post(unclear.id)).toBe('unknown');
      expect(await at(unclear.id)).toBeInstanceOf(Date);
      expect(await post(unclear.id)).toBe('unknown');
      expect(await post((await addEvent()).id)).toBe('capped_hour');
      await limits('public_reply_hourly_limit=NULL');
      expect(await post(unclear.id)).toBe('unknown');
      // Tried before this release: an intent but no recorded time. Still reported as unclear, not as capped.
      await limits('public_reply_hourly_limit=1');
      await owner.query('UPDATE instagram_comment_events SET public_reply_at=NULL WHERE id=$1', [unclear.id]);
      await owner.query('UPDATE instagram_comment_events SET public_reply_at=now() WHERE id=$1', [(await addEvent()).id]);
      expect(await post(unclear.id)).toBe('unknown');
      expect(meta).toHaveBeenCalledTimes(1);
    });

    it('parallel jobs cannot go over: one of several comments posts, and one comment posts once', async () => {
      const meta = graph();
      await limits('public_reply_hourly_limit=1');
      const events = [await addEvent(), await addEvent(), await addEvent(), await addEvent()];
      const outcomes = await Promise.all(events.map((event) => post(event.id)));
      expect(outcomes.filter((o) => o === 'posted')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'capped_hour')).toHaveLength(3);
      await limits('public_reply_hourly_limit=2');
      const same = await addEvent();
      const twice = await Promise.all([post(same.id), post(same.id)]);
      expect(twice).toContain('posted');
      expect(twice).not.toContain('capped_hour');
      expect(meta).toHaveBeenCalledTimes(2);
    });

    it('counts and limits stay inside one Instagram account', async () => {
      graph();
      await limits('public_reply_hourly_limit=1, public_reply_post_limit=1');
      await limits('public_reply_hourly_limit=1, public_reply_post_limit=1', igA2);
      const media = next('17');
      expect(await post((await addEvent({ media })).id)).toBe('posted');
      expect(await post((await addEvent({ media, ig: igA2 })).id)).toBe('posted');
      for (let i = 0; i < 2; i++) {
        const other = await addEvent({ media, ig: igB, account: accountB });
        expect(await postCommentPublicReply(accountB, other.id, 'Hi')).toBe('posted');
        // Another workspace cannot reach the event.
        expect(await post(other.id)).toBe('unavailable');
      }
      expect(await post((await addEvent({ media })).id)).toBe('capped_post');
    });
  });

  describe('settings', () => {
    const NONE = { dmHourlyLimit: null, publicReplyHourlyLimit: null, publicReplyPostLimit: null, publicReplyEveryN: null };

    it('an admin sets and clears limits with one audit row per save; others are refused and nothing changes', async () => {
      const set = await updateAutomationSettings(admin, igA, { dmHourlyLimit: 5, publicReplyEveryN: 3 });
      expect(set).toEqual({ instagramAccountId: igA, ownerLimits: { ...NONE, dmHourlyLimit: 5, publicReplyEveryN: 3 }, usage: { dmsLastHour: 0, publicRepliesLastHour: 0 } });
      const cleared = await updateAutomationSettings(admin, igA, { dmHourlyLimit: null, publicReplyHourlyLimit: 700, publicReplyPostLimit: 1000 });
      expect(cleared.ownerLimits).toEqual({ dmHourlyLimit: null, publicReplyHourlyLimit: 700, publicReplyPostLimit: 1000, publicReplyEveryN: 3 });
      await expect(updateAutomationSettings(agent, igA, { dmHourlyLimit: 9 })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(updateAutomationSettings(adminB, igA, { dmHourlyLimit: 9 })).rejects.toMatchObject({ code: 'not_found' });
      expect((await getAutomationSettings(agent, igA)).ownerLimits).toEqual(cleared.ownerLimits);
      expect((await getAutomationSettings(admin, igA2)).ownerLimits).toEqual(NONE);
      expect(await audits()).toEqual([
        { dm_hourly_limit: 5, public_reply_every_n: 3 },
        { dm_hourly_limit: null, public_reply_hourly_limit: 700, public_reply_post_limit: 1000 },
      ]);
    });

    it('each switch shows and changes only its own part', async () => {
      await expect(updateAutomationSettings(admin, igA, { ignoreThreadReplies: false })).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      vi.stubEnv(THREAD_SWITCH, 'true');
      expect(await getAutomationSettings(admin, igA)).toMatchObject({ ignoreThreadReplies: true, ownerLimits: NONE });
      vi.stubEnv(SWITCH, '');
      expect(await getAutomationSettings(admin, igA)).toEqual({ instagramAccountId: igA, ignoreThreadReplies: true });
      await expect(updateAutomationSettings(admin, igA, { ignoreThreadReplies: false, dmHourlyLimit: 5 })).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      vi.stubEnv(THREAD_SWITCH, '');
      await expect(getAutomationSettings(admin, igA)).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      const { rows } = await owner.query('SELECT ignore_thread_replies, dm_hourly_limit FROM instagram_accounts WHERE id=$1', [igA]);
      expect(rows).toEqual([{ ignore_thread_replies: true, dm_hourly_limit: null }]);
    });

    it('counts the last hour of this account only', async () => {
      const addSent = async (ig: string, account: string, minutesAgo: number, status: string) => owner.query(
        `UPDATE instagram_comment_events SET private_reply_status=$2, private_reply_at=now() - make_interval(mins => $3::int),
          public_reply_at=now() - make_interval(mins => $3::int) WHERE id=$1`, [(await addEvent({ ig, account })).id, status, minutesAgo]);
      await addSent(igA, accountA, 5, 'sent');
      await addSent(igA, accountA, 50, 'unknown');
      await addSent(igA, accountA, 20, 'rejected');
      await addSent(igA, accountA, 70, 'sent');
      await addSent(igA2, accountA, 5, 'sent');
      await addSent(igB, accountB, 5, 'sent');
      expect((await getAutomationSettings(agent, igA)).usage).toEqual({ dmsLastHour: 2, publicRepliesLastHour: 3 });
    });
  });

  it('the app role reads the limits of its own workspace and writes none of the new columns', async () => {
    const read = (actor: typeof admin) => withTenant(actor, (tx) => tx.$queryRaw<unknown[]>`
      SELECT dm_hourly_limit, public_reply_hourly_limit, public_reply_post_limit, public_reply_every_n FROM instagram_accounts WHERE id=${igA}::uuid`);
    expect(await read(admin)).toHaveLength(1);
    expect(await read(adminB)).toEqual([]);
    for (const column of ['dm_hourly_limit', 'public_reply_hourly_limit', 'public_reply_post_limit', 'public_reply_every_n'])
      await expect(withTenant(admin, (tx) => tx.$executeRawUnsafe(`UPDATE instagram_accounts SET ${column}=1 WHERE id='${igA}'`))).rejects.toThrow(/permission denied/);
    await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE instagram_comment_events SET public_reply_at=NULL WHERE instagram_account_id=${igA}::uuid`))
      .rejects.toThrow(/permission denied/);
  });

  it('the database holds the ranges and knows the new run event', async () => {
    for (const [column, highest] of [['dm_hourly_limit', 700], ['public_reply_hourly_limit', 700], ['public_reply_post_limit', 1000], ['public_reply_every_n', 100]] as const) {
      for (const bad of [0, highest + 1]) await expect(limits(`${column}=${bad}`)).rejects.toThrow(`instagram_accounts_${column}_check`);
      for (const good of [1, highest, 'NULL']) await limits(`${column}=${good}`);
    }
    const flow = (await owner.query("INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id) VALUES($1,$2,'Limits','manual','{}','start') RETURNING id", [accountA, ownerA])).rows[0].id;
    const run = (await owner.query("INSERT INTO flow_runs(account_id,flow_id,user_id,status) VALUES($1,$2,$3,'completed') RETURNING id", [accountA, flow, ownerA])).rows[0].id;
    const event = (type: string) => owner.query('INSERT INTO flow_run_events(account_id,flow_run_id,event_type) VALUES($1,$2,$3)', [accountA, run, type]);
    await event('limit_reached');
    await expect(event('limit_invented')).rejects.toThrow(/flow_run_events_event_type_check/);
  });
});
