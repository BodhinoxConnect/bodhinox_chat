// New leads to a Google Sheet (backlog 55) on a real PostgreSQL with the app and worker roles, through the real routes.
// Google is a small fake behind fetch: it keeps the cells, so "one row" is counted in the sheet itself.
import { randomInt } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, GET, PUT } from '@/app/api/meta-ads/leads/sheet/route';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { forgetAccessToken } from '@/lib/integrations/google-sheets/connection';
import { withLeaseScope } from '@/lib/jobs/lease';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import type { MetaLead } from './graph';
import { handleLeadSheetJob } from './lead-sheet';
import { deleteLead, listLeads, storeFetchedLeadTx } from './leads';

const session = vi.hoisted(() => ({ user: null as unknown }));
// The route reads the session from the request scope, which a test has not; Origin and CSRF of every mutation are checked in src/proxy.ts.
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/session')>()), requireSession: async () => session.user }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({ from: () => { const b = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: { id: 'x', name: 'x' }, error: null }) }; return b; } }),
}));

vi.mock('@/lib/rate-limit', async (orig) => ({ ...(await orig<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true, remaining: 1, reset: 0 }) }));

const SHEET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const FORM = String(randomInt(1e9, 2e9));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const q = async <T>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const metaTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+0000');

describe.skipIf(!fixtureDatabaseUrls())('ad leads to a Google Sheet (real database, fake Google)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let cells: string[][] = [];
  let appends = 0;
  /** What Google does instead of answering normally. 'late' writes the row and then drops the answer. */
  let fault: { on: 'header' | 'ids' | 'append' | 'write' | 'token'; status: number | 'late' | 'network' } | null = null;
  let nextLead = randomInt(1e8, 9e8) * 1000;
  let bodies: { url: string; body: string }[] = [];

  const google = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url), body = init?.body ? String(init.body) : '';
    bodies.push({ url: decodeURIComponent(url), body });
    const failing = (on: NonNullable<typeof fault>['on']) => fault?.on === on && fault.status !== 'late' ? fault.status : null;
    const refuse = (status: number | 'network' | 'late') => { if (typeof status !== 'number') throw new TypeError('fetch failed'); return json(status, { error: { status: 'X' } }); };
    if (u.host === 'oauth2.googleapis.com') { const f = failing('token'); return f ? json(Number(f), { error: 'invalid_grant' }) : json(200, { access_token: 't', expires_in: 3600 }); }
    const path = decodeURIComponent(u.pathname);
    if (!path.includes(`/spreadsheets/${SHEET}/`)) return json(404, {});
    if (path.endsWith(':append')) {
      const f = failing('append');
      if (f) return refuse(f);
      appends += 1;
      cells.push((JSON.parse(body) as { values: string[][] }).values[0]);
      if (fault?.on === 'append') throw new TypeError('fetch failed');
      return json(200, {});
    }
    if (path.endsWith('values:batchUpdate')) {
      const f = failing('write');
      if (f) return refuse(f);
      for (const { range, values } of (JSON.parse(body) as { data: { range: string; values: string[][] }[] }).data) {
        const letters = /!([A-Z]+)1$/.exec(range)![1];
        const index = [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        (cells[0] ??= [])[index] = values[0][0];
      }
      return json(200, {});
    }
    if (!path.includes("'Leads'!")) return json(400, { error: { status: 'INVALID_ARGUMENT' } });
    if (path.endsWith('!1:1')) { const f = failing('header'); return f ? refuse(f) : json(200, cells[0] ? { values: [cells[0]] } : {}); }
    const f = failing('ids');
    if (f) return refuse(f);
    const index = path.slice(path.lastIndexOf(':') + 1).charCodeAt(0) - 65;
    return json(200, { values: [cells.map((row) => row[index] ?? '')] });
  };

  const as = (user: FixtureUser) => { session.user = { ...user.context, sessionId: 's', userId: user.userId }; };
  const url = 'https://crm.tenancy.test/api/meta-ads/leads/sheet';
  const put = async (user: FixtureUser, patch: object = {}) => {
    as(user);
    return PUT(new Request(url, { method: 'PUT', body: JSON.stringify({ formId: FORM, enabled: true, spreadsheetId: SHEET, sheet: 'Leads', ...patch }) }));
  };
  const remove = async (user: FixtureUser) => { as(user); return DELETE(new Request(`${url}?formId=${FORM}`, { method: 'DELETE' })); };
  const rules = (accountId: string) => q<{ enabled: boolean; sheet: string }>('SELECT enabled, sheet FROM meta_lead_sheet_rules WHERE account_id=$1', [accountId]);
  const switchedOnAnHourAgo = () => q("UPDATE meta_lead_sheet_rules SET enabled_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'");
  const metaLead = (patch: Partial<MetaLead> = {}): MetaLead => ({
    id: String(nextLead++), createdTime: metaTime(Date.now() - 60_000), formId: FORM, adId: '777', adsetId: null, campaignId: null, adName: 'Diwali', campaignName: 'Festive',
    fieldData: [{ name: 'full_name', values: ['=1+1'] }, { name: 'phone_number', values: ['+919812345678'] }, { name: 'question_1', values: ['-5', '@x'] }], ...patch,
  });
  const store = (lead: MetaLead, t = pair.a) => withTenant({ accountId: t.accountId, role: 'owner' }, async (tx) => {
    const [conn] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM meta_ad_connections WHERE account_id=${t.accountId}::uuid`;
    await storeFetchedLeadTx(tx, t.accountId, conn.id, null, lead);
  }, getWorkerPrisma());
  async function arrive(patch: Partial<MetaLead> = {}, t = pair.a) {
    const lead = metaLead(patch);
    await store(lead, t);
    const [row] = await q<{ id: string }>('SELECT id::text FROM meta_leads WHERE account_id=$1 AND leadgen_id=$2', [t.accountId, lead.id]);
    return { id: row.id, lead };
  }
  const state = async (id: string) => (await q<{ status: string; reason: string | null }>('SELECT status, reason FROM meta_lead_sheet_rows WHERE lead_id=$1', [id]))[0];
  const jobs = (id: string) => q<{ id: string; dedupe_key: string; max_attempts: number }>(
    "SELECT id::text, dedupe_key, max_attempts FROM jobs WHERE type='meta.lead_sheet' AND payload->>'leadId'=$1 ORDER BY created_at", [id]);
  const intents = async (id: string) => (await q<{ status: string }>("SELECT status FROM outbound_intents WHERE idempotency_key LIKE $1 ORDER BY created_at", [`%:lead-sheet:${id}%`])).map((i) => i.status);
  const run = async (id: string, attempts = 1, t = pair.a) => {
    const [job] = await jobs(id);
    return withLeaseScope(() => {}, () => handleLeadSheetJob(t.accountId, { accountId: t.accountId, leadId: id }, { attempts, maxAttempts: 8 }), job?.id);
  };
  const rowsOf = (lead: MetaLead) => cells.filter((row) => row.includes(lead.id));
  const alerts = () => q<{ title: string; body: string; user_id: string }>("SELECT title, body, user_id::text FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'ad-lead-sheet:%'", [pair.a.accountId]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'b55' });
    for (const t of [pair.a, pair.b]) {
      const [conn] = await q<{ id: string }>("INSERT INTO meta_ad_connections(account_id,connected_by,status,scopes) VALUES($1,$2,'active','{}') RETURNING id::text", [t.accountId, t.users.owner.userId]);
      await q("INSERT INTO meta_lead_forms(account_id,connection_id,form_id,name,questions) VALUES($1,$2,$3,'Spring form',$4)", [t.accountId, conn.id, FORM,
        JSON.stringify([{ key: 'full_name', label: 'Full name' }, { key: 'phone_number', label: 'Phone' }, { key: 'question_1', label: 'Need' }])]);
    }
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries({
      META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: 's', META_ADS_LOGIN_CONFIG_ID: '2', AD_LEAD_SHEET_ENABLED: 'true',
      GOOGLE_SHEETS_ENABLED: 'true', GOOGLE_SHEETS_CLIENT_ID: 'c', GOOGLE_SHEETS_CLIENT_SECRET: 's',
    })) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', vi.fn(google));
    cells = []; appends = 0; fault = null; bodies = [];
    const ids = [pair.a.accountId, pair.b.accountId];
    for (const table of ['meta_lead_sheet_rules', 'google_sheets_connections', 'meta_leads', 'notifications', 'outbound_intents'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [ids]);
    for (const t of [pair.a, pair.b]) {
      forgetAccessToken(t.accountId);
      await q("INSERT INTO google_sheets_connections(account_id,google_email,refresh_token_encrypted,status,connected_by) VALUES($1,'o@shop.example',$2,'active',$3)",
        [t.accountId, encrypt(`refresh-${t.accountId}`), t.users.owner.userId]);
    }
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  const on = async () => { expect((await put(pair.a.users.admin)).status).toBe(200); await switchedOnAnHourAgo(); };

  it('is for admins of the own workspace, and closed while the switch is off', async () => {
    for (const role of ['viewer', 'agent'] as const) {
      expect((await put(pair.a.users[role])).status, role).toBe(403);
      as(pair.a.users[role]);
      expect((await GET()).status, role).toBe(403);
    }
    expect(bodies).toEqual([]);
    await on();
    as(pair.b.users.admin);
    expect(await (await GET()).json()).toEqual({ connected: true, rules: [] });
    expect((await remove(pair.b.users.admin)).status).toBe(404);
    expect(await rules(pair.a.accountId)).toHaveLength(1);
    // Row security: no member can write a result, and an agent can not write a rule.
    await expect(withTenant(pair.a.users.agent.context, (tx) => tx.$executeRaw`UPDATE meta_lead_sheet_rules SET enabled=false`)).resolves.toBe(0);
    await expect(withTenant(pair.a.users.admin.context, (tx) => tx.$executeRaw`DELETE FROM meta_lead_sheet_rows`)).rejects.toThrow();

    vi.stubEnv('AD_LEAD_SHEET_ENABLED', 'TRUE');
    as(pair.a.users.admin);
    expect([(await GET()).status, (await put(pair.a.users.admin)).status]).toEqual([404, 404]);
    const { id } = await arrive();
    expect([await state(id), await jobs(id)]).toEqual([undefined, []]);
    const [dto] = (await listLeads(pair.a.users.admin.context, {})).leads;
    expect('sheet' in dto).toBe(false);
  });

  it('switching it on needs what the CSV export needs; switching it off does not', async () => {
    await on();
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'admin','contacts.export')", [pair.a.accountId]);
    bodies = [];
    try {
      expect((await put(pair.a.users.admin)).status).toBe(403);
      expect(bodies).toEqual([]);
      expect((await put(pair.a.users.admin, { enabled: false })).status).toBe(200);
      expect((await rules(pair.a.accountId))[0].enabled).toBe(false);
      expect((await put(pair.a.users.owner)).status).toBe(200);
    } finally {
      await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [pair.a.accountId]);
    }
  });

  it('switched off while a lead waits: nothing goes to Google', async () => {
    await on();
    const { id } = await arrive();
    const google = await arrive();
    vi.stubEnv('AD_LEAD_SHEET_ENABLED', '');
    bodies = [];
    await run(id);
    vi.stubEnv('AD_LEAD_SHEET_ENABLED', 'true');
    vi.stubEnv('GOOGLE_SHEETS_ENABLED', '');
    await run(google.id);
    for (const lead of [id, google.id]) expect(await state(lead)).toEqual({ status: 'skipped', reason: 'disabled' });
    expect([bodies, await alerts()]).toEqual([[], []]);
  });

  it('writes the column names once and saves only a sheet Google shows', async () => {
    cells = [['My notes']];
    const saved = await put(pair.a.users.admin);
    expect(await saved.json()).toEqual({ connected: true, rules: [{ formId: FORM, enabled: true, spreadsheetId: SHEET, sheet: 'Leads', problem: null }] });
    const header = ['My notes', 'Lead ID', 'Lead created at', 'Form', 'Ad', 'Campaign', 'Full name', 'Phone', 'Need', 'Other answers'];
    expect(cells).toEqual([header]);
    await put(pair.a.users.admin);
    expect(cells).toEqual([header]);
    const [audit] = await q<{ m: string }>("SELECT metadata::text AS m FROM audit_logs WHERE account_id=$1 AND action='meta_leads.sheet_rule' LIMIT 1", [pair.a.accountId]);
    expect(audit.m).not.toContain(SHEET);

    await q('DELETE FROM meta_lead_sheet_rules WHERE account_id=$1', [pair.a.accountId]);
    const refused = async (patch: object = {}) => { const r = await put(pair.a.users.admin, patch); const b = await r.json(); expect(b.message).toMatch(/^[A-Z]/); return [r.status, b.error]; };
    expect(await refused({ sheet: 'Other' })).toEqual([400, 'tab_not_found']);
    expect(await refused({ spreadsheetId: 'x'.repeat(30) })).toEqual([400, 'sheet_not_found']);
    expect(await refused({ formId: '1' })).toEqual([404, 'form_not_found']);
    expect(await refused({ spreadsheetId: 'https://x' })).toEqual([400, 'invalid_rule']);
    fault = { on: 'header', status: 403 };
    expect(await refused()).toEqual([400, 'no_access']);
    fault = { on: 'header', status: 'network' };
    expect(await refused()).toEqual([502, 'google_unavailable']);
    cells = [];
    fault = { on: 'write', status: 400 };
    expect(await refused()).toEqual([400, 'no_room']);
    await q('DELETE FROM google_sheets_connections WHERE account_id=$1', [pair.a.accountId]);
    expect(await refused()).toEqual([400, 'not_connected']);
    expect(await rules(pair.a.accountId)).toEqual([]);
    // Switched off, nothing is asked of Google.
    expect((await put(pair.a.users.admin, { enabled: false })).status).toBe(200);
  });

  it('adds one row per lead, as text, whatever is delivered or run again', async () => {
    await on();
    const { id, lead } = await arrive();
    expect(await state(id)).toEqual({ status: 'queued', reason: null });
    await run(id);
    await store(lead); // Meta delivers it again, and the backfill reads it again
    await run(id);
    await run(id);
    expect(await state(id)).toEqual({ status: 'added', reason: null });
    expect(appends).toBe(1);
    expect(rowsOf(lead)).toEqual([[lead.id, expect.stringMatching(/^\d{4}-\d\d-\d\dT/), 'Spring form', 'Diwali', 'Festive', '=1+1', '+919812345678', '-5; @x', '']]);
    expect(bodies.find((b) => b.url.includes(':append'))!.url).toContain('valueInputOption=RAW');
    expect(await jobs(id)).toEqual([expect.objectContaining({ dedupe_key: `meta-lead-sheet:${pair.a.accountId}:${id}`, max_attempts: 8 })]);
    expect((await listLeads(pair.a.users.agent.context, {})).leads[0].sheet).toEqual({ status: 'added', reason: null });
    expect(await alerts()).toEqual([]);
  });

  it('adds one row when two workers run the job at the same time', async () => {
    await on();
    const { id, lead } = await arrive();
    await Promise.allSettled([run(id), run(id)]);
    if ((await state(id)).status !== 'added') await run(id, 2);
    expect(rowsOf(lead)).toHaveLength(1);
    expect(await state(id)).toEqual({ status: 'added', reason: null });
  });

  it('copies only leads from after the switch, of this form and this workspace', async () => {
    await on();
    const old = await arrive({ createdTime: metaTime(Date.now() - 2 * 3_600_000) }), other = await arrive({ formId: '42' }), foreign = await arrive({}, pair.b);
    for (const { id } of [old, other, foreign]) expect([await state(id), await jobs(id)]).toEqual([undefined, []]);
    // A job that names another workspace's lead finds nothing.
    const mine = await arrive();
    await handleLeadSheetJob(pair.b.accountId, { leadId: mine.id });
    expect([await state(mine.id), appends]).toEqual([{ status: 'queued', reason: null }, 0]);
  });

  it('an unclear answer never leads to a second row: found later means added', async () => {
    await on();
    const { id, lead } = await arrive();
    fault = { on: 'append', status: 'late' };
    await expect(run(id)).rejects.toThrow('not confirmed yet'); // an ordinary error, so the queue looks again later
    expect([await state(id), await intents(id)]).toEqual([{ status: 'unclear', reason: 'outcome_unknown' }, ['unknown']]);
    fault = null;
    // More than 2,000 rows came in between: the whole column is read.
    cells.push(...Array.from({ length: 2_500 }, (_, i) => [`other-${i}`]), cells.pop()!);
    await run(id, 2);
    expect([await state(id), await intents(id), appends]).toEqual([{ status: 'added', reason: null }, ['accepted'], 1]);
    expect(rowsOf(lead)).toHaveLength(1);
  });

  it('an unclear answer without a row waits for a person, and "send again" adds it once', async () => {
    await on();
    const { id, lead } = await arrive();
    fault = { on: 'append', status: 503 };
    await expect(run(id)).rejects.toThrow('not confirmed yet');
    fault = null;
    await expect(run(id, 2)).rejects.toThrow('not confirmed yet');
    // Not being able to look changes nothing, and neither does a rule that was switched off since.
    fault = { on: 'header', status: 404 };
    await expect(run(id, 3)).rejects.toThrow('not confirmed yet');
    fault = null;
    await expect(run(id, 8)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect([await state(id), appends]).toEqual([{ status: 'unclear', reason: 'outcome_unknown' }, 0]);
    const admin = { ...pair.a.users.admin.context, userId: pair.a.users.admin.userId };
    const { items } = await listNeedsReview(admin, { kind: 'lead_sheet' });
    expect(items).toEqual([expect.objectContaining({ kind: 'lead_sheet', can_send_again: true, contact: expect.objectContaining({ name: '=1+1' }) })]);
    await resolveNeedsReview(admin, items[0].id, 'send_again');
    await run(id);
    await run(id);
    expect([await state(id), rowsOf(lead).length, appends]).toEqual([{ status: 'added', reason: null }, 1, 1]);
  });

  it('"send again" for a row that is there after all adds nothing; "was sent" records it', async () => {
    await on();
    const admin = { ...pair.a.users.admin.context, userId: pair.a.users.admin.userId };
    for (const action of ['send_again', 'was_sent'] as const) {
      const { id, lead } = await arrive();
      fault = { on: 'append', status: 'late' };
      await expect(run(id, 8)).rejects.toBeInstanceOf(UncertainDispatchError);
      fault = null;
      const { items } = await listNeedsReview(admin, { kind: 'lead_sheet' });
      await q("UPDATE jobs SET status='failed' WHERE type='meta.lead_sheet' AND payload->>'leadId'=$1", [id]);
      await resolveNeedsReview(admin, items[0].id, action);
      expect((await jobs(id)).map((j) => j.dedupe_key)).toContain(`needs-review:${items[0].id}`);
      await run(id);
      expect([await state(id), rowsOf(lead).length], action).toEqual([{ status: 'added', reason: null }, 1]);
    }
  });

  it.each([
    ['the spreadsheet is gone', { on: 'header', status: 404 }, 'sheet_not_found'], ['access was withdrawn', { on: 'header', status: 403 }, 'no_access'],
    ['the tab is gone', { on: 'ids', status: 400 }, 'tab_not_found'], ['Google refuses the row', { on: 'append', status: 400 }, 'google_refused'],
    ['the Google connection was withdrawn', { on: 'token', status: 400 }, 'not_connected'],
  ] as const)('%s: a visible reason, no retry, one alert a day, and the lead stays', async (_name, what, reason) => {
    await on();
    forgetAccessToken(pair.a.accountId);
    fault = what;
    const first = await arrive(), second = await arrive();
    await run(first.id); // settles without throwing: the queue does not try again
    await run(second.id);
    for (const { id } of [first, second]) expect(await state(id)).toEqual({ status: 'failed', reason });
    const told = await alerts();
    expect(new Set(told.map((a) => a.user_id)).size).toBe(told.length); // once per owner and admin for both leads
    expect(told.length).toBeGreaterThan(0);
    expect(JSON.stringify(told)).not.toMatch(/9812345678|=1\+1/);
    as(pair.a.users.admin);
    expect((await (await GET()).json()).rules[0].problem).toBe(reason);
    expect((await listLeads(pair.a.users.admin.context, {})).leads).toHaveLength(2);
    expect(appends).toBe(0);
  });

  it('a disconnected Google account stops the copy at once, also with an access token still in memory', async () => {
    await on();
    const { id } = await arrive();
    await q('DELETE FROM google_sheets_connections WHERE account_id=$1', [pair.a.accountId]);
    bodies = [];
    await run(id);
    expect([await state(id), bodies]).toEqual([{ status: 'failed', reason: 'not_connected' }, []]);
  });

  it('a removed Lead ID column stops the copy until the sheet is saved again', async () => {
    await on();
    cells[0][0] = 'Number';
    const { id } = await arrive();
    await run(id);
    expect([await state(id), appends]).toEqual([{ status: 'failed', reason: 'columns_changed' }, 0]);
    expect((await (await put(pair.a.users.admin)).json()).rules[0].problem).toBeNull();
    const next = await arrive();
    await run(next.id);
    expect(await state(next.id)).toEqual({ status: 'added', reason: null });
  });

  it('a short fault or a busy Google is tried again, and says so after the last attempt', async () => {
    await on();
    const { id, lead } = await arrive();
    for (const what of [{ on: 'header', status: 503 }, { on: 'ids', status: 'network' }, { on: 'append', status: 429 }, { on: 'append', status: 401 }] as const) {
      fault = what;
      await expect(run(id)).rejects.toThrow('google_unavailable');
      expect(await state(id)).toEqual({ status: 'queued', reason: null });
    }
    fault = null;
    await run(id, 5);
    expect([await state(id), rowsOf(lead).length]).toEqual([{ status: 'added', reason: null }, 1]);
    const last = await arrive();
    fault = { on: 'header', status: 500 };
    await expect(run(last.id, 8)).rejects.toThrow('google_unavailable');
    expect(await state(last.id)).toEqual({ status: 'failed', reason: 'google_unavailable' });
  });

  it('a lead deleted, or a rule switched off or removed, while it waits is not copied', async () => {
    await on();
    const erased = await arrive(), off = await arrive(), gone = await arrive();
    await deleteLead({ accountId: pair.a.accountId, userId: pair.a.users.admin.userId }, erased.id);
    await run(erased.id);
    await put(pair.a.users.admin, { enabled: false });
    await run(off.id);
    expect((await remove(pair.a.users.admin)).status).toBe(200);
    await run(gone.id);
    expect([await state(erased.id), await state(off.id), await state(gone.id)].map((s) => s.reason)).toEqual(['lead_erased', 'rule_disabled', 'no_rule']);
    expect([appends, await alerts()]).toEqual([0, []]);
  });
});
