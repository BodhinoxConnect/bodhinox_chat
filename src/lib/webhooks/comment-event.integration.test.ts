// v3.2-d on PostgreSQL: a new Instagram comment queues one signed-delivery job per endpoint that asked for it, in the
// comment's own transaction and only inside its workspace. Driven through the real webhook job; Meta is a mocked fetch.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { checkHealth } from '@/lib/instagram/health';
import { recordCatchupComment, processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { queueCommentWebhookTx } from './comment-event';

const databases = fixtureDatabaseUrls();
const ENV = {
  WEBHOOK_SOURCE_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED: '',
};
const seed = String(Date.now()).slice(-9), igUserA = `86${seed}`, igUserB = `87${seed}`;
const TEXT = 'How much is the blue one?';
const EVENT = 'instagram.comment_received';

describe.skipIf(!databases)('the Instagram comment webhook on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  let igA = '', n = 0;
  const endpoints: Record<string, string> = {};
  const receipts: string[] = [];
  const logged: unknown[] = [];
  const metaId = (prefix = '18') => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
  const pool = () => fixtureOwnerPool();
  const comment = (over: Record<string, unknown> = {}) =>
    ({ id: metaId(), text: TEXT, media: { id: metaId('17') }, from: { id: metaId('7'), username: 'secret_fan' }, ...over });
  const deliver = async (value: Record<string, unknown>, igUser = igUserA) => {
    const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now() + ++n, changes: [{ field: 'comments', value }] }] };
    const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
    receipts.push(receiptId);
    await processInstagramWebhookJob({ receiptId });
  };
  const queued = async () => (await pool().query(`SELECT tenant_id, payload, dedupe_key, max_attempts FROM jobs
    WHERE type='webhook.delivery' AND tenant_id = ANY($1::uuid[]) ORDER BY created_at`, [[a.accountId, b.accountId]])).rows;
  const stored = async (commentId: string) => (await pool().query('SELECT id FROM instagram_comment_events WHERE comment_id=$1', [commentId])).rowCount;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'igcomment' });
    ({ a, b } = pair);
    const account = async (t: TenantFixture, igUser: string) => (await pool().query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'my.shop',$3,$4,$5) RETURNING id::text AS id`,
      [t.accountId, igUser, encrypt('test-only-ig-token'),
        ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'], t.users.owner.userId])).rows[0].id as string;
    igA = await account(a, igUserA);
    await account(b, igUserB);
    const add = async (t: TenantFixture, name: string, events: string[], channels: string[], active = true) => {
      endpoints[name] = (await pool().query('INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels,is_active) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [t.accountId, t.users.owner.userId, `https://hooks.example.com/${name}`, encrypt('whsec_test'), events, channels, active])).rows[0].id;
    };
    await add(a, 'both', ['message.received', EVENT], ['whatsapp', 'instagram']);
    await add(a, 'whatsappOnly', [EVENT], ['whatsapp']);
    await add(a, 'otherEvent', ['message.received'], ['instagram']);
    await add(a, 'inactive', [EVENT], ['instagram'], false);
    await add(b, 'otherTenant', [EVENT], ['whatsapp', 'instagram']);
  });
  beforeEach(async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }))));
    logged.length = 0;
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logged.push(args); });
    await pool().query("DELETE FROM jobs WHERE type='webhook.delivery' AND tenant_id = ANY($1::uuid[])", [[a.accountId, b.accountId]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await pool().query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await pool().query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
      await pool().query('DELETE FROM webhook_receipts WHERE id = ANY($1::uuid[])', [receipts]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('queues one delivery, only for the endpoint of this workspace with the event and Instagram; a replay adds none', async () => {
    const parent = metaId(), value = comment({ parent_id: parent });
    await deliver(value);
    await deliver(value);
    const jobs = await queued();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ tenant_id: a.accountId, max_attempts: 10, payload: { endpointId: endpoints.both, event: EVENT } });
    const body = JSON.parse(jobs[0].payload.payload);
    expect(body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), event: EVENT, occurred_at: expect.any(String), account_id: a.accountId, channel: 'instagram',
      data: {
        comment_id: value.id, post_id: (value.media as { id: string }).id, parent_comment_id: parent, instagram_account_id: igA,
        from_instagram_user_id: (value.from as { id: string }).id, live: false, ad_id: null, text: TEXT,
      },
    });
    expect(jobs[0].dedupe_key).toBe(`outbound-webhook:${body.id}:${endpoints.both}`);
    expect(JSON.stringify(jobs)).not.toContain('secret_fan');
    expect(JSON.stringify(logged)).not.toContain(TEXT);
  });

  it("another workspace's comment goes to its own endpoint only", async () => {
    await deliver(comment(), igUserB);
    expect((await queued()).map((job) => [job.tenant_id, job.payload.endpointId])).toEqual([[b.accountId, endpoints.otherTenant]]);
  });

  it("keeps the text nowhere else: not in the comment's row or any other job", async () => {
    const value = comment();
    await deliver(value);
    const row = (await pool().query('SELECT to_jsonb(e)::text AS row FROM instagram_comment_events e WHERE comment_id=$1', [value.id])).rows[0].row;
    expect(row).not.toContain(TEXT);
    const others = await pool().query("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type<>'webhook.delivery' AND payload::text LIKE '%' || $2 || '%'", [a.accountId, TEXT]);
    expect(others.rowCount).toBe(0);
  });

  it("queues nothing for the account's own comment", async () => {
    // The other id Unified Login may give the account: only the username tells it is ours.
    const own = comment({ from: { id: metaId('7'), username: 'my.shop' } });
    await deliver(own);
    expect(await stored(own.id)).toBe(1);
    expect(await queued()).toEqual([]);
  });

  it('queues nothing for an old comment a catch-up run takes', async () => {
    const user = a.users.owner.userId, media = metaId('17');
    const trigger = { instagram_account_id: igA, post_scope: 'any' };
    const flowId = (await pool().query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,'Catch-up','ig_comment',$3,'start','instagram') RETURNING id::text AS id`, [a.accountId, user, trigger])).rows[0].id as string;
    const nodes = [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
      { node_key: 'pr', node_type: 'ig_private_reply', config: { text: 'Hi', next_node_key: 'done' } },
      { node_key: 'done', node_type: 'end', config: {} },
    ];
    const versionId = (await pool().query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,'ig_comment',$3,'start','{}'::jsonb,'instagram',$4,$5) RETURNING id::text AS id`, [a.accountId, flowId, trigger, JSON.stringify(nodes), user])).rows[0].id;
    await pool().query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [versionId, flowId]);
    try {
      const old = { commentId: metaId(), mediaId: media, parentCommentId: null, fromIgsid: metaId('7'), text: TEXT };
      const runId = (await pool().query(`INSERT INTO instagram_comment_catchup_runs(account_id,instagram_account_id,flow_id,flow_version_id,media_ids,comment_ids,status)
        VALUES($1,$2,$3,$4,$5,$6,'running') RETURNING id::text AS id`, [a.accountId, igA, flowId, versionId, [media], [old.commentId]])).rows[0].id as string;
      const outcome = await recordCatchupComment({ accountId: a.accountId, instagramAccountId: igA }, old, { flowId, runId, commentedAt: new Date() });
      expect(outcome).toBe('queued');
      expect(await stored(old.commentId)).toBe(1);
      expect(await queued()).toEqual([]);
    } finally {
      await pool().query("UPDATE flows SET status='archived' WHERE id=$1", [flowId]);
    }
  });

  it.each(['facebook_page', 'unified'])('queues nothing while own comments cannot be told apart: %s without a stored username', async (kind) => {
    await pool().query("UPDATE instagram_accounts SET connection_kind=$2, facebook_page_id='123', username=NULL WHERE id=$1", [igA, kind]);
    try {
      const value = comment();
      await deliver(value);
      expect(await stored(value.id)).toBe(1);
      expect(await queued()).toEqual([]);
      await pool().query("UPDATE instagram_accounts SET username='my.shop' WHERE id=$1", [igA]);
      await deliver(comment());
      expect(await queued()).toHaveLength(1);
    } finally {
      await pool().query("UPDATE instagram_accounts SET connection_kind='instagram_login', facebook_page_id=NULL, username='my.shop' WHERE id=$1", [igA]);
    }
  });

  // The other id such a connection may give the account: without the commenter's username nothing tells it is ours.
  it.each(['facebook_page', 'unified'])('%s: queues nothing for a comment without a username; Instagram Login goes by id', async (kind) => {
    const unnamed = () => comment({ from: { id: metaId('7') } });
    await deliver(unnamed());
    expect(await queued()).toHaveLength(1);
    await pool().query("UPDATE instagram_accounts SET connection_kind=$2, facebook_page_id='123' WHERE id=$1", [igA, kind]);
    try {
      const value = unnamed();
      await deliver(value);
      expect(await stored(value.id)).toBe(1);
      expect(await queued()).toHaveLength(1);
    } finally {
      await pool().query("UPDATE instagram_accounts SET connection_kind='instagram_login', facebook_page_id=NULL WHERE id=$1", [igA]);
    }
  });

  it.each(['facebook_page', 'unified'])('%s: the health check stores a new username, so own comments are known after a rename', async (kind) => {
    await pool().query("UPDATE instagram_accounts SET connection_kind=$2, facebook_page_id='123' WHERE id=$1", [igA, kind]);
    const username = async () => (await pool().query('SELECT username FROM instagram_accounts WHERE id=$1', [igA])).rows[0].username;
    const answer = (account: object) => vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(kind === 'unified' ? account : { id: '123', instagram_business_account: account }))));
    try {
      // Another account, or no username in the answer: the stored one stays.
      for (const account of [{ id: igUserB, username: 'other.shop' }, { id: igUserA }]) {
        answer(account);
        await checkHealth(a.accountId, igA);
        expect(await username()).toBe('my.shop');
      }
      answer({ id: igUserA, username: 'new.shop' });
      await checkHealth(a.accountId, igA);
      expect(await username()).toBe('new.shop');
      await deliver(comment({ from: { id: metaId('7'), username: 'new.shop' } }));
      expect(await queued()).toEqual([]);
    } finally {
      await pool().query("UPDATE instagram_accounts SET connection_kind='instagram_login', facebook_page_id=NULL, username='my.shop', status='active' WHERE id=$1", [igA]);
    }
  });

  it('a plan without API access stores the comment and queues nothing', async () => {
    await pool().query(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
      VALUES($1,'{"api_access":false}','{}','test','t@example.invalid')`, [a.accountId]);
    try {
      const value = comment();
      await deliver(value);
      expect(await stored(value.id)).toBe(1);
      expect(await queued()).toEqual([]);
    } finally {
      await pool().query('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a.accountId]);
    }
  });

  it('switch off: a subscribed endpoint gets nothing and the comment is stored as before', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    const value = comment();
    await deliver(value);
    expect(await stored(value.id)).toBe(1);
    expect(await queued()).toEqual([]);
  });

  it('erasing a contact removes the webhooks of their comments, and only theirs', async () => {
    const dmId = metaId('7'), commenterId = metaId('7');
    const contact = (await pool().query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Commenter') RETURNING id", [a.accountId, a.users.owner.userId])).rows[0].id;
    await pool().query("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)",
      [a.accountId, contact, igA, dmId]);
    // One comment under the id of their DMs, one under the other id Unified Login uses, one done already, one being sent, one by somebody else.
    const alias = comment({ from: { id: commenterId, username: 'x' } });
    await deliver(alias);
    await pool().query('UPDATE instagram_comment_events SET dm_igsid=$2 WHERE comment_id=$1', [alias.id, dmId]);
    await pool().query("UPDATE jobs SET status='done' WHERE type='webhook.delivery' AND tenant_id=$1", [a.accountId]);
    await deliver(comment({ from: { id: dmId, username: 'x' } }));
    const sending = comment({ from: { id: dmId, username: 'x' } });
    await deliver(sending);
    await pool().query(`UPDATE jobs SET status='running', lease_until=now()+interval '90 seconds', lease_token=gen_random_uuid()
      WHERE type='webhook.delivery' AND tenant_id=$1 AND payload->>'payload' LIKE '%' || $2 || '%'`, [a.accountId, sending.id]);
    const other = comment({ text: `"from_instagram_user_id":"${dmId}"` });
    await deliver(other);
    expect(await queued()).toHaveLength(4);
    await runContactErasure(a.accountId, { contactId: contact });
    const left = await queued();
    expect(left.map((job) => JSON.parse(job.payload.payload).data.comment_id)).toEqual([other.id]);
  });

  it('is part of the caller\'s transaction: a rollback leaves no job', async () => {
    const queue = (fail: boolean) => withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
      const count = await queueCommentWebhookTx(tx, { accountId: a.accountId, instagramAccountId: igA },
        { commentId: metaId(), mediaId: null, parentCommentId: null, fromIgsid: null, adId: '123', text: 'null \u0000 byte' });
      if (fail) throw new Error('rolled back');
      return count;
    }, getWorkerPrisma());
    await expect(queue(true)).rejects.toThrow('rolled back');
    expect(await queued()).toEqual([]);
    expect(await queue(false)).toBe(1);
    expect(JSON.parse((await queued())[0].payload.payload).data).toMatchObject({ ad_id: '123', text: 'null \u0000 byte' });
  });
});
