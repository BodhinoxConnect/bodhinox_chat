// The template approved alert (v1.3-b) on PostgreSQL: who hears about an approval, once, and where it links.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleTemplatesApproved } from './template-approved';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), mutedAdminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, mutedAdminA, agentA, ownerB];
let owner: pg.Client;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;

/** An approved template with this status history, one minute apart, the last event now. */
async function template(history: string[], oldDays = 0) {
  const name = `t_${randomUUID().slice(0, 8)}`;
  const [{ id }] = await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,body_text,status)
    VALUES($1,$2,$3,'en_US','Marketing','Hello',$4) RETURNING id::text`, [A, ownerA, name, history.at(-1)]);
  for (const [i, status] of history.entries()) await event(id, status, history.length - 1 - i + oldDays * 1440);
  return { id: id as string, name };
}
const event = (id: string, status: string, minutesAgo = 0) => q(`INSERT INTO template_status_events(account_id,template_id,status,source,created_at)
  VALUES($1,$2,$3,'webhook',now() - make_interval(mins => $4::int))`, [A, id, status, minutesAgo]);
const waiting = async (name: string, label = 'Diwali') => (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,template_variables,status,paused_at,pause_reason,awaiting_template_category)
  VALUES($1,$2,$3,$4,'en_US','{}','paused',now(),'awaiting_template','Marketing') RETURNING id::text`, [A, agentA, label, name]))[0].id as string;
const alerts = (templateId: string) => q(`SELECT user_id::text, title, body, link FROM notifications
  WHERE account_id=$1 AND type='template_approved' AND dedupe_key LIKE $2 ORDER BY created_at, user_id`, [A, `template-approved:${templateId}:%`]);

describe.skipIf(!ownerUrl || !workerUrl)('template approved alert on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Approval test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Approval A',$2),($3,'Approval B',$4)", [A, ownerA, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'admin'),($1,$5,'agent'),($6,$7,'owner')
      ON CONFLICT DO NOTHING`, [A, ownerA, adminA, mutedAdminA, agentA, B, ownerB]);
    await q("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'template_approved',false,false,false)", [A, mutedAdminA]);
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('tells owners and admins once per approval, with the Send now link', async () => {
    const t = await template(['PENDING', 'APPROVED']);
    await handleTemplatesApproved(A, [t.id]);
    await handleTemplatesApproved(A, [t.id]);
    const rows = await alerts(t.id);
    expect(rows.map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    expect(rows[0]).toMatchObject({ title: `Template "${t.name}" was approved`, body: 'It is ready to use. Open it to send a campaign now.', link: `/broadcasts/new?templateId=${t.id}` });
    // Rejected and approved again later: a new approval, a new alert.
    await q('UPDATE template_status_events SET created_at=created_at - interval \'1 hour\' WHERE template_id=$1', [t.id]);
    await event(t.id, 'REJECTED', 5);
    await event(t.id, 'APPROVED');
    await handleTemplatesApproved(A, [t.id]);
    expect(await alerts(t.id)).toHaveLength(4);
    expect(await q("SELECT 1 FROM notifications WHERE account_id=$1 AND type='template_approved'", [B])).toEqual([]);
  });

  it.each([[['APPROVED']], [['PENDING', 'APPROVED', 'PAUSED', 'APPROVED']]])('says nothing for %j (a first import, the end of a pause)', async (history) => {
    const t = await template(history);
    await handleTemplatesApproved(A, [t.id]);
    expect(await alerts(t.id)).toEqual([]);
  });

  it('links to the started campaign and tells its creator too', async () => {
    const t = await template(['PENDING', 'APPROVED']);
    const id = await waiting(t.name);
    await handleTemplatesApproved(A, [t.id]);
    const rows = await alerts(t.id);
    expect(rows.map((r) => r.user_id).sort()).toEqual([ownerA, adminA, agentA].sort());
    expect(rows[0]).toMatchObject({ body: 'Campaign "Diwali" was waiting for it and is sending now.', link: `/broadcasts/${id}` });
  });

  it('counts several campaigns and names the ones Meta changed', async () => {
    const t = await template(['PENDING', 'APPROVED']);
    await waiting(t.name); await waiting(t.name);
    const changed = await waiting(t.name);
    await q("UPDATE broadcasts SET awaiting_template_category='Utility' WHERE id=$1", [changed]);
    await handleTemplatesApproved(A, [t.id]);
    expect((await alerts(t.id))[0].body).toBe('2 campaigns were waiting for it and are sending now. 1 could not be sent because the template changed during review or the offer has ended; duplicate it to send.');
  });

  it('tells again when a campaign that was on hold starts, and not a third time', async () => {
    const t = await template(['PENDING', 'APPROVED']);
    const id = await waiting(t.name);
    const [{ id: number }] = await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status)
      VALUES($1,$2,$3,'81','x','disconnected') RETURNING id::text`, [A, ownerA, `7${Date.now()}`]);
    await q('UPDATE broadcasts SET whatsapp_config_id=$2 WHERE id=$1', [id, number]);
    await handleTemplatesApproved(A, [t.id]);
    await handleTemplatesApproved(A, [t.id], { recentOnly: true });
    const held = await alerts(t.id);
    expect(held).toHaveLength(3);
    expect(held[0]).toMatchObject({ body: '1 is on hold; open Campaigns to start it.', link: '/broadcasts' });
    await q("UPDATE whatsapp_config SET status='connected' WHERE id=$1", [number]);
    await handleTemplatesApproved(A, [t.id], { recentOnly: true });
    await handleTemplatesApproved(A, [t.id], { recentOnly: true });
    expect((await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status).toBe('sending');
    const all = await alerts(t.id);
    expect(all).toHaveLength(6);
    expect(all.filter((r) => r.link === `/broadcasts/${id}`)).toHaveLength(3);
  });

  it('a sync after the alert about a started or refused campaign adds no general one', async () => {
    for (const category of ['Marketing', 'Utility']) {
      const t = await template(['PENDING', 'APPROVED']);
      const id = await waiting(t.name);
      await q('UPDATE broadcasts SET awaiting_template_category=$2 WHERE id=$1', [id, category]);
      await handleTemplatesApproved(A, [t.id]);
      await handleTemplatesApproved(A, [t.id], { recentOnly: true });
      expect(await alerts(t.id)).toHaveLength(3);
    }
  });

  it('a quality change on a template approved long ago is not an approval', async () => {
    const t = await template(['PENDING', 'APPROVED'], 3);
    await event(t.id, 'APPROVED');
    await handleTemplatesApproved(A, [t.id], { recentOnly: true });
    await handleTemplatesApproved(A, [t.id]);
    expect(await alerts(t.id)).toEqual([]);
  });

  it('a sync alerts about a recent approval, skips an old one, and still starts an old one a campaign waits for', async () => {
    const recent = await template(['PENDING', 'APPROVED']), old = await template(['PENDING', 'APPROVED'], 3), awaited = await template(['PENDING', 'APPROVED'], 3);
    const id = await waiting(awaited.name);
    await handleTemplatesApproved(A, [recent.id, old.id, awaited.id], { recentOnly: true });
    expect(await alerts(recent.id)).toHaveLength(2);
    expect(await alerts(old.id)).toEqual([]);
    expect(await alerts(awaited.id)).toHaveLength(3);
    expect((await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status).toBe('sending');
  });
});
