import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuerySpec } from '@/lib/data/types';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { executeQuery } from '@/lib/repositories/crm';

// v3.1-d on PostgreSQL: who may see, limit and delete templates, and that another workspace is never reached.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const meta = vi.hoisted(() => ({ remove: vi.fn(async () => undefined) }));
vi.mock('./meta-api', async (importOriginal) => ({ ...(await importOriginal<typeof import('./meta-api')>()), deleteMessageTemplate: meta.remove }));
vi.mock('./encryption', async (importOriginal) => ({ ...(await importOriginal<typeof import('./encryption')>()), decrypt: () => 'token' }));
vi.mock('./template-number', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./template-number')>()), loadTemplateNumberConfig: async () => ({ waba_id: 'WABA', access_token: 'enc' }),
}));
import {
  archiveTemplates, listHiddenTemplates, listTeamLimits, readTemplateUsage, requestTemplateDeletes, setTemplateTeams, unarchiveTemplates, UnknownTeamError,
} from './template-organise';
import { runTemplateDelete } from './template-delete-job';
import { readSentTemplates } from './sent-templates';
import { listedApprovedTemplateIds, templateSendRefusalFor } from './template-team-gate';
import { claimBroadcastStart } from '@/lib/broadcasts/schedule';
import { createBroadcast } from './broadcast-core';
import { createAdminClient } from '@/lib/data/admin';

const A = randomUUID(), B = randomUUID();
const admin = randomUUID(), agentX = randomUUID(), agentY = randomUUID(), outsider = randomUUID();
const teamX = randomUUID(), teamY = randomUUID(), teamB = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' } as const;
const asX = { accountId: A, userId: agentX, role: 'agent' } as const;
const asY = { accountId: A, userId: agentY, role: 'agent' } as const;
const asB = { accountId: B, userId: outsider, role: 'owner' } as const;
let owner: pg.Client;
let one: string, two: string, foreign: string;

