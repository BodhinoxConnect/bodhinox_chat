// v1.3-p on PostgreSQL: the campaign failure tag (status path, send pass, its job, tenancy and RLS) and the combined report.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccountRole } from '@/lib/auth/roles';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { deliverBroadcast, type BroadcastPlan } from '@/lib/whatsapp/broadcast-core';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { combinedReport, type CombinedScope } from './combined-report';
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume';
import { applyFailedTag, clearFailedTag, handleFailedTagJob, handleFailedTagSyncJob } from './failed-tags';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { reconcileBroadcastRecipients } from './reconcile';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), limited = randomUUID(), granted = randomUUID(), ownerB = randomUUID();
const n1 = randomUUID();
const seed = `${Date.now()}`.slice(-7);
let db: pg.Client;
let phones = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId = A) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const apply = (ids: string[], accountId = A) => worker((tx) => applyFailedTag(tx, accountId, ids), accountId);
/** The recipients' messages are delivered: what the status path writes before it clears the tag. */
const clear = async (ids: string[]) => {
  await q("UPDATE broadcast_recipients SET status='delivered' WHERE id=ANY($1::uuid[])", [ids]);
  return worker((tx) => clearFailedTag(tx, A, ids));
};
const syncJobs = (recipientId: string) => q("SELECT payload FROM jobs WHERE type='campaign.failed_tag_sync' AND payload->'recipientIds' ? $1", [recipientId]);

