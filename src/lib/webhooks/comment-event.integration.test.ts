// v3.2-d on PostgreSQL: a new Instagram comment queues one signed-delivery job per endpoint that asked for it, in the
// comment's own transaction and only inside its workspace. Driven through the real webhook job; Meta is a mocked fetch.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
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

  it("queues nothing for the account's own comment or an old comment of a catch-up run", async () => {
    // The other id Unified Login may give the account: only the username tells it is ours.
    const own = comment({ from: { id: metaId('7'), username: 'my.shop' } });
    await deliver(own);
    expect(await stored(own.id)).toBe(1);
    const old = { commentId: metaId(), mediaId: metaId('17'), parentCommentId: null, fromIgsid: metaId('7'), text: TEXT };
    await recordCatchupComment({ accountId: a.accountId, instagramAccountId: igA } as Parameters<typeof recordCatchupComment>[0], old,
      { flowId: randomUUID(), runId: randomUUID(), commentedAt: new Date() }).catch(() => undefined);
    expect(await queued()).toEqual([]);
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
    // One comment under the id of their DMs, one under the other id Unified Login uses, one done already, one by somebody else.
    const alias = comment({ from: { id: commenterId, username: 'x' } });
    await deliver(alias);
    await pool().query('UPDATE instagram_comment_events SET dm_igsid=$2 WHERE comment_id=$1', [alias.id, dmId]);
    await pool().query("UPDATE jobs SET status='done' WHERE type='webhook.delivery' AND tenant_id=$1", [a.accountId]);
    await deliver(comment({ from: { id: dmId, username: 'x' } }));
    const other = comment({ text: `"from_instagram_user_id":"${dmId}"` });
    await deliver(other);
    expect(await queued()).toHaveLength(3);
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
