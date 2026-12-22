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
import { templateSendRefusalFor } from './template-team-gate';

const A = randomUUID(), B = randomUUID();
const admin = randomUUID(), agentX = randomUUID(), agentY = randomUUID(), outsider = randomUUID();
const teamX = randomUUID(), teamY = randomUUID(), teamB = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' } as const;
const asX = { accountId: A, userId: agentX, role: 'agent' } as const;
const asY = { accountId: A, userId: agentY, role: 'agent' } as const;
const asB = { accountId: B, userId: outsider, role: 'owner' } as const;
let owner: pg.Client;
let one: string, two: string, foreign: string;

const template = async (accountId: string, userId: string, name: string) => {
  const id = randomUUID();
  await owner.query("INSERT INTO message_templates(id,account_id,user_id,name,language,body_text,status,meta_template_id) VALUES($1,$2,$3,$4,'en_US','Hi','APPROVED',$5)", [id, accountId, userId, name, `meta-${id}`]);
  return id;
};
const campaign = async (name: string, status: string) => {
  const id = randomUUID();
  await owner.query("INSERT INTO broadcasts(id,account_id,user_id,name,template_name,template_language,status) VALUES($1,$2,$3,'C',$4,'en_US',$5)", [id, A, admin, name, status]);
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
    expect((await readTemplateUsage(asAdmin, [one, foreign]))).toEqual({ [one]: { flows: 0, automations: 0, sequences: 0, blocking: 1 } });
    expect((await row(one)).delete_requested_at).toBeNull();
    expect(await jobs()).toEqual([]);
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