async function contact(account = A): Promise<string> {
  const user = account === A ? owner : ownerB;
  return (await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [account, user, 'C', `9177${seed}${++phones}`]))[0].id;
}
async function tag(account = A): Promise<string> {
  return (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id', [account, account === A ? owner : ownerB, `T ${randomUUID()}`]))[0].id;
}
async function campaign(tagId: string | null, over: { account?: string; invalidOnly?: boolean; template?: string; language?: string; channel?: string; status?: string; number?: string | null } = {}): Promise<string> {
  const account = over.account ?? A;
  return (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,channel,whatsapp_config_id,failed_tag_id,failed_tag_invalid_only)
    VALUES($1,$2,'C',$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [account, account === A ? owner : ownerB, over.template ?? 'promo', over.language ?? 'en_US',
    over.status ?? 'sending', over.channel ?? 'whatsapp', over.number === undefined ? (account === A ? n1 : null) : over.number, tagId, over.invalidOnly ?? false]))[0].id;
}
async function recipient(broadcastId: string, contactId: string | null, over: { status?: string; code?: number | null; wamid?: string | null; uncertain?: boolean; account?: string } = {}): Promise<string> {
  return (await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,error_code,whatsapp_message_id,outcome_uncertain_at)
    VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN now() END) RETURNING id`,
  [over.account ?? A, broadcastId, contactId, over.status ?? 'failed', over.code === undefined ? 131026 : over.code, over.wamid ?? null, over.uncertain ?? false]))[0].id;
}
const tagged = async (contactId: string, tagId: string) =>
  (await q('SELECT id FROM contact_tags WHERE contact_id=$1 AND tag_id=$2', [contactId, tagId])).map((r) => r.id as string);
const owned = async (broadcastId: string) => (await q('SELECT contact_tag_id AS id FROM broadcast_failed_tags WHERE broadcast_id=$1', [broadcastId])).map((r) => r.id as string);
const jobsFor = async (contactTagId: string) => q("SELECT payload FROM jobs WHERE type='campaign.failed_tag' AND dedupe_key=$1", [`campaign-failed-tag:${contactTagId}`]);
async function automation(trigger: 'tag_added' | 'tag_removed', tagId: string): Promise<string> {
  const id = (await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active)
    VALUES($1,$2,'on tag',$3,$4,true) RETURNING id`, [A, owner, trigger, { tag_id: tagId }]))[0].id;
  await q(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'update_contact_field',$3,0)`,
    [A, id, { field: 'company', value: 'ran' }]);
  return id;
}
const runs = async (automationId: string) => (await q('SELECT count(*)::int AS n FROM automation_logs WHERE automation_id=$1', [automationId]))[0].n as number;
const status = (id: string, value: string, code?: number) => applyProviderStatus(A, {
  id, status: value, timestamp: String(Math.floor(Date.now() / 1000)), ...(code ? { errors: [{ code, title: 'refused' }] } : {}),
});

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('campaign failure tag on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Failed tags', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, limited, granted, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Failed tags A',$2),($3,'Failed tags B',$4)", [A, owner, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')", [A, owner, limited, granted, B, ownerB]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,is_default) VALUES($1,$2,$3,$4,$5,true)", [n1, A, owner, `73${seed}`, encrypt('test-only-token')]);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2),($1,$3)', [A, limited, granted]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, granted, n1]);
  });
  beforeEach(() => { vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, limited, granted, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('tags once: one tag, one ownership row and one job, however often it runs and for repeated rows of one contact', async () => {
    const t = await tag(), c = await contact(), b = await campaign(t);
    const ids = [await recipient(b, c), await recipient(b, c)];
    expect(await apply(ids)).toBe(1);
    expect(await apply(ids)).toBe(0);
    const [id, ...rest] = await tagged(c, t);
    expect(rest).toEqual([]);
    expect(await owned(b)).toEqual([id]);
    expect(await jobsFor(id)).toEqual([{ payload: { accountId: A, contactTagId: id } }]);
  });

  it('leaves a tag the contact already had, on failure and on a later delivery', async () => {
    const t = await tag(), c = await contact(), b = await campaign(t), r = await recipient(b, c);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, c, t]);
    const [id] = await tagged(c, t);
    expect(await apply([r])).toBe(0);
    expect(await owned(b)).toEqual([]);
    expect(await jobsFor(id)).toEqual([]);
    expect(await clear([r])).toBe(0);
    expect(await tagged(c, t)).toEqual([id]);
  });

  it('removes its own tag on a later delivery and queues tag_removed', async () => {
    const t = await tag(), c = await contact(), b = await campaign(t), r = await recipient(b, c);
    const listener = await automation('tag_removed', t);
    await apply([r]);
    expect(await clear([r])).toBe(1);
    expect(await tagged(c, t)).toEqual([]);
    expect(await owned(b)).toEqual([]);
    expect(await q("SELECT payload->>'contactId' AS c FROM jobs WHERE type='automation.trigger' AND payload->>'automationId'=$1", [listener])).toEqual([{ c }]);
  });

  it('keeps a tag that was removed and added again by hand, and one another campaign owns', async () => {
    const t = await tag(), c = await contact(), first = await campaign(t), second = await campaign(t);
    const r1 = await recipient(first, c), r2 = await recipient(second, c);
    await apply([r1]);
    await apply([r2]);
    expect(await clear([r2])).toBe(0);
    expect(await tagged(c, t)).toHaveLength(1);
    await q('DELETE FROM contact_tags WHERE contact_id=$1', [c]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, c, t]);
    expect(await clear([r1])).toBe(0);
    expect(await tagged(c, t)).toHaveLength(1);
  });

  it('keeps a shared tag while another campaign still has a failure, and lets that campaign remove it', async () => {
    const t = await tag(), c = await contact(), first = await campaign(t), second = await campaign(t);
    const r1 = await recipient(first, c), r2 = await recipient(second, c);
    await apply([r1]);
    await apply([r2]);
    const ids = await tagged(c, t);
    expect(await clear([r1])).toBe(0);
    expect(await tagged(c, t)).toEqual(ids);
    expect(await owned(first)).toEqual([]);
    expect(await owned(second)).toEqual(ids);
    expect(await clear([r2])).toBe(1);
    expect(await tagged(c, t)).toEqual([]);
  });

  it('does not keep a shared tag for a failure that would not be tagged, or is not final', async () => {
    const t = await tag(), c = await contact(), first = await campaign(t), r1 = await recipient(first, c);
    await recipient(await campaign(t, { invalidOnly: true }), c, { code: 131049 });
    await recipient(await campaign(t), c, { uncertain: true });
    await recipient(await campaign(await tag()), c);
    await apply([r1]);
    expect(await clear([r1])).toBe(1);
  });

  it('removes a shared tag when both campaigns deliver at the same time', async () => {
    const t = await tag(), c = await contact(), wamid = `wamid.both-${randomUUID()}`;
    const r1 = await recipient(await campaign(t), c, { wamid: `${wamid}-1` }), r2 = await recipient(await campaign(t), c, { wamid: `${wamid}-2` });
    await apply([r1, r2]);
    await q("UPDATE broadcast_recipients SET status='sent' WHERE id=ANY($1::uuid[])", [[r1, r2]]);
    await Promise.all([status(`${wamid}-1`, 'delivered'), status(`${wamid}-2`, 'delivered')]);
    expect(await tagged(c, t)).toEqual([]);
  });

  it.each([['on', 'true'], ['off', '']])('recipients skipped by a pass (opted out, blocked, no number), switch %s: failed as before, tagged only while on', async (_name, value) => {
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', value);
    const t = await tag(), b = await campaign(t), people = [await contact(), await contact(), await contact()];
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [people[0]]);
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [people[1]]);
    await q("UPDATE contacts SET phone=$2 WHERE id=$1", [people[2], value ? '12' : '13']);
    for (const p of people) await recipient(b, p, { status: 'pending', code: null });
    await expect(planBroadcastResume(createAdminClient({ accountId: A, role: 'owner' }), A, b, 'pending')).rejects.toThrow('no recipients left to send');
    expect(await q('SELECT status,error_message FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY array_position($2::uuid[], contact_id)', [b, people])).toEqual([
      { status: 'failed', error_message: 'Contact opted out' },
      { status: 'failed', error_message: 'Contact is blocked' },
      { status: 'failed', error_message: 'No valid phone number or WhatsApp user ID on contact' },
    ]);
    for (const p of people) expect(await tagged(p, t)).toHaveLength(value ? 1 : 0);
  });

  it('tags a recipient staff mark not sent, through a job; nothing with the switch off or for another workspace', async () => {
    const t = await tag(), b = await campaign(t);
    const reconcile = (id: string) => withTenant({ accountId: A, userId: owner, role: 'owner' },
      (tx) => reconcileBroadcastRecipients(tx, { accountId: A, userId: owner, broadcastId: b, recipientIds: [id], resolution: 'not_sent' }));
    const c = await contact(), r = await recipient(b, c, { uncertain: true, code: null });
    expect(await reconcile(r)).toEqual({ resolved: 1 });
    const [job, ...rest] = await syncJobs(r);
    expect(rest).toEqual([]);
    await expect(handleFailedTagSyncJob(B, job.payload)).rejects.toThrow('Invalid campaign failed tag sync job');
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', '');
    await handleFailedTagSyncJob(A, job.payload);
    expect(await tagged(c, t)).toEqual([]);
    const off = await recipient(b, await contact(), { uncertain: true, code: null });
    await reconcile(off);
    expect(await syncJobs(off)).toEqual([]);
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
    await handleFailedTagSyncJob(A, job.payload);
    expect(await owned(b)).toEqual(await tagged(c, t));
    expect(await tagged(c, t)).toHaveLength(1);
    // The same job run late, after a delivered retry, adds nothing back.
    await clear([r]);
    await handleFailedTagSyncJob(A, job.payload);
    expect(await tagged(c, t)).toEqual([]);
  });

  it('removes the tag when staff mark an unclear retry as sent, unless another campaign still has a failure', async () => {
    const reconcile = (b: string, id: string) => withTenant({ accountId: A, userId: owner, role: 'owner' },
      (tx) => reconcileBroadcastRecipients(tx, { accountId: A, userId: owner, broadcastId: b, recipientIds: [id], resolution: 'sent' }));
    const failedThenUnclear = async (b: string, c: string) => {
      const r = await recipient(b, c);
      await apply([r]);
      await db.query('UPDATE broadcast_recipients SET outcome_uncertain_at=now() WHERE id=$1', [r]);
      return r;
    };
    const t = await tag(), first = await campaign(t), second = await campaign(t);
    const alone = await contact(), shared = await contact();
    const r1 = await failedThenUnclear(first, alone), r2 = await failedThenUnclear(first, shared);
    await recipient(second, shared);
    for (const r of [r1, r2]) {
      expect(await reconcile(first, r)).toEqual({ resolved: 1 });
      const [job] = await syncJobs(r);
      await handleFailedTagSyncJob(A, job.payload);
    }
    expect(await tagged(alone, t)).toEqual([]);
    expect(await tagged(shared, t)).toHaveLength(1);
    expect(await owned(second)).toEqual(await tagged(shared, t));
    expect(await owned(first)).toEqual([]);
    // Accepted by Meta only, not confirmed by staff: the tag waits for a delivery.
    const accepted = await contact(), r3 = await recipient(first, accepted);
    await apply([r3]);
    await db.query("UPDATE broadcast_recipients SET status='sent' WHERE id=$1", [r3]);
    await worker((tx) => clearFailedTag(tx, A, [r3]));
    expect(await tagged(accepted, t)).toHaveLength(1);
  });

  it('removes the tag when the reply was handled before the delivered status', async () => {
    const t = await tag(), c = await contact(), b = await campaign(t), wamid = `wamid.reply-${randomUUID()}`;
    const r = await recipient(b, c, { wamid });
    await apply([r]);
    await q("UPDATE broadcast_recipients SET status='replied' WHERE id=$1", [r]);
    await status(wamid, 'delivered');
    expect(await tagged(c, t)).toEqual([]);
    expect(await q('SELECT status FROM broadcast_recipients WHERE id=$1', [r])).toEqual([{ status: 'replied' }]);
  });

  it('stores the failure tag in a draft only while the switch is on', async () => {
    const scope = { accountId: A, userId: owner, role: 'owner' as const };
    const draft = { name: 'D', channel: 'whatsapp', audience: { type: 'all' }, failedTag: { tagId: await tag() } };
    const on = await saveCampaignDraft(scope, draft);
    expect((await loadCampaignDraft(scope, on.id))?.failedTag).toEqual(draft.failedTag);
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', '');
    expect(await loadCampaignDraft(scope, on.id)).not.toHaveProperty('failedTag');
    const off = await saveCampaignDraft(scope, draft);
    expect(JSON.stringify(await q('SELECT * FROM broadcasts WHERE id=$1', [off.id]))).not.toContain('failedTag');
  });

  it('tags only "cannot receive" failures when asked, and never an uncertain one, an archived tag or a deleted one', async () => {
    const t = await tag(), c = await contact(), only = await campaign(t, { invalidOnly: true }), any = await campaign(t);
    expect(await apply([await recipient(only, c, { code: 131049 }), await recipient(only, c, { code: null }), await recipient(any, c, { uncertain: true }), await recipient(any, c, { status: 'sent' })])).toBe(0);
    const match = await recipient(only, c, { code: 131026 });
    await q('UPDATE tags SET archived_at=now() WHERE id=$1', [t]);
    expect(await apply([match])).toBe(0);
    await q('UPDATE tags SET archived_at=NULL WHERE id=$1', [t]);
    expect(await apply([match])).toBe(1);
    // Deleted as the app role does it, under RLS.
    await withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => tx.$executeRaw`DELETE FROM tags WHERE account_id=${A}::uuid AND id=${t}::uuid`);
    expect(await q('SELECT failed_tag_id, failed_tag_invalid_only FROM broadcasts WHERE id=$1', [only])).toEqual([{ failed_tag_id: null, failed_tag_invalid_only: true }]);
    expect(await owned(only)).toEqual([]);
    expect(await apply([match])).toBe(0);
  });

  it('keeps workspaces apart: foreign recipients, foreign tags and the app role', async () => {
    const tB = await tag(B), cB = await contact(B), bB = await campaign(tB, { account: B }), rB = await recipient(bB, cB, { account: B });
    expect(await apply([rB], A)).toBe(0);
    await expect(campaign(tB)).rejects.toThrow(/broadcasts_failed_tag_fkey/);
    const t = await tag(), c = await contact(), b = await campaign(t);
    await apply([await recipient(b, c)]);
    const read = (accountId: string, userId: string) => withTenant({ accountId, userId, role: 'owner' }, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM broadcast_failed_tags WHERE broadcast_id=${b}::uuid`);
    expect(await read(A, owner)).toEqual([{ n: 1 }]);
    expect(await read(B, ownerB)).toEqual([{ n: 0 }]);
    const asApp = (fn: (tx: TenantTransaction) => Promise<unknown>) => withTenant({ accountId: A, userId: owner, role: 'owner' }, fn);
    const [id] = await owned(b);
    await expect(asApp((tx) => tx.$executeRaw`INSERT INTO broadcast_failed_tags(account_id,contact_tag_id,broadcast_id) VALUES(${A}::uuid,${id}::uuid,${b}::uuid)`)).rejects.toThrow(/permission denied/);
    await expect(asApp((tx) => tx.$executeRaw`UPDATE broadcast_failed_tags SET dispatched_at=now()`)).rejects.toThrow(/permission denied/);
    await expect(asApp((tx) => tx.$executeRaw`DELETE FROM broadcast_failed_tags`)).rejects.toThrow(/permission denied/);
    expect(await q("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE relname='broadcast_failed_tags'")).toEqual([{ on: true, forced: true }]);
  });

  it('starts a tag_added automation once, and nothing when the tag is already gone', async () => {
    const t = await tag(), listener = await automation('tag_added', t), b = await campaign(t);
    const c = await contact();
    await apply([await recipient(b, c)]);
    const [id] = await tagged(c, t);
    await handleFailedTagJob(A, { accountId: A, contactTagId: id });
    expect(await runs(listener)).toBe(1);
    await handleFailedTagJob(A, { accountId: A, contactTagId: id });
    expect(await runs(listener)).toBe(1);
    const gone = await contact();
    await apply([await recipient(b, gone)]);
    const [goneId] = await tagged(gone, t);
    await q('DELETE FROM contact_tags WHERE id=$1', [goneId]);
    await handleFailedTagJob(A, { accountId: A, contactTagId: goneId });
    expect(await runs(listener)).toBe(1);
  });

  it('does not repeat a start that threw', async () => {
    const events = await import('@/lib/contacts/tag-events');
    const start = vi.spyOn(events, 'dispatchTagAddedEvent').mockRejectedValue(new Error('engine down'));
    const t = await tag(), c = await contact(), b = await campaign(t);
    await apply([await recipient(b, c)]);
    const [id] = await tagged(c, t);
    await expect(handleFailedTagJob(A, { accountId: A, contactTagId: id })).rejects.toThrow('engine down');
    await handleFailedTagJob(A, { accountId: A, contactTagId: id });
    expect(start).toHaveBeenCalledOnce();
  });

  it.each(['delivered', 'read'])('follows Meta statuses: failed tags once, a retry that is %s removes it', async (end) => {
    const t = await tag(), c = await contact(), b = await campaign(t), wamid = `wamid.tag-${randomUUID()}`;
    const r = await recipient(b, c, { status: 'sent', code: null, wamid });
    await status(wamid, 'failed', 131026);
    await status(wamid, 'failed', 131026);
    const ids = await tagged(c, t);
    expect(ids).toHaveLength(1);
    expect(await owned(b)).toEqual(ids);
    expect(await jobsFor(ids[0])).toHaveLength(1);
    expect(await q('SELECT status,error_code FROM broadcast_recipients WHERE id=$1', [r])).toEqual([{ status: 'failed', error_code: 131026 }]);
    // "Retry failed" sends the same row again under a new Meta id; sent alone keeps the tag.
    await q("UPDATE broadcast_recipients SET status='pending', whatsapp_message_id=$2 WHERE id=$1", [r, `${wamid}-2`]);
    await status(`${wamid}-2`, 'sent');
    expect(await tagged(c, t)).toHaveLength(1);
    await status(`${wamid}-2`, end);
    expect(await tagged(c, t)).toEqual([]);
  });

  it('records statuses with no tag while the switch is off, and leaves chat messages alone while it is on', async () => {
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', '');
    const t = await tag(), c = await contact(), b = await campaign(t), wamid = `wamid.off-${randomUUID()}`;
    const r = await recipient(b, c, { status: 'sent', code: null, wamid });
    await status(wamid, 'failed', 131026);
    expect(await q('SELECT status FROM broadcast_recipients WHERE id=$1', [r])).toEqual([{ status: 'failed' }]);
    expect(await tagged(c, t)).toEqual([]);
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
    const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [A, owner, c]))[0].id;
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id) VALUES($1,$2,'bot','text','x','sent',$3)", [A, conversation, `${wamid}-chat`]);
    await status(`${wamid}-chat`, 'failed', 131026);
    expect(await q('SELECT status FROM messages WHERE message_id=$1', [`${wamid}-chat`])).toEqual([{ status: 'failed' }]);
    expect(await tagged(c, t)).toEqual([]);
  });

  it('keeps the status when tagging fails, logs the code only and tags on the retry', async () => {
    const t = await tag(), c = await contact(), b = await campaign(t), wamid = `wamid.err-${randomUUID()}`;
    const r = await recipient(b, c, { status: 'sent', code: null, wamid });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fn = `tag_fail_${randomUUID().replaceAll('-', '')}`;
    await q(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.contact_id='${c}'::uuid THEN RAISE EXCEPTION 'SECRET-DETAIL'; END IF; RETURN NEW; END $$`);
    await q(`CREATE TRIGGER ${fn} BEFORE INSERT ON contact_tags FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try { await status(wamid, 'failed', 131026); } finally { await q(`DROP TRIGGER ${fn} ON contact_tags`); await q(`DROP FUNCTION ${fn}()`); }
    expect(await q('SELECT status FROM broadcast_recipients WHERE id=$1', [r])).toEqual([{ status: 'failed' }]);
    expect(await tagged(c, t)).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).toContain('[campaign-failed-tag]');
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET-DETAIL');
    expect(JSON.stringify(log.mock.calls)).toContain('"code":"P0001"');
    const [job] = await syncJobs(r);
    await handleFailedTagSyncJob(A, job.payload);
    expect(await tagged(c, t)).toHaveLength(1);
  });

  it.each([['on', 'true'], ['off', '']])('send pass with the switch %s: one Meta call each, refused, unclear and already-sent rows as before', async (_name, value) => {
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', value);
    const t = await tag(), b = await campaign(t);
    const [refused, unclear, sent] = [await contact(), await contact(), await contact()];
    const rows = [await recipient(b, refused, { status: 'pending', code: null }), await recipient(b, unclear, { status: 'pending', code: null }), await recipient(b, sent, { status: 'sent', code: null })];
    const numbers = ['14155550301', '14155550302', '14155550303'];
    const fetchMock = vi.fn(async (_url: string, init?: { body?: string }) => {
      const final = !(init?.body ?? '').includes(numbers[1]);
      return new Response(JSON.stringify({ error: { message: 'refused', type: 'OAuthException', code: final ? 131026 : 131000 } }),
        { status: final ? 400 : 500, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const plan = { accountId: A, broadcastId: b, phoneNumberId: `73${seed}`, accessToken: 'test-only-token', templateName: 'promo', templateLanguage: 'en_US', templateRow: null,
      planned: rows.map((recipientRowId, i) => ({ recipientRowId, phone: numbers[i], params: [], contactId: [refused, unclear, sent][i] })) } as unknown as BroadcastPlan;
    await deliverBroadcast(createAdminClient({ accountId: A, role: 'owner' }), plan, { accountId: A, assertLease: () => {}, attemptId: randomUUID() });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const state = await q('SELECT status, error_code, error_message IS NOT NULL AS said, outcome_uncertain_at IS NOT NULL AS unclear FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY array_position($2::uuid[], id)', [b, rows]);
    expect(state).toEqual([
      { status: 'failed', error_code: 131026, said: true, unclear: false },
      { status: 'failed', error_code: null, said: true, unclear: true },
      { status: 'sent', error_code: null, said: false, unclear: false },
    ]);
    expect(await q('SELECT failed_count FROM broadcasts WHERE id=$1', [b])).toEqual([{ failed_count: 2 }]);
    expect((await tagged(refused, t)).length).toBe(value ? 1 : 0);
    expect(await tagged(unclear, t)).toEqual([]);
    expect(await tagged(sent, t)).toEqual([]);
  });

  it('never tags somebody skipped because they paid, and does not keep a tag for them (backlog 347)', async () => {
    const t = await tag(), c = await contact(), payer = await contact();
    const skipped = await campaign(t), other = await campaign(t);
    expect(await apply([await recipient(skipped, payer, { code: -4703 })])).toBe(0);
    expect(await apply([await recipient(skipped, payer, { code: -4705 })])).toBe(0);
    expect(await tagged(payer, t)).toEqual([]);
    // Failed in one campaign, skipped as a payer in the other: once the first is delivered, nothing justifies the tag.
    const failed = await recipient(other, c);
    await recipient(skipped, c, { code: -4703 });
    expect(await apply([failed])).toBe(1);
    expect(await clear([failed])).toBe(1);
    expect(await tagged(c, t)).toEqual([]);
  });

  describe('combined report', () => {
    const report = (scope: CombinedScope, userId = owner, role: AccountRole = 'owner') =>
      withTenant({ accountId: A, userId, role }, (tx) => combinedReport(tx, A, scope));

    it('adds campaigns up, counts people once and ignores foreign, Instagram and draft campaigns', async () => {
      const template = `sum_${randomUUID()}`;
      const b1 = await campaign(null, { template }), b2 = await campaign(null, { template, language: 'hi' }), b3 = await campaign(null, { template: `${template}_other` });
      const ig = await campaign(null, { template, channel: 'instagram', number: null }), draft = await campaign(null, { template, status: 'draft' });
      const foreign = await campaign(null, { account: B, template });
      const [x, y, z] = [await contact(), await contact(), await contact()];
      await recipient(b1, x, { status: 'failed', code: 131026 });
      await recipient(b2, x, { status: 'delivered', code: null });
      await recipient(b1, y, { status: 'failed', code: 131026 });
      await recipient(b2, y, { status: 'failed', code: null, uncertain: true });
      await recipient(b3, z, { status: 'read', code: null });
      await recipient(foreign, await contact(B), { account: B });
      const all = await report({ ids: [b1, b2, b3, ig, draft, foreign] });
      expect(all.campaigns.map((c) => c.id).sort()).toEqual([b1, b2, b3].sort());
      expect(all.totals).toEqual({ recipients: 5, sent: 2, delivered: 2, read: 1, replied: 0, clicked: 0, failed: 3 });
      expect(all.rates).toMatchObject({ delivered: 1, read: 0.5, failed: 0.6 });
      expect(all.unique).toEqual({ contacts: 3, delivered: 2, failed: 1 });
      expect(all.reasons.map((r) => [r.code, r.reason, r.count])).toEqual([[131026, 'cannot_receive', 2], [null, 'outcome_unclear', 1]]);
      expect((await report({ template })).campaigns.map((c) => c.id).sort()).toEqual([b1, b2].sort());
      expect((await report({ ids: [foreign] })).campaigns).toEqual([]);
    });

    it('shows a limited agent only campaigns of their numbers', async () => {
      const b = await campaign(null);
      expect((await report({ ids: [b] }, limited, 'agent')).campaigns).toEqual([]);
      expect((await report({ ids: [b] }, granted, 'agent')).campaigns.map((c) => c.id)).toEqual([b]);
    });

    it('uses the newest 20 campaigns of a template and says so', async () => {
      const template = `many_${randomUUID()}`;
      const oldest = await campaign(null, { template });
      await q("UPDATE broadcasts SET created_at=now()-interval '1 day' WHERE id=$1", [oldest]);
      for (let i = 0; i < 20; i++) await campaign(null, { template });
      const many = await report({ template });
      expect(many.truncated).toBe(true);
      expect(many.campaigns).toHaveLength(20);
      expect(many.campaigns.map((c) => c.id)).not.toContain(oldest);
    });
  });
});
