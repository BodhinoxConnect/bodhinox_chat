// Push alerts with the contact's name and message (v1.1-k) on PostgreSQL: opt-in and workspace rule, chat
// visibility at send time, the per-run cap, quiet hours, tenancy and no re-send. The fake push service
// decrypts what a device would receive.
import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { writePushPreview } from '@/lib/settings/member-preferences';
import { sendNotificationPushes, sendTestPush } from './push-delivery';
import { getPushPreviewPolicy, loadVisibleChats, savePushPreviewPolicy } from './push-preview';
import { savePushSubscription } from './push-subscriptions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const admin = randomUUID(), agent = randomUUID(), other = randomUUID(), ownerB = randomUUID();
const asAdmin: TenantContext = { accountId: A, userId: admin, role: 'admin' };
const asAgent: TenantContext & { userId: string } = { accountId: A, userId: agent, role: 'agent' };
const asB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
let counter = 0;
let db: pg.Client;
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);

const ecdh = createECDH('prime256v1');
const devicePub = ecdh.generateKeys(), deviceAuth = Buffer.alloc(16, 9);
const keys = { p256dh: devicePub.toString('base64url'), auth: deviceAuth.toString('base64url') };
function open(body: Buffer): string {
  const salt = body.subarray(0, 16), sender = body.subarray(21, 86);
  const derive = (key: Buffer, from: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync('sha256', key, from, info, length));
  const ikm = derive(ecdh.computeSecret(sender), deviceAuth, Buffer.concat([Buffer.from('WebPush: info\0'), devicePub, sender]), 32);
  const decipher = createDecipheriv('aes-128-gcm', derive(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
    derive(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  decipher.setAuthTag(body.subarray(-16));
  return Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]).subarray(0, -1).toString('utf8');
}

type Received = { url: string; payload: { title: string; body: string; link: string; tag: string; count: number } | null };
/** A push service: what each device received, decrypted (null = the generic, payload-free push). */
function pushService(status = 201) {
  const received: Received[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    received.push({ url, payload: init.body ? JSON.parse(open(Buffer.from(init.body as Uint8Array))) : null });
    return { status };
  };
  return { received, fetch };
}
const payloads = (received: Received[]) => received.map((r) => r.payload);

async function chat(account: string, user: string, name: string | null, messages: string[], assigned: string | null = null, number: string | null = null) {
  const contact = (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [account, user, `9198${seed}${counter++}`, name])).rows[0].id;
  const id = (await q('INSERT INTO conversations(account_id,user_id,contact_id,assigned_agent_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, user, contact, assigned, number])).rows[0].id as string;
  for (const [i, text] of messages.entries())
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text',$3, now() - interval '1 hour' + $4 * interval '1 minute')",
      [account, id, text, i]);
  return id;
}
/** Queue an alert about a chat for the agent, `age` seconds old. */
async function alert(conversationId: string | null, event: 'assigned_message' | 'mention' | 'template_rejected' = 'assigned_message', age = 0, user = agent, account = A) {
  const dedupeKey = randomUUID();
  await withTenant({ accountId: account, role: 'owner' }, (tx) => createNotification(tx,
    { accountId: account, userIds: [user], event, title: 'New message', conversationId, dedupeKey }), getWorkerPrisma());
  await q('UPDATE notification_push_queue SET created_at = now() - $2 * interval \'1 second\' WHERE dedupe_key=$1', [dedupeKey, age]);
}
const outcomes = async () => (await q('SELECT outcome FROM notification_push_queue WHERE account_id=$1', [A])).rows.map((r) => r.outcome);
const preview = (on: boolean) => withTenant(asAgent, (tx) => writePushPreview(tx, A, agent, on));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('push previews on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Push test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[admin, agent, other, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Push A',$2),($3,'Push B',$4)", [A, admin, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')",
      [A, admin, agent, other, B, ownerB]);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pub = publicKey.export({ format: 'jwk' });
    vi.stubEnv('VAPID_PUBLIC_KEY', Buffer.concat([Buffer.from([4]), Buffer.from(pub.x!, 'base64url'), Buffer.from(pub.y!, 'base64url')]).toString('base64url'));
    vi.stubEnv('VAPID_PRIVATE_KEY', privateKey.export({ format: 'jwk' }).d!);
    vi.stubEnv('VAPID_SUBJECT', 'mailto:ops@example.invalid');
  });

  beforeEach(async () => {
    vi.stubEnv('PUSH_PREVIEW_ENABLED', 'true');
    for (const table of ['notification_push_queue', 'notification_preferences', 'member_preferences', 'push_subscriptions', 'workspace_inbox_settings', 'member_channel_scopes'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B]]);
    await q("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) SELECT $1,$2,e,true,false,true FROM unnest(ARRAY['assigned_message','mention','template_rejected']) e", [A, agent]);
    await savePushSubscription(asAgent, { endpoint: `https://fcm.googleapis.com/fcm/send/${seed}`, ...keys });
    await preview(true);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[admin, agent, other, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('shows the contact’s name and newest message, and opens the chat', async () => {
    const long = `Second ${'x'.repeat(200)}`;
    const id = await chat(A, admin, 'Asha', ['First', long], agent);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'agent','text','Our reply')", [A, id]);
    await alert(id);
    await alert(id, 'assigned_message', 5);
    const { received, fetch } = pushService();
    expect(await sendNotificationPushes(A, { fetch })).toMatchObject({ claimed: 2, sent: 1 });
    expect(payloads(received)).toEqual([{ v: 1, title: 'Asha', body: `${long.slice(0, 120)}…`, link: `/inbox?c=${id}`, tag: `conv-${id}`, count: 2 }]);
    expect(await outcomes()).toEqual(['sent', 'sent']);
  });

  it('masks numbers for a masked member, in the member’s language', async () => {
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, agent]);
    await q("UPDATE member_preferences SET language='es' WHERE account_id=$1 AND user_id=$2", [A, agent]);
    const id = await chat(A, admin, null, ['Call +919876543210'], agent);
    await alert(id);
    const { received, fetch } = pushService();
    await sendNotificationPushes(A, { fetch });
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [A, agent]);
    expect(payloads(received)).toMatchObject([{ title: 'Un cliente', body: 'Call +91 98•••••210' }]);
  });

  it('stays one generic push per device when the switch, the member or the workspace says no', async () => {
    const id = await chat(A, admin, 'Asha', ['Hello'], agent);
    const run = async () => {
      await alert(id);
      await alert(await chat(A, admin, 'Ravi', ['Hi'], agent));
      const { received, fetch } = pushService();
      expect(await sendNotificationPushes(A, { fetch })).toMatchObject({ claimed: 2, sent: 1 });
      expect(payloads(received)).toEqual([null]);
      const test = pushService();
      expect(await sendTestPush(asAgent, { fetch: test.fetch })).toEqual({ devices: 1, sent: 1 });
      expect(payloads(test.received)).toEqual([null]);
    };
    vi.stubEnv('PUSH_PREVIEW_ENABLED', '1');
    await run();
    vi.stubEnv('PUSH_PREVIEW_ENABLED', 'true');
    await preview(false);
    await run();
    await preview(true);
    await savePushPreviewPolicy(asAdmin, true);
    expect([await getPushPreviewPolicy(asAgent), await getPushPreviewPolicy(asB)]).toEqual([true, false]);
    await run();
    await savePushPreviewPolicy(asAdmin, false);
    const test = pushService();
    await sendTestPush(asAgent, { fetch: test.fetch });
    expect(payloads(test.received)).toMatchObject([{ title: 'Test alert', link: '/notifications' }]);
  });

  it('gives the generic alert for a chat the member may not see any more', async () => {
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    const moved = await chat(A, admin, 'Hidden Person', ['secret'], agent);
    await alert(moved);
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [moved, other]);
    const first = pushService();
    await sendNotificationPushes(A, { fetch: first.fetch });
    expect(payloads(first.received)).toEqual([null]);

    const number = randomUUID();
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'x','connected')", [number, A, admin, `pn-${seed}`]);
    const onNumber = await chat(A, admin, 'Number Person', ['secret'], null, number);
    await alert(onNumber);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, agent]);
    const second = pushService();
    await sendNotificationPushes(A, { fetch: second.fetch });
    expect(payloads(second.received)).toEqual([null]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, agent, number]);
    await alert(onNumber);
    const third = pushService();
    await sendNotificationPushes(A, { fetch: third.fetch });
    expect(payloads(third.received)).toMatchObject([{ title: 'Number Person' }]);
  });

  it('sends at most five pushes, and settles every entry', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await chat(A, admin, `Person ${i}`, [`message ${i}`], agent));
    for (const [i, id] of ids.entries()) await alert(id, 'assigned_message', 60 - i);
    const { received, fetch } = pushService();
    expect(await sendNotificationPushes(A, { fetch })).toMatchObject({ claimed: 7, sent: 1 });
    expect(payloads(received)).toMatchObject([{ body: '3 new notifications', link: '/notifications', count: 3 },
      { title: 'Person 3' }, { title: 'Person 4' }, { title: 'Person 5' }, { title: 'Person 6' }]);
    expect(await outcomes()).toEqual(Array(7).fill('sent'));
  });

  it('shows only the event for other alerts, and nothing for one not about a chat', async () => {
    const id = await chat(A, admin, 'Asha', ['private words']);
    await alert(id, 'mention');
    await alert(null, 'template_rejected');
    const { received, fetch } = pushService();
    await sendNotificationPushes(A, { fetch });
    expect(payloads(received)).toEqual([null, expect.objectContaining({ title: 'Asha', body: 'Mentions' })]);
  });

  it('keeps holding alerts in quiet hours', async () => {
    const minute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    await q("UPDATE member_preferences SET quiet_enabled=true, quiet_start=$3, quiet_end=$4, quiet_time_zone='UTC' WHERE account_id=$1 AND user_id=$2",
      [A, agent, (minute + 1440 - 60) % 1440, (minute + 120) % 1440]);
    await alert(await chat(A, admin, 'Asha', ['Hello'], agent));
    const { received, fetch } = pushService();
    expect(await sendNotificationPushes(A, { fetch })).toMatchObject({ claimed: 0, held: 1 });
    expect(received).toEqual([]);
    expect((await q('SELECT sent_at, not_before FROM notification_push_queue WHERE account_id=$1', [A])).rows[0]).toMatchObject({ sent_at: null, not_before: expect.any(Date) });
  });

  it('never reads another workspace’s chat, and gives a removed member nothing', async () => {
    const foreign = await chat(B, ownerB, 'Foreign Person', ['foreign words'], ownerB);
    expect((await loadVisibleChats(A, admin, 'admin', [foreign])).size).toBe(0);
    expect((await loadVisibleChats(B, ownerB, 'owner', [foreign])).get(foreign)?.name).toBe('Foreign Person');
    // Even a queue row pointing at it stays generic.
    await alert(await chat(A, admin, 'Asha', ['Hello'], agent));
    await q('UPDATE notification_push_queue SET conversation_id=$2 WHERE account_id=$1', [A, foreign]);
    const { received, fetch } = pushService();
    await sendNotificationPushes(A, { fetch });
    expect(payloads(received)).toEqual([null]);

    await alert(await chat(A, admin, 'Asha', ['Hello'], agent));
    const removed = pushService();
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, agent]);
    try {
      await sendNotificationPushes(A, { fetch: removed.fetch });
      expect(payloads(removed.received).filter(Boolean)).toEqual([]);
    } finally {
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, agent]);
    }
  });

  it('never sends an alert twice after an unclear or failed answer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await alert(await chat(A, admin, 'Asha Secret', ['words nobody logs'], agent));
    expect(await sendNotificationPushes(A, { fetch: pushService(500).fetch })).toMatchObject({ claimed: 1, sent: 0 });
    expect(await outcomes()).toEqual(['failed']);
    const again = pushService();
    expect(await sendNotificationPushes(A, { fetch: again.fetch })).toMatchObject({ claimed: 0 });
    expect(again.received).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/Asha|words|fcm/);
  });

  it('drops a device that is gone and sends it nothing more in that run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await alert(await chat(A, admin, 'Asha', ['1'], agent));
    await alert(await chat(A, admin, 'Ravi', ['2'], agent));
    const { received, fetch } = pushService(410);
    await sendNotificationPushes(A, { fetch });
    expect(received).toHaveLength(1);
    expect((await q('SELECT count(*)::int AS n FROM push_subscriptions WHERE account_id=$1', [A])).rows[0].n).toBe(0);
    expect(await outcomes()).toEqual(['failed', 'failed']);
  });

  it('records the chat on the entry, and finds it through the notification for an older entry', async () => {
    const id = await chat(A, admin, 'Asha', ['Hello'], agent);
    await alert(id);
    expect((await q('SELECT conversation_id FROM notification_push_queue WHERE account_id=$1', [A])).rows).toEqual([{ conversation_id: id }]);
    await q('UPDATE notification_push_queue SET conversation_id=NULL WHERE account_id=$1', [A]);
    const { received, fetch } = pushService();
    await sendNotificationPushes(A, { fetch });
    expect(payloads(received)).toMatchObject([{ title: 'Asha', tag: `conv-${id}` }]);
  });

  it('lets a member change only their own choice, and only admins the workspace rule', async () => {
    await expect(withTenant(asAgent, (tx) => writePushPreview(tx, A, admin, true))).rejects.toThrow();
    await expect(withTenant(asAgent, (tx) => writePushPreview(tx, B, agent, true))).rejects.toThrow();
    await expect(savePushPreviewPolicy(asAgent, true)).rejects.toThrow();
    expect(await getPushPreviewPolicy(asAdmin)).toBe(false);
  });
});