const template = async (accountId: string, userId: string, name: string, language = 'en_US') => {
  const id = randomUUID();
  await owner.query("INSERT INTO message_templates(id,account_id,user_id,name,language,body_text,status,meta_template_id) VALUES($1,$2,$3,$4,$6,'Hi','APPROVED',$5)", [id, accountId, userId, name, `meta-${id}`, language]);
  return id;
};
const campaign = async (name: string, status: string, language = 'en_US', kind = 'standard') => {
  const id = randomUUID();
  await owner.query("INSERT INTO broadcasts(id,account_id,user_id,name,template_name,template_language,status,kind) VALUES($1,$2,$3,'C',$4,$6,$5,$7)", [id, A, admin, name, status, language, kind]);
  return id;
};
/** The ids a member's screens (browser) or the server's own code list. */
const listed = async (ctx: TenantContext, browser: boolean) => {
  const spec = { resource: 'message_templates', operation: 'select', filters: [] } as unknown as QuerySpec;
  const result = await executeQuery(spec, ctx as never, browser);
  expect(result.error).toBeNull();
  return (result.data as unknown as { id: string }[]).map((row) => row.id);
};
const row = async (id: string) => (await owner.query('SELECT archived_at, archived_by, delete_requested_at, delete_error FROM message_templates WHERE id=$1', [id])).rows[0];
const jobs = async () => (await owner.query("SELECT tenant_id::text AS tenant, payload FROM jobs WHERE type='whatsapp.template_delete' AND tenant_id = ANY($1::uuid[])", [[A, B]])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('tidied templates on PostgreSQL (v3.1-d)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Template tidy test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[admin, agentX, agentY, outsider]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tidy A',$2),($3,'Tidy B',$4)", [A, admin, B, outsider]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')", [A, admin, agentX, agentY, B, outsider]);
    await owner.query("INSERT INTO teams(id,account_id,name) VALUES($1,$2,'X'),($3,$2,'Y'),($4,$5,'B')", [teamX, A, teamY, teamB, B]);
    await owner.query('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$4,$5)', [A, teamX, agentX, teamY, agentY]);
  });
  beforeEach(async () => {
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    meta.remove.mockClear();
    for (const table of ['broadcasts', 'message_templates']) await owner.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B]]);
    await owner.query("DELETE FROM jobs WHERE type='whatsapp.template_delete' AND tenant_id = ANY($1::uuid[])", [[A, B]]);
    one = await template(A, admin, 'tidy_one');
    two = await template(A, admin, 'tidy_two');
    foreign = await template(B, outsider, 'tidy_b');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[admin, agentX, agentY, outsider]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('keeps team limits inside the workspace and lets only admins write them', async () => {
    expect(await setTemplateTeams(asAdmin, [one, foreign], [teamX])).toEqual([one]);
    expect(await listTeamLimits(asX)).toEqual([{ template_id: one, team_ids: [teamX] }]);
    expect(await listTeamLimits(asB)).toEqual([]);
    const insert = (ctx: TenantContext, templateId: string, teamId: string) => withTenant(ctx, (tx) => tx.$executeRaw`
      INSERT INTO template_team_limits(account_id,template_id,team_id) VALUES(${ctx.accountId}::uuid,${templateId}::uuid,${teamId}::uuid)`);
    const remove = (ctx: TenantContext) => withTenant(ctx, (tx) => tx.$executeRaw`DELETE FROM template_team_limits`);
    await expect(insert(asX, two, teamX)).rejects.toThrow(/row-level security/);
    expect(await remove(asX)).toBe(0);
    expect(await remove(asB)).toBe(0);
    // Another workspace's team or template is refused by the composite keys, even for an admin.
    await expect(insert(asAdmin, two, teamB)).rejects.toThrow(/foreign key/);
    await expect(insert(asAdmin, foreign, teamX)).rejects.toThrow(/foreign key/);
    await expect(setTemplateTeams(asAdmin, [one], [teamB])).rejects.toBeInstanceOf(UnknownTeamError);
    expect(await listTeamLimits(asAdmin)).toEqual([{ template_id: one, team_ids: [teamX] }]);
  });

  it('drops a limit with its template or its team', async () => {
    const extra = randomUUID();
    await owner.query("INSERT INTO teams(id,account_id,name) VALUES($1,$2,'Extra')", [extra, A]);
    await setTemplateTeams(asAdmin, [one, two], [teamX, extra]);
    await owner.query('DELETE FROM teams WHERE id=$1', [extra]);
    expect((await listTeamLimits(asAdmin)).map((limit) => limit.team_ids)).toEqual([[teamX], [teamX]]);
    await owner.query('DELETE FROM message_templates WHERE id=$1', [one]);
    expect(await listTeamLimits(asAdmin)).toEqual([{ template_id: two, team_ids: [teamX] }]);
    await setTemplateTeams(asAdmin, [two], []);
    expect(await listTeamLimits(asAdmin)).toEqual([]);
  });

  it('shows a limited template only to its team and to admins, on the screens and at send time', async () => {
    await setTemplateTeams(asAdmin, [one], [teamX]);
    expect((await listed(asX, true)).sort()).toEqual([one, two].sort());
    expect(await listed(asY, true)).toEqual([two]);
    expect((await listed(asAdmin, true)).sort()).toEqual([one, two].sort());
    expect((await listed(asY, false)).sort()).toEqual([one, two].sort());
    expect(await listed(asB, true)).toEqual([foreign]);
    expect(await templateSendRefusalFor(asY, { id: one })).toBe('team');
    expect(await templateSendRefusalFor(asY, { name: 'tidy_one', language: 'en' })).toBe('team');
    expect(await templateSendRefusalFor(asX, { id: one })).toBeNull();
    expect(await templateSendRefusalFor(asAdmin, { id: one })).toBeNull();
    expect(await templateSendRefusalFor(asB, { id: one })).toBeNull();
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    expect((await listed(asY, true)).sort()).toEqual([one, two].sort());
    expect(await templateSendRefusalFor(asY, { id: one })).toBeNull();
  });

  it('archives and brings back, for this workspace only; the server still finds the template', async () => {
    expect(await archiveTemplates(asAdmin, [one, foreign])).toEqual([one]);
    expect(await row(one)).toMatchObject({ archived_by: admin });
    expect((await row(foreign)).archived_at).toBeNull();
    expect(await listed(asAdmin, true)).toEqual([two]);
    expect((await listed(asAdmin, false)).sort()).toEqual([one, two].sort());
    expect((await listHiddenTemplates(asAdmin)).map((t) => t.id)).toEqual([one]);
    expect(await listHiddenTemplates(asB)).toEqual([]);
    expect(await archiveTemplates(asX, [two])).toEqual([]);
    expect(await unarchiveTemplates(asAdmin, [one])).toEqual([one]);
    expect(await row(one)).toMatchObject({ archived_at: null, archived_by: null });
  });

  it.each(['scheduled', 'sending', 'paused'])('refuses to delete a template a %s campaign uses, also as version B', async (status) => {
    const id = await campaign('tidy_one', status);
    await owner.query("INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language) VALUES($1,$2,1,'tidy_two','en_US')", [A, id]);
    expect(await requestTemplateDeletes(asAdmin, [one, two])).toEqual([{ id: one, result: 'refused_in_use' }, { id: two, result: 'refused_in_use' }]);
    expect((await readTemplateUsage(asAdmin, [one, foreign]))).toEqual({ [one]: { flows: 0, automations: 0, sequences: 0, apiCampaigns: 0, blocking: 1, places: [] } });
    expect((await row(one)).delete_requested_at).toBeNull();
    expect(await jobs()).toEqual([]);
  });

  it("refuses the 'en_US' copy an API broadcast sends as 'en', and only that copy", async () => {
    const spanish = await template(A, admin, 'tidy_one', 'es');
    await campaign('tidy_one', 'sending', 'en');
    expect(await requestTemplateDeletes(asAdmin, [one, spanish])).toEqual([{ id: one, result: 'refused_in_use' }, { id: spanish, result: 'queued' }]);
    // A language no copy answers to counts against every copy.
    const french = await campaign('tidy_two', 'sending', 'fr');
    expect(await requestTemplateDeletes(asAdmin, [two])).toEqual([{ id: two, result: 'refused_in_use' }]);
    await owner.query('DELETE FROM broadcasts WHERE id=$1', [french]);
    expect(await requestTemplateDeletes(asAdmin, [two])).toEqual([{ id: two, result: 'queued' }]);
  });

  it('names API campaigns and the settings that use a template, without refusing', async () => {
    await campaign('tidy_one', 'sent', 'en_US', 'api');
    await campaign('tidy_one', 'sent');
    await owner.query("INSERT INTO appointment_settings(account_id,reminder_template_name,reminder_template_language) VALUES($1,'tidy_one','en') ON CONFLICT (account_id) DO UPDATE SET reminder_template_name='tidy_one', reminder_template_language='en'", [A]);
    await owner.query("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'dispatched','tidy_one','en_US')", [A]);
    const usage = await readTemplateUsage(asAdmin, [one, two]);
    expect(usage[one]).toEqual({ flows: 0, automations: 0, sequences: 0, apiCampaigns: 1, blocking: 0, places: expect.arrayContaining(['appointments', 'store']) });
    expect(usage[one].places).toHaveLength(2);
    expect(usage[two].places).toEqual([]);
    expect(await requestTemplateDeletes(asAdmin, [one])).toEqual([{ id: one, result: 'queued' }]);
    await owner.query('DELETE FROM appointment_settings WHERE account_id=$1', [A]);
    await owner.query('DELETE FROM order_notice_templates WHERE account_id=$1', [A]);
  });

  it('names the order confirmation template', async () => {
    await owner.query("INSERT INTO order_settings(account_id,confirmation_mode,template_name,template_language) VALUES($1,'template','tidy_one','en')", [A]);
    const usage = await readTemplateUsage(asAdmin, [one, two]);
    await owner.query('DELETE FROM order_settings WHERE account_id=$1', [A]);
    expect([usage[one].places, usage[two].places]).toEqual([['store'], []]);
  });

  it('counts paused and switched-off flows, automations and sequences, but not archived ones', async () => {
    const node = JSON.stringify([{ node_type: 'send_template', config: { template_name: 'tidy_one', language: 'en_US' } }]);
    for (const status of ['paused', 'archived']) {
      const flow = randomUUID(), version = randomUUID(), sequence = randomUUID();
      await owner.query("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type) VALUES($1,$2,$3,'F','draft','manual')", [flow, A, admin]);
      await owner.query("INSERT INTO flow_versions(id,account_id,flow_id,version,trigger_type,trigger_config,fallback_policy,channel_scope,nodes) VALUES($1,$2,$3,1,'manual','{}','{}','whatsapp',$4::jsonb)", [version, A, flow, node]);
      await owner.query('UPDATE flows SET published_version_id=$2, status=$3 WHERE id=$1', [flow, version, status]);
      await owner.query("INSERT INTO sequences(id,account_id,channel,name,status) VALUES($1,$2,'whatsapp',$3,$4)", [sequence, A, `S ${status}`, status]);
      await owner.query("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit,template_name,template_language) VALUES($1,$2,0,1,'days','tidy_one','en_US')", [A, sequence]);
    }
    const rule = randomUUID();
    await owner.query("INSERT INTO automations(id,account_id,user_id,name,trigger_type,is_active) VALUES($1,$2,$3,'R','new_contact_created',false)", [rule, A, admin]);
    await owner.query(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_template','{"template_name":"tidy_one","language":"en_US"}',0)`, [A, rule]);
    const usage = await readTemplateUsage(asAdmin, [one]);
    for (const table of ['automations', 'sequences', 'flows']) await owner.query(`DELETE FROM ${table} WHERE account_id=$1`, [A]);
    expect(usage[one]).toMatchObject({ flows: 1, automations: 1, sequences: 1, blocking: 0 });
  });

  it('gives server code the templates the member\'s own lists show', async () => {
    await setTemplateTeams(asAdmin, [one], [teamX]);
    expect(await listedApprovedTemplateIds(asY, 50)).toEqual([two]);
    expect((await listedApprovedTemplateIds(asX, 50))!.sort()).toEqual([one, two].sort());
    await archiveTemplates(asAdmin, [two]);
    expect(await listedApprovedTemplateIds(asX, 50)).toEqual([one]);
    expect(await listedApprovedTemplateIds(asB, 50)).toEqual([foreign]);
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    expect(await listedApprovedTemplateIds(asY, 50)).toBeNull();
  });

  it('says when a delete died with its worker, and lists the template again if a campaign needs it by then', async () => {
    await requestTemplateDeletes(asAdmin, [one]);
    expect((await listHiddenTemplates(asAdmin))[0]).not.toHaveProperty('delete_stalled');
    await owner.query("UPDATE jobs SET status='failed' WHERE type='whatsapp.template_delete' AND tenant_id=$1", [A]);
    expect(await listHiddenTemplates(asAdmin)).toMatchObject([{ id: one, delete_stalled: true }]);
    await campaign('tidy_one', 'paused');
    expect(await requestTemplateDeletes(asAdmin, [one])).toEqual([{ id: one, result: 'refused_in_use' }]);
    expect(await row(one)).toMatchObject({ delete_requested_at: null, delete_error: 'in_use' });
    expect(await listed(asAdmin, true)).toContain(one);
  });

  it('still draws a hidden template in the chat and campaign that used it, for members who can see them', async () => {
    const contact = randomUUID(), chat = randomUUID(), otherChat = randomUUID();
    await owner.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Tidy','15550001234')", [contact, A, admin]);
    await owner.query('INSERT INTO conversations(id,account_id,user_id,contact_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5)', [chat, A, admin, contact, agentX]);
    await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,template_name) VALUES($1,$2,'agent','template','Hi','tidy_one')", [A, chat]);
    await owner.query("UPDATE message_templates SET footer_text='Bye' WHERE id=$1", [one]);
    const sent = await campaign('tidy_one', 'sent');
    await archiveTemplates(asAdmin, [one]);
    await setTemplateTeams(asAdmin, [two], [teamX]);
    const names = ['tidy_one', 'tidy_two', 'tidy_b'];
    const ids = async (...args: Parameters<typeof readSentTemplates>) => (await readSentTemplates(...args)).map((t) => t.id);

    expect(await readSentTemplates(asX, { conversation: chat }, ['tidy_one'])).toMatchObject([{ id: one, footer_text: 'Bye' }]);
    expect(await ids(asAdmin, { conversation: chat }, names)).toEqual([one, two]);
    // Outside the team, and never used in this chat.
    expect(await ids(asY, { conversation: chat }, names)).toEqual([one]);
    expect(await ids(asAdmin, { conversation: otherChat }, names)).toEqual([two]);
    expect(await ids(asY, { broadcast: sent }, names)).toEqual([one]);
    expect(await ids(asB, { conversation: chat }, names)).toEqual([foreign]);
    // A chat the agent may not open gives nothing away.
    await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [A]);
    expect(await ids(asY, { conversation: chat }, names)).toEqual([]);
    expect(await ids(asX, { conversation: chat }, names)).toEqual([one, two]);
    await owner.query('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    expect(await ids(asY, { conversation: otherChat }, names)).toEqual([one, two]);
  });

  it('queues one job per template however often it is asked, and none for another workspace', async () => {
    await campaign('tidy_one', 'sent');
    expect(await requestTemplateDeletes(asAdmin, [one, foreign])).toEqual([{ id: one, result: 'queued' }, { id: foreign, result: 'not_found' }]);
    expect(await requestTemplateDeletes(asAdmin, [one])).toEqual([{ id: one, result: 'queued' }]);
    expect(await jobs()).toEqual([{ tenant: A, payload: { templateId: one } }]);
    expect((await row(foreign)).delete_requested_at).toBeNull();
    expect(await listed(asAdmin, true)).toEqual([two]);
    expect(await templateSendRefusalFor(asAdmin, { id: one })).toBe('deleting');
    // A mark whose job died is queued again.
    await owner.query("UPDATE jobs SET status='failed' WHERE type='whatsapp.template_delete' AND tenant_id=$1", [A]);
    await requestTemplateDeletes(asAdmin, [one], new Date(Date.now() + 1000));
    expect(await jobs()).toHaveLength(2);
  });

  it('deletes the marked template and its limits as the worker, once', async () => {
    await setTemplateTeams(asAdmin, [one], [teamX]);
    await requestTemplateDeletes(asAdmin, [one]);
    await runTemplateDelete(A, { templateId: one }, false);
    await runTemplateDelete(A, { templateId: one }, false);
    expect(meta.remove).toHaveBeenCalledTimes(1);
    expect(await row(one)).toBeUndefined();
    expect(await listTeamLimits(asAdmin)).toEqual([]);
    expect(await row(two)).toBeDefined();
  });

  it('stops when a campaign was scheduled after the request, and lists the template again', async () => {
    await requestTemplateDeletes(asAdmin, [one]);
    await campaign('tidy_one', 'scheduled');
    await runTemplateDelete(A, { templateId: one }, false);
    expect(meta.remove).not.toHaveBeenCalled();
    expect(await row(one)).toMatchObject({ delete_requested_at: null, delete_error: 'in_use' });
    expect(await listed(asAdmin, true)).toContain(one);
  });

  it('makes a retried campaign or an API broadcast wait for a delete at Meta, and start nothing once the template is gone', async () => {
    await owner.query("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,waba_id) VALUES($1,$2,$3,'enc','connected',$4)", [A, admin, `tidy-pn-${one}`, `tidy-waba-${one}`]);
    const finished = await campaign('tidy_one', 'sent');
    await requestTemplateDeletes(asAdmin, [one]);
    let answer = () => {};
    let asked = () => {};
    const atMeta = new Promise<void>((resolve) => { asked = resolve; });
    meta.remove.mockImplementationOnce(() => { asked(); return new Promise<undefined>((resolve) => { answer = () => resolve(undefined); }); });
    const deleting = runTemplateDelete(A, { templateId: one }, false);
    await atMeta;
    const settled: string[] = [];
    const retry = claimBroadcastStart(A, finished, [one]).finally(() => settled.push('retry'));
    const api = createBroadcast(createAdminClient({ accountId: A, role: 'owner' }), A, admin, { name: 'API', templateName: 'tidy_one',
      templateLanguage: 'en_US', recipients: [{ to: '+919876500001' }] }).then(() => 'created', (error) => (error as { code?: string }).code).finally(() => settled.push('api'));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(settled).toEqual([]);
    answer();
    await deleting;
    expect(await retry).toBe(false);
    expect(await api).toBe('template_unavailable');
    expect((await owner.query('SELECT id::text AS id, status FROM broadcasts WHERE account_id=$1', [A])).rows).toEqual([{ id: finished, status: 'sent' }]);
    // The other order: a started campaign stops the delete.
    const again = await campaign('tidy_two', 'sent');
    await requestTemplateDeletes(asAdmin, [two]);
    expect(await claimBroadcastStart(A, again, [two])).toBe(true);
    await runTemplateDelete(A, { templateId: two }, false);
    expect(await row(two)).toMatchObject({ delete_error: 'in_use' });
    await owner.query('DELETE FROM whatsapp_config WHERE account_id=$1', [A]);
  });

  it('never deletes another workspace\'s template, even one marked there', async () => {
    await requestTemplateDeletes(asB, [foreign]);
    await runTemplateDelete(A, { templateId: foreign }, false);
    expect(meta.remove).not.toHaveBeenCalled();
    expect((await row(foreign)).delete_requested_at).not.toBeNull();
  });

  it('lets the worker read the limits but not write them', async () => {
    await setTemplateTeams(asAdmin, [one], [teamX]);
    const asOwner = { accountId: A, role: 'owner' } as const;
    expect(await withTenant(asOwner, (tx) => tx.$queryRaw`SELECT team_id::text FROM template_team_limits`, getWorkerPrisma())).toEqual([{ team_id: teamX }]);
    await expect(withTenant(asOwner, (tx) => tx.$executeRaw`DELETE FROM template_team_limits`, getWorkerPrisma())).rejects.toThrow(/permission denied/);
  });
});
