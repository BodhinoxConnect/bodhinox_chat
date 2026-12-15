import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { notifyAutomationFailed, notifyFlowFailed } from './failure-alerts';
import { sendNotificationPushes } from './push-delivery';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), C = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), mutedAdminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const ownerC = randomUUID(), adminC = randomUUID();
const users = [ownerA, adminA, mutedAdminA, agentA, ownerB, ownerC, adminC];
const STEP_ERROR = 'No WhatsApp address for +14155550100';
let owner: pg.Client;

async function flow(account = A, name = 'Welcome'): Promise<string> {
  return (await owner.query("INSERT INTO flows(account_id,user_id,name,status,trigger_type) VALUES($1,$2,$3,'active','manual') RETURNING id",
    [account, account === A ? ownerA : ownerB, name])).rows[0].id;
}
const rows = async (table: string, where: string, values: unknown[]) => (await owner.query(`SELECT * FROM ${table} WHERE ${where}`, values)).rows;
const alertsFor = (sourceId: string) => rows('notifications', "account_id=$1 AND type='flow_failed' AND dedupe_key LIKE $2 ORDER BY user_id", [A, `flow-failed:%:${sourceId}:%`]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('flow and automation failure alerts on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Alert test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Alerts A',$2),($3,'Alerts B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'admin'),($1,$5,'agent'),($6,$7,'owner') ON CONFLICT DO NOTHING`,
      [A, ownerA, adminA, mutedAdminA, agentA, B, ownerB]);
    // adminA keeps in-app but turned push off; mutedAdminA turned everything off; ownerA never chose (defaults).
    await owner.query(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES
      ($1,$2,'flow_failed',true,false,false),($1,$3,'flow_failed',false,false,false)`, [A, adminA, mutedAdminA]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B, C]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('alerts owners and admins once per flow per hour and counts the rest in the body', async () => {
    const f = await flow();
    await notifyFlowFailed({ accountId: A, flowId: f, reason: 'send_text_failed', handedOff: true });
    let alerts = await alertsFor(f);
    // Not the agent; not the admin who turned in-app off.
    expect(alerts.map((a) => a.user_id).sort()).toEqual([ownerA, adminA].sort());
    expect(alerts[0]).toMatchObject({ title: 'Flow "Welcome" failed', link: `/flows/${f}/runs` });
    expect(alerts[0].body).toBe('A step failed (send_text_failed). The chat was handed to your team and the bot is paused there.');
    // Push defaults on for a member with no stored choice; a stored push=false wins.
    const pushes = await rows('notification_push_queue', "account_id=$1 AND event='flow_failed' AND dedupe_key LIKE $2", [A, `%${f}%`]);
    expect(pushes.map((p) => p.user_id)).toEqual([ownerA]);

    for (let i = 0; i < 5; i += 1) await notifyFlowFailed({ accountId: A, flowId: f, reason: 'Free text: +1 415 555 0100', handedOff: true });
    alerts = await alertsFor(f);
    expect(alerts).toHaveLength(2);
    expect(alerts[0].body).toBe('6 runs of this flow failed in the last hour (latest: step_failed). Chats with a waiting customer were handed to your team.');
    expect(await rows('notification_push_queue', 'account_id=$1 AND dedupe_key LIKE $2', [A, `%${f}%`])).toHaveLength(1);
    expect(await rows('notification_email_queue', 'account_id=$1 AND dedupe_key LIKE $2', [A, `%${f}%`])).toHaveLength(0);
    expect((await rows('automation_failure_alerts', 'account_id=$1 AND source_id=$2', [A, f])).map((r) => r.failures)).toEqual([6]);
  });

  it('20 concurrent failures still make one alert per admin and count 20', async () => {
    const f = await flow();
    await Promise.all(Array.from({ length: 20 }, () => notifyFlowFailed({ accountId: A, flowId: f, reason: 'send_text_failed', handedOff: false })));
    expect(await alertsFor(f)).toHaveLength(2);
    expect((await rows('automation_failure_alerts', 'account_id=$1 AND source_id=$2', [A, f])).map((r) => r.failures)).toEqual([20]);
  });

  it('a different flow alerts separately, and a new hour alerts again', async () => {
    const f1 = await flow(A, 'One'), f2 = await flow(A, 'Two');
    // Failures in an earlier hour do not hold back this hour's alert.
    await owner.query("INSERT INTO automation_failure_alerts(account_id,source_kind,source_id,hour_start,failures) VALUES($1,'flow',$2,date_trunc('hour', now()) - interval '1 hour',3)", [A, f1]);
    await notifyFlowFailed({ accountId: A, flowId: f1, reason: 'x', handedOff: false });
    await notifyFlowFailed({ accountId: A, flowId: f2, reason: 'x', handedOff: false });
    expect(await alertsFor(f1)).toHaveLength(2);
    expect(await alertsFor(f2)).toHaveLength(2);
    expect((await alertsFor(f1))[0].body).toBe('A step failed (x). No customer was waiting on a reply, so no chat was handed over.');
    // The earlier hour's row is trimmed; only this hour's counter stays, and other flows keep theirs.
    expect((await rows('automation_failure_alerts', 'account_id=$1 AND source_id=$2', [A, f1])).map((r) => r.failures)).toEqual([1]);
    expect(await rows('automation_failure_alerts', 'account_id=$1 AND source_id=$2', [A, f2])).toHaveLength(1);
  });

  it('alerts for automations without the step error text', async () => {
    const automation = (await owner.query("INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active) VALUES($1,$2,'Follow up','new_message_received','{}',true) RETURNING id", [A, ownerA])).rows[0].id;
    for (let i = 0; i < 3; i += 1) await notifyAutomationFailed({ accountId: A, automationId: automation, name: 'Follow up' });
    const alerts = await alertsFor(automation);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({ title: 'Automation "Follow up" failed', link: `/automations/${automation}/logs` });
    expect(alerts[0].body).toBe('3 runs of this automation failed in the last hour. Open the automation log to see why.');
    expect(JSON.stringify(alerts)).not.toContain(STEP_ERROR);
  });

  it('keeps the counter worker-only and each workspace to itself', async () => {
    const asAdmin = { accountId: A, userId: ownerA, role: 'owner' as const };
    await expect(withTenant(asAdmin, (tx) => tx.$queryRaw`SELECT * FROM automation_failure_alerts`, getPrisma())).rejects.toThrow();
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO automation_failure_alerts(account_id,source_kind,source_id,hour_start)
      VALUES(${A}::uuid,'flow',${randomUUID()}::uuid,now())`, getPrisma())).rejects.toThrow();
    // The worker scoped to B sees none of A's counters, and B got no alert.
    const seen = await withTenant({ accountId: B, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT * FROM automation_failure_alerts`, getWorkerPrisma());
    expect(seen).toEqual([]);
    expect(await rows('notifications', 'account_id=$1', [B])).toEqual([]);
    // A flow of workspace B named in A's scope is not found: no alert, no counter.
    const fB = await flow(B, 'Other');
    await notifyFlowFailed({ accountId: A, flowId: fB, reason: 'x', handedOff: false });
    expect(await rows('automation_failure_alerts', 'source_id=$1', [fB])).toEqual([]);
  });

  it('flow_failed passes all four check constraints', async () => {
    for (const [table, column] of [['notification_preferences', 'event'], ['notification_email_queue', 'event'], ['notification_push_queue', 'event']]) {
      const check = await owner.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname=$1`, [`${table}_${column}_check`]);
      expect(check.rows[0].def).toContain('flow_failed');
    }
    const type = await owner.query("SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname='notifications_type_check'");
    expect(type.rows[0]).toMatchObject({ convalidated: true });
    expect(type.rows[0].def).toContain('flow_failed');
  });

  it('push for flow_failed is on at delivery for a member who never chose, and a stored push=false wins', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pub = publicKey.export({ format: 'jwk' });
    const saved = { pub: process.env.VAPID_PUBLIC_KEY, priv: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT };
    process.env.VAPID_PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x!, 'base64url'), Buffer.from(pub.y!, 'base64url')]).toString('base64url');
    process.env.VAPID_PRIVATE_KEY = privateKey.export({ format: 'jwk' }).d!;
    process.env.VAPID_SUBJECT = 'mailto:ops@example.invalid';
    try {
      await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Alerts C',$2)", [C, ownerC]);
      await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin')", [C, ownerC, adminC]);
      await owner.query("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'flow_failed',true,false,false)", [C, adminC]);
      const p256dh = Buffer.alloc(65, 4).toString('base64url'), auth = Buffer.alloc(16, 1).toString('base64url');
      for (const user of [ownerC, adminC])
        await owner.query('INSERT INTO push_subscriptions(account_id,user_id,endpoint,p256dh,auth) VALUES($1,$2,$3,$4,$5)',
          [C, user, `https://fcm.googleapis.com/fcm/send/${user}`, p256dh, auth]);
      // Entries queued before anyone chose: ownerC (no stored row) for flow_failed and for mention; adminC stored push=false.
      const queued = (await owner.query(`INSERT INTO notification_push_queue(account_id,user_id,event) VALUES
        ($1,$2,'flow_failed'),($1,$3,'flow_failed'),($1,$2,'mention') RETURNING id, user_id, event`, [C, ownerC, adminC])).rows;
      const calls: string[] = [];
      const result = await sendNotificationPushes(C, { fetch: async (url) => { calls.push(url); return { status: 201 }; } });
      expect(result).toMatchObject({ status: 'done', claimed: 3, sent: 1 });
      expect(calls).toEqual([`https://fcm.googleapis.com/fcm/send/${ownerC}`]);
      const outcomes = new Map((await rows('notification_push_queue', 'account_id=$1', [C])).map((r) => [r.id, r.outcome]));
      for (const q of queued)
        expect(outcomes.get(q.id)).toBe(q.user_id === ownerC && q.event === 'flow_failed' ? 'sent' : 'skipped');
    } finally {
      process.env.VAPID_PUBLIC_KEY = saved.pub; process.env.VAPID_PRIVATE_KEY = saved.priv; process.env.VAPID_SUBJECT = saved.subject;
      if (saved.pub === undefined) delete process.env.VAPID_PUBLIC_KEY;
      if (saved.priv === undefined) delete process.env.VAPID_PRIVATE_KEY;
      if (saved.subject === undefined) delete process.env.VAPID_SUBJECT;
    }
  });
});
