// Campaigns that send when Meta approves their template (v1.3-b) on PostgreSQL: stored paused with no job,
// started exactly once on approval, only for their own workspace, and held or refused when they may not send.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleTemplatesApproved } from '@/lib/notifications/template-approved';
import { encrypt } from '@/lib/whatsapp/encryption';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import type { SenderConfigRow } from '@/lib/whatsapp/sender-config';
import { handleTemplateWebhookChange } from '@/lib/whatsapp/template-webhook';
import { syncTemplatesFromMeta } from '@/lib/whatsapp/template-sync';
import { releaseAwaitingCampaignNow, releaseAwaitingCampaigns } from './awaiting-template';
import { createCampaign } from './create-campaign';
import { cancelRemainingBroadcast, unpauseBroadcast } from './pause';
import { broadcastDispatchable, claimBroadcastStart } from './schedule';
import { appOrigin } from './tracking';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID(), numberA = randomUUID(), numberB = randomUUID();
const a = { accountId: A, userId: userA, role: 'owner' } satisfies TenantContext;
const b = { accountId: B, userId: userB, role: 'owner' } satisfies TenantContext;
const MEDIA = 'https://example.invalid/offer.png';
let owner: pg.Client;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;

async function template(account = A, status = 'PENDING', name = `t_${randomUUID().slice(0, 8)}`, extra: { body?: string; image?: boolean } = {}) {
  const [row] = await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,body_text,status,header_type,header_media_url)
    VALUES($1,$2,$3,'en_US','Marketing',$4,$5,$6,$7) RETURNING id::text`,
    [account, account === A ? userA : userB, name, extra.body ?? 'Hi {{1}}', status, extra.image ? 'image' : null, extra.image ? MEDIA : null]);
  return { id: row.id as string, name };
}
const input = (templateId: string, extra: Record<string, unknown> = {}) => ({
  name: 'Waiting campaign', templateId, audience: { type: 'all' as const },
  variables: { '1': { type: 'field' as const, value: 'name' as const } }, whenApproved: true, ...extra,
});
const waiting = async (templateId: string, scope: TenantContext = a) => (await createCampaign(scope, input(templateId))).id;
const setStatus = (id: string, status: string) => q('UPDATE message_templates SET status=$2 WHERE id=$1', [id, status]);
const campaign = async (id: string) => (await q(`SELECT status, paused_at, pause_reason, awaiting_template_category, awaiting_header_media_url, awaiting_header_type, total_recipients
  FROM broadcasts WHERE id=$1`, [id]))[0];
const jobs = (id: string) => q("SELECT type, tenant_id::text, payload, dedupe_key, status FROM jobs WHERE payload->>'broadcastId'=$1", [id]);
const audits = (id: string) => q('SELECT action, user_id::text, metadata FROM audit_logs WHERE resource_id=$1 ORDER BY created_at, action', [id]);
const release = (templateId: string, account = A) =>
  withTenant({ accountId: account, role: 'owner' }, (tx) => releaseAwaitingCampaigns(tx, account, templateId), getWorkerPrisma());

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('campaigns waiting for template approval on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Awaiting test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Awaiting A',$2),($3,'Awaiting B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner') ON CONFLICT DO NOTHING", [A, userA, B, userB]);
    for (const [id, account, user] of [[numberA, A, userA], [numberB, B, userB]])
      await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
        VALUES($1,$2,$3,$4,$5,$6,'connected',true)`, [id, account, user, `9${Date.now()}${account === A ? 1 : 2}`, `8${Date.now()}${account === A ? 1 : 2}`, encrypt('test-only-token')]);
    for (const [account, user, n] of [[A, userA, 1], [A, userA, 2], [B, userB, 3]])
      await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)", [account, user, `Contact ${n}`, `1415555020${n}`]);
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  describe('creation', () => {
    it('stores a paused campaign with frozen recipients, its snapshot and an audit row, and queues nothing', async () => {
      const t = await template(A, 'PENDING', undefined, { image: true });
      const id = await waiting(t.id);
      expect(await campaign(id)).toEqual({
        status: 'paused', paused_at: expect.any(Date), pause_reason: 'awaiting_template', awaiting_template_category: 'Marketing',
        awaiting_header_media_url: null, awaiting_header_type: 'image', total_recipients: 2,
      });
      expect(await q('SELECT status, template_params FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY template_params::text', [id]))
        .toEqual([{ status: 'pending', template_params: ['Contact 1'] }, { status: 'pending', template_params: ['Contact 2'] }]);
      expect(await jobs(id)).toEqual([]);
      expect(await audits(id)).toEqual([{ action: 'campaigns.awaiting_template', user_id: userA, metadata: { broadcast_id: id, template_id: t.id } }]);
      // No dispatch path may start it.
      expect(await broadcastDispatchable(A, id)).toBe(false);
      expect(await claimBroadcastStart(A, id)).toBe(false);
      for (const reason of ['template_changed', 'awaiting_template']) {
        await q('UPDATE broadcasts SET pause_reason=$2 WHERE id=$1', [id, reason]);
        expect(await unpauseBroadcast(a, id)).toBe(false);
        expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: reason });
      }
    });

    it('refuses a schedule, and needs the explicit whenApproved', async () => {
      const t = await template();
      await expect(createCampaign(a, input(t.id, { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }))).rejects.toThrow(/cannot also be scheduled/);
      await expect(createCampaign(a, input(t.id, { whenApproved: undefined }))).rejects.toThrow('Choose an approved template');
      await setStatus(t.id, 'REJECTED');
      await expect(createCampaign(a, input(t.id))).rejects.toThrow(/rejected in Meta/);
    });

    it('sends at once when the template was approved meanwhile', async () => {
      const id = await waiting((await template(A, 'APPROVED')).id);
      expect(await campaign(id)).toMatchObject({ status: 'sending', paused_at: null, pause_reason: null, awaiting_template_category: null });
      expect(await jobs(id)).toHaveLength(1);
    });
  });

  it('switch off: a template in review is refused and an approval does nothing', async () => {
    const t = await template();
    const id = await waiting(t.id);
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', '');
    const before = (await q('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [A]))[0].n;
    await expect(createCampaign(a, input(t.id))).rejects.toThrow('Choose an approved template');
    expect((await q('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [A]))[0].n).toBe(before);
    await setStatus(t.id, 'APPROVED');
    await handleTemplatesApproved(A, [t.id]);
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'awaiting_template' });
    expect(await jobs(id)).toEqual([]);
    expect(await q("SELECT 1 FROM notifications WHERE account_id=$1 AND type='template_approved' AND dedupe_key LIKE $2", [A, `%${t.id}%`])).toEqual([]);
    // Resume still works, through the release.
    expect((await releaseAwaitingCampaignNow(a, id)).outcome.released).toHaveLength(1);
    expect(await jobs(id)).toHaveLength(1);
  });

  it('starts on approval with one job carrying the header media, and records it', async () => {
    const t = await template(A, 'PENDING', undefined, { image: true });
    const id = await waiting(t.id);
    // Still in review, then rejected: nothing moves.
    expect((await release(t.id)).released).toEqual([]);
    await setStatus(t.id, 'REJECTED');
    expect(await release(t.id)).toEqual({ released: [], refused: [], held: [], holdReason: null });
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'awaiting_template' });
    expect(await jobs(id)).toEqual([]);
    // Approved after a resubmission.
    await setStatus(t.id, 'APPROVED');
    expect((await release(t.id)).released).toEqual([{ id, name: 'Waiting campaign', userId: userA }]);
    expect(await campaign(id)).toEqual({ status: 'sending', paused_at: null, pause_reason: null, awaiting_template_category: null, awaiting_header_media_url: null, awaiting_header_type: null, total_recipients: 2 });
    expect(await jobs(id)).toEqual([{ type: 'broadcast.dispatch', tenant_id: A, payload: { broadcastId: id, scope: 'pending', headerMediaUrl: MEDIA }, dedupe_key: `broadcast:${id}:initial`, status: 'pending' }]);
    expect((await audits(id)).filter((r) => r.action === 'campaigns.released_on_approval')).toEqual([
      { action: 'campaigns.released_on_approval', user_id: null, metadata: { broadcast_id: id, template_id: t.id } }]);
    expect(await broadcastDispatchable(A, id)).toBe(true);
  });

  it('starts exactly once when two approvals race, and again finds nothing', async () => {
    const t = await template();
    const id = await waiting(t.id);
    await setStatus(t.id, 'APPROVED');
    const outcomes = await Promise.all([release(t.id), release(t.id)]);
    expect(outcomes.flatMap((o) => o.released)).toHaveLength(1);
    expect(await jobs(id)).toHaveLength(1);
    expect((await release(t.id)).released).toEqual([]);
    expect(await jobs(id)).toHaveLength(1);
  });

  it('does not start a cancelled campaign', async () => {
    const t = await template();
    const id = await waiting(t.id);
    expect(await cancelRemainingBroadcast(a, id)).toMatchObject({ cancelled: 2 });
    await setStatus(t.id, 'APPROVED');
    expect((await release(t.id)).released).toEqual([]);
    expect(await jobs(id)).toEqual([]);
  });

  it('never touches another workspace with a template of the same name', async () => {
    const tA = await template(), tB = await template(B, 'PENDING', tA.name);
    const idA = await waiting(tA.id), idB = await waiting(tB.id, b);
    await setStatus(tA.id, 'APPROVED');
    await setStatus(tB.id, 'APPROVED');
    await handleTemplatesApproved(A, [tA.id, tB.id]);
    expect(await campaign(idA)).toMatchObject({ status: 'sending' });
    expect(await campaign(idB)).toMatchObject({ status: 'paused', pause_reason: 'awaiting_template' });
    expect(await jobs(idB)).toEqual([]);
    expect(await q("SELECT 1 FROM notifications WHERE account_id=$1 AND type='template_approved'", [B])).toEqual([]);
    expect(await releaseAwaitingCampaignNow(a, idB)).toEqual({ outcome: { released: [], refused: [], held: [], holdReason: null }, templateStatus: null });
    expect(await campaign(idB)).toMatchObject({ status: 'paused' });
  });

  it('holds while suspended, closing, without campaigns on the plan or with its number disconnected, then starts', async () => {
    const t = await template();
    const id = await waiting(t.id);
    await setStatus(t.id, 'APPROVED');
    const free = `INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='free'`;
    const holds: [string, string[], string][] = [
      ['workspace_held', [free, "UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1"], 'DELETE FROM account_subscriptions WHERE account_id=$1'],
      ['plan', [free], 'DELETE FROM account_subscriptions WHERE account_id=$1'],
      ['workspace_held', ["INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')"], 'DELETE FROM account_lifecycle WHERE account_id=$1'],
      ['number', ["UPDATE whatsapp_config SET status='disconnected' WHERE account_id=$1"], "UPDATE whatsapp_config SET status='connected' WHERE account_id=$1"],
    ];
    // A campaign that carries its own number (a workspace default is stored as none).
    await q('UPDATE broadcasts SET whatsapp_config_id=$2 WHERE id=$1', [id, numberA]);
    for (const [reason, apply, lift] of holds) {
      for (const sql of apply) await q(sql, [A]);
      const outcome = await release(t.id);
      await q(lift, [A]);
      expect(outcome).toMatchObject({ released: [], refused: [], held: [{ id }], holdReason: reason });
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'awaiting_template' });
      expect(await jobs(id)).toEqual([]);
    }
    expect((await releaseAwaitingCampaignNow(a, id)).outcome.released).toHaveLength(1);
    expect((await audits(id)).at(-1)).toMatchObject({ action: 'campaigns.released_on_approval', user_id: userA });
  });

  it.each([['category', "category='Utility'"], ['variables', "body_text='Hi {{1}} {{2}}'"]])('refuses for good when Meta changed the %s in review', async (_what, change) => {
    const t = await template();
    const id = await waiting(t.id);
    await q(`UPDATE message_templates SET status='APPROVED', ${change} WHERE id=$1`, [t.id]);
    expect(await release(t.id)).toMatchObject({ released: [], refused: [{ id }], held: [] });
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'template_changed' });
    expect(await jobs(id)).toEqual([]);
    expect((await audits(id)).at(-1)).toMatchObject({ action: 'campaigns.release_refused', metadata: { broadcast_id: id, reason: 'template_changed' } });
    expect(await release(t.id)).toEqual({ released: [], refused: [], held: [], holdReason: null });
  });

  it.each([
    ['gained a media header', "UPDATE message_templates SET header_type='image' WHERE id=$1"],
    ['gained a tracked link', `UPDATE message_templates SET buttons='[{"type":"URL","text":"Open","url":"${appOrigin()}/r/{{1}}"}]' WHERE id=$1`],
    ['had a tracked link and lost it', "UPDATE broadcasts SET tracked_url='https://example.invalid/' WHERE template_name=(SELECT name FROM message_templates WHERE id=$1)"],
    ['has an offer that ended', `UPDATE broadcasts SET template_variables=template_variables || '{"${CAMPAIGN_SEND_EXTRAS_KEY}":{"offerExpirationTimeMs":1000}}' WHERE template_name=(SELECT name FROM message_templates WHERE id=$1)`],
  ])('refuses a campaign whose resubmitted template %s', async (_what, change) => {
    const t = await template();
    const id = await waiting(t.id);
    await q(change, [t.id]);
    await setStatus(t.id, 'APPROVED');
    expect(await release(t.id)).toMatchObject({ released: [], refused: [{ id }], held: [] });
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'template_changed' });
    expect(await jobs(id)).toEqual([]);
  });

  it.each([
    ['the approved template’s new image when the wizard only copied the old one', MEDIA, 'https://example.invalid/fixed.png'],
    ['the link the member chose, whatever the template has now', 'https://example.invalid/mine.png', 'https://example.invalid/mine.png'],
  ])('sends %s', async (_what, headerMediaUrl, sent) => {
    const t = await template(A, 'PENDING', undefined, { image: true });
    const { id } = await createCampaign(a, input(t.id, { headerMediaUrl }));
    await q("UPDATE message_templates SET status='APPROVED', header_media_url='https://example.invalid/fixed.png' WHERE id=$1", [t.id]);
    expect((await release(t.id)).released).toHaveLength(1);
    expect((await jobs(id))[0].payload).toEqual({ broadcastId: id, scope: 'pending', headerMediaUrl: sent });
    expect(await q('SELECT header_media_url FROM broadcasts WHERE id=$1', [id]), 'kept for Resume').toEqual([{ header_media_url: sent }]);
  });

  it('refuses a campaign whose template came back with another header type, also with a chosen link', async () => {
    const t = await template(A, 'PENDING', undefined, { image: true });
    const own = await waiting(t.id);
    const { id: chosen } = await createCampaign(a, input(t.id, { headerMediaUrl: 'https://example.invalid/mine.png' }));
    await q("UPDATE message_templates SET status='APPROVED', header_type='video', header_media_url='https://example.invalid/clip.mp4' WHERE id=$1", [t.id]);
    expect((await release(t.id)).refused.map((c) => c.id).sort()).toEqual([own, chosen].sort());
    for (const id of [own, chosen]) {
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'template_changed' });
      expect(await jobs(id)).toEqual([]);
    }
  });

  it('the approval webhook stores the category Meta chose before it decides about a waiting campaign', async () => {
    const approve = async (message_template_category: string) => {
      const t = await template();
      const metaId = String(Date.now()) + Math.floor(Math.random() * 1e6);
      await q("UPDATE message_templates SET category='Utility', meta_template_id=$2 WHERE id=$1", [t.id, metaId]);
      const id = await waiting(t.id);
      await handleTemplateWebhookChange({ field: 'message_template_status_update',
        value: { event: 'APPROVED', message_template_id: metaId, message_template_name: t.name, message_template_language: 'en_US', message_template_category } },
        createAdminClient({ accountId: A, role: 'owner' }));
      return { id, stored: (await q('SELECT status, category FROM message_templates WHERE id=$1', [t.id]))[0] };
    };
    const moved = await approve('MARKETING');
    expect(moved.stored).toEqual({ status: 'APPROVED', category: 'Marketing' });
    expect(await campaign(moved.id)).toMatchObject({ status: 'paused', pause_reason: 'template_changed' });
    expect(await jobs(moved.id)).toEqual([]);
    const kept = await approve('UTILITY');
    expect(kept.stored).toEqual({ status: 'APPROVED', category: 'Utility' });
    expect(await campaign(kept.id)).toMatchObject({ status: 'sending' });
    expect(await jobs(kept.id)).toHaveLength(1);
  });

  it('the sync releases what a missed webhook left waiting, only with the switch on', async () => {
    const t = await template();
    const id = await waiting(t.id);
    const numbers = (await q('SELECT * FROM whatsapp_config WHERE id=$1', [numberA])) as SenderConfigRow[];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ id: '777001', name: t.name, language: 'en_US', status: 'APPROVED', category: 'MARKETING',
      components: [{ type: 'BODY', text: 'Hi {{1}}' }] }] })));
    const sync = () => syncTemplatesFromMeta({ db: createAdminClient({ accountId: A, role: 'owner' }), accountId: A, userId: userA, wabaNumbers: numbers,
      events: { context: { accountId: A, role: 'owner' }, worker: true } });
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'false');
    expect(await sync()).toMatchObject({ total: 1, errors: [] });
    expect(await campaign(id)).toMatchObject({ status: 'paused' });
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    await sync();
    await sync();
    expect(await campaign(id)).toMatchObject({ status: 'sending' });
    expect(await jobs(id)).toHaveLength(1);
  });

  it('the checks accept every pause reason and refuse an unknown one or an oversized media link', async () => {
    const id = await waiting((await template()).id);
    for (const reason of ['spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid', 'template_changed', 'awaiting_template'])
      await q('UPDATE broadcasts SET pause_reason=$2 WHERE id=$1', [id, reason]);
    await expect(q("UPDATE broadcasts SET pause_reason='other' WHERE id=$1", [id])).rejects.toThrow(/broadcasts_pause_reason_check/);
    await expect(q("UPDATE broadcasts SET awaiting_header_media_url=repeat('x',2049) WHERE id=$1", [id])).rejects.toThrow(/broadcasts_awaiting_header_media_url_check/);
  });
});
