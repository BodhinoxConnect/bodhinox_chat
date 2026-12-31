// The message log (v1.3-n) on a real PostgreSQL: where each message came from, who may see it, keyset
// paging and the CSV export through report_runs and runReportJob. Storage is a stub that keeps the bytes.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => ({ done: new Map<string, string>(), starts: 0 }));
vi.mock('@/lib/analytics/report-storage', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/report-storage')>()),
  reportFileSink: (_account: string, key: string) => {
    files.starts += 1;
    const chunks: Buffer[] = [];
    return {
      write: async (chunk: Uint8Array) => { chunks.push(Buffer.from(chunk)); },
      finish: async () => { const all = Buffer.concat(chunks); files.done.set(key, all.toString('utf8')); return all.byteLength; },
      abort: async () => {},
    };
  },
  deleteReportFile: async (_account: string, key: string) => { files.done.delete(key); },
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { parseRange } from '@/lib/analytics/range';
import { createShare, openShare, peekShare } from '@/lib/analytics/report-shares';
import { openReportDownload, runReportJob, runReportSweep } from '@/lib/analytics/reports';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { GET } from '@/app/api/analytics/message-log/route';
import { MESSAGE_LOG_SOURCES } from './message-log-config';
import { listMessageLog, type MessageLogFilter, type MessageLogItem } from './message-log';
import { buildMessageLogExport } from './message-log-export';
import { listMessageLogExports, requestMessageLogExport, type MessageLogExportInput } from './message-log-request';

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
  (await fixtureOwnerPool().query(sql, params)).rows as T[];
const WEEK = { preset: '7d' };
const PHONE_A = `9198${String(Date.now()).slice(-8)}`;
let a: TenantFixture, b: TenantFixture;
let secondNumber = '';
let second = { contact: '', conversation: '' };

const filter = (over: Partial<MessageLogFilter> = {}): MessageLogFilter => {
  const range = parseRange(WEEK, 'UTC');
  return { from: range.from, to: range.to, channel: null, whatsappConfigId: null, source: null, status: null, contactIds: null, cursor: null, limit: 100, ...over };
};
const list = (user: FixtureUser, over: Partial<MessageLogFilter> = {}, accountId = user.context.accountId) =>
  withTenant(user.context, (tx) => listMessageLog(tx, { accountId, masked: false }, filter(over)));
const ids = (page: { messages: MessageLogItem[] }) => page.messages.map((m) => m.id);
const input = (over: Partial<MessageLogExportInput> = {}): MessageLogExportInput =>
  ({ range: WEEK, channel: null, numberId: null, source: null, status: null, phone: null, includeText: false, ...over });
const actor = (fixture: TenantFixture) => ({ ...fixture.users.owner.context, userId: fixture.users.owner.userId, role: 'owner' as const });
const keyOf = (fixture: TenantFixture, id: string) => `${fixture.accountId}/reports/${id}.csv`;
/** Cells of the file's data lines; every cell is quoted and the test data holds no quotes or line breaks. */
const dataRows = (csv: string) => csv.split('\r\n').slice(1, -1).map((line) => line.slice(1, -1).split('","'));

let minute = 0;
async function outbound(fixture: TenantFixture, conversation: string, values: Record<string, unknown>): Promise<string> {
  minute += 1;
  const row: Record<string, unknown> = { account_id: fixture.accountId, conversation_id: conversation, sender_type: 'agent', content_type: 'text',
    content_text: `PRIVATE-TEXT ${minute}`, status: 'sent', created_at: new Date(Date.now() - minute * 60_000), ...values };
  const keys = Object.keys(row);
  const [created] = await q<{ id: string }>(`INSERT INTO messages(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`,
    Object.values(row));
  return created.id;
}

describe.skipIf(!fixtureDatabaseUrls())('message log on PostgreSQL', { timeout: 120_000 }, () => {
  const expected = new Map<string, string>();

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'msglog' }));
    for (const [fixture, phone] of [[a, PHONE_A], [b, '447700900123']] as const)
      await q('UPDATE contacts SET phone=$2 WHERE id=$1', [fixture.contactId, phone]);
    const owner = a.users.owner.userId;
    const [ig] = await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'msglogshop','unused',ARRAY['instagram_business_basic'],$3) RETURNING id`, [a.accountId, `88${Date.now()}`, owner]);
    const [igChat] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id)
      VALUES($1,$2,$3,'instagram',$4) RETURNING id`, [a.accountId, owner, a.contactId, ig.id]);
    const chat = a.conversationId;
    const campaign = JSON.stringify({ broadcast_id: a.broadcastId, broadcast_name: 'Diwali' });
    const seeded: [string, string, Record<string, unknown>][] = [
      ['campaign', chat, { content_type: 'template', template_name: 'offer', interactive_payload: campaign, status: 'failed', error_code: 131047 }],
      ['ai', chat, { sender_type: 'bot', ai_generated: true, pricing_category: 'service', pricing_billable: false }],
      ['phone_app', chat, { coexistence_origin: 'echo' }],
      ['phone_app', igChat.id, { interactive_payload: JSON.stringify({ ig: { external_echo: true } }) }],
      ['phone_app', chat, { interactive_payload: JSON.stringify({ messenger: { external_echo: true } }) }],
      ['api', chat, { interactive_payload: JSON.stringify({ sent_via: 'api' }) }],
      ['automation', chat, { sender_type: 'bot' }],
      ['team', chat, { sender_id: owner }],
      ['system', chat, { status: 'unknown' }],
    ];
    for (const [source, conversation, values] of seeded) expected.set(await outbound(a, conversation, values), source);

    // A second number with its own chat, assigned to the workspace's admin.
    const [config] = await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'unused','connected',false) RETURNING id`, [a.accountId, owner, `mlog${Date.now()}`, `mlogwaba${Date.now()}`]);
    secondNumber = config.id;
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'=Second') RETURNING id",
      [a.accountId, owner, `9197${String(Date.now()).slice(-8)}`]);
    const [conversation] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id)
      VALUES($1,$2,$3,$4,$5) RETURNING id`, [a.accountId, owner, contact.id, secondNumber, a.users.admin.userId]);
    second = { contact: contact.id, conversation: conversation.id };
    expected.set(await outbound(a, second.conversation, { sender_id: a.users.admin.userId }), 'team');
    await outbound(b, b.conversationId, { sender_id: b.users.owner.userId });
  });

  beforeEach(() => vi.stubEnv('MESSAGE_LOG_ENABLED', 'true'));

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a && b) {
      const accounts = [a.accountId, b.accountId];
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accounts]);
      await q('DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[])', [accounts]);
      await cleanupTenants(accounts);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('names the source of every outgoing message, filters by it, and never lists a customer message', async () => {
    const all = await list(a.users.owner);
    expect(new Map(all.messages.map((m) => [m.id, m.source]))).toEqual(expected);
    expect(all.next_cursor).toBeNull();
    for (const source of MESSAGE_LOG_SOURCES)
      expect(ids(await list(a.users.owner, { source })).sort(), source).toEqual([...expected].filter(([, s]) => s === source).map(([id]) => id).sort());
    const by = (source: string) => all.messages.find((m) => m.source === source)!;
    expect(by('campaign')).toMatchObject({ campaign: { id: a.broadcastId, name: 'Diwali' }, failure: { code: 131047, reason: 'window_closed' }, template_name: 'offer' });
    expect(by('ai')).toMatchObject({ pricing: { category: 'service', billable: false }, sender_name: null });
    expect(by('system').failure).toMatchObject({ code: null, reason: 'outcome_unclear' });
    expect(all.messages.filter((m) => m.source === 'team').every((m) => m.sender_name)).toBe(true);
    expect(JSON.stringify(all)).not.toContain('PRIVATE-TEXT');
    expect(ids(await list(a.users.owner, { status: 'failed' }))).toEqual([by('campaign').id]);
    expect((await list(a.users.owner, { channel: 'instagram' })).messages.map((m) => m.number?.label)).toEqual(['@msglogshop']);
    expect((await list(a.users.owner, { whatsappConfigId: secondNumber })).messages).toHaveLength(1);
  });

  it("never shows another workspace's messages, with its cursor, contact, number or account id", async () => {
    const own = await list(b.users.owner);
    expect(own.messages).toHaveLength(1);
    const [first] = (await list(a.users.owner, { limit: 1 })).messages;
    const cursor = { at: new Date(Date.parse(first.at) + 1000).toISOString().replace('Z', '000Z'), id: first.id };
    expect(ids(await list(b.users.owner, { cursor }))).toEqual(ids(own));
    expect((await list(b.users.owner, { contactIds: [a.contactId] })).messages).toEqual([]);
    expect((await list(b.users.owner, { whatsappConfigId: secondNumber })).messages).toEqual([]);
    // RLS alone, with A's account id in the query.
    expect((await list(b.users.owner, {}, a.accountId)).messages).toEqual([]);
  });

  it('limits an agent to the chats they may open, and to their numbers', async () => {
    const agent = a.users.agent;
    expect((await list(agent)).messages).toHaveLength(expected.size);
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [a.accountId]);
    try {
      const seen = (await list(agent)).messages;
      expect(seen).toHaveLength(expected.size - 1);
      expect(seen.some((m) => m.conversation_id === second.conversation)).toBe(false);
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
    }
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [a.accountId, agent.userId, secondNumber]);
    try {
      expect((await list(agent)).messages.map((m) => m.conversation_id)).toEqual([second.conversation]);
    } finally {
      await q('DELETE FROM member_channel_grants WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
    }
  });

  it('through the route: exact number search, masked numbers with no search, and at most 90 days', async () => {
    const get = async (user: FixtureUser, query: string) => GET(await signedRequest(user, 'GET', `/api/analytics/message-log?${query}`));
    const found = await get(a.users.agent, `preset=7d&phone=${encodeURIComponent(`+${PHONE_A}`)}`);
    expect(found.status).toBe(200);
    const body = await found.json() as { messages: MessageLogItem[]; masked: boolean; canExport: boolean };
    expect(body).toMatchObject({ masked: false, canExport: false });
    expect(body.messages).toHaveLength(expected.size - 1);
    expect((await (await get(a.users.owner, 'preset=7d&phone=919000000001')).json()).messages).toEqual([]);
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a.accountId, a.users.agent.userId]);
    try {
      const masked = await (await get(a.users.agent, 'preset=7d')).text();
      expect(JSON.parse(masked).masked).toBe(true);
      expect(masked).not.toContain(PHONE_A);
      expect((await get(a.users.agent, `preset=7d&phone=${PHONE_A}`)).status).toBe(403);
    } finally {
      await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1', [a.accountId]);
    }
    const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    expect((await get(a.users.owner, `preset=custom&from=${day(89)}&to=${day(0)}`)).status).toBe(200);
    expect((await get(a.users.owner, `preset=custom&from=${day(90)}&to=${day(0)}`)).status).toBe(400);
  });

  it('pages through 120 messages of the same microsecond without a gap or a repeat', async () => {
    const at = '2026-03-03T03:03:03.123456Z';
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
      SELECT $1,$2,'bot','text','same','sent',$3::timestamptz FROM generate_series(1,120)`, [b.accountId, b.conversationId, at]);
    const { decodeMessageLogCursor } = await import('./message-log');
    const seen: string[] = [];
    let cursor: MessageLogFilter['cursor'] = null;
    const sizes: number[] = [];
    do {
      const page = await list(b.users.owner, { from: new Date('2026-03-01T00:00:00Z'), to: new Date('2026-03-05T00:00:00Z'), limit: 50, cursor });
      seen.push(...ids(page));
      sizes.push(page.messages.length);
      cursor = decodeMessageLogCursor(page.next_cursor);
    } while (cursor && sizes.length < 10);
    expect(sizes).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);
  });

  it('reads a bounded window per statement and goes on from it: nothing is missed, repeated or invented', async () => {
    const step = (over: Partial<MessageLogFilter>, budgetMs: number) =>
      withTenant(a.users.owner.context, (tx) => listMessageLog(tx, { accountId: a.accountId, masked: false }, filter(over), { scanRows: 2, budgetMs }));
    const { decodeMessageLogCursor } = await import('./message-log');
    for (const over of [{}, { source: 'campaign' }, { status: 'unknown' }, { whatsappConfigId: secondNumber }, { contactIds: [second.contact] }] as Partial<MessageLogFilter>[]) {
      const want = ids(await list(a.users.owner, over));
      expect(ids(await step({ ...over, limit: 1 }, 10_000)), JSON.stringify(over)).toEqual(want.slice(0, 1));
      // No time left after one statement: each answer holds one window's matches and a cursor.
      const seen: string[] = [];
      let cursor: MessageLogFilter['cursor'] = null;
      let steps = 0;
      do {
        const page = await step({ ...over, limit: 1, cursor }, 0);
        seen.push(...ids(page));
        cursor = decodeMessageLogCursor(page.next_cursor);
        steps += 1;
      } while (cursor && steps < 50);
      expect(seen, JSON.stringify(over)).toEqual(want);
    }
    // Searched within the time budget, no match at all ends without a cursor.
    expect(await step({ status: 'sending' }, 10_000)).toEqual({ messages: [], next_cursor: null });
  });

  it('a file is downloaded only with contacts.export and contact_export, and is never shared', async () => {
    const run = await requestMessageLogExport(actor(a), input());
    await runReportJob(a.accountId, { reportId: run.id });
    const admin = { ...a.users.admin.context, userId: a.users.admin.userId, role: 'admin' as const };
    expect(await openReportDownload(admin, run.id)).toMatchObject({ objectKey: keyOf(a, run.id) });
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'admin','contacts.export',$2)", [a.accountId, a.users.owner.userId]);
    try {
      await expect(openReportDownload(admin, run.id)).rejects.toMatchObject({ status: 403 });
      expect(await openReportDownload(actor(a), run.id)).toMatchObject({ format: 'csv' });
    } finally {
      await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [a.accountId]);
    }
    // The same after a downgrade to a plan without contact export.
    const plan = `msglog_${randomUUID().slice(0, 8)}`;
    await q("INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Small',904,'{\"advanced_reports\":true}','{}')", [plan]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [a.accountId, plan]);
    try {
      await expect(openReportDownload(actor(a), run.id)).rejects.toMatchObject({ status: 402 });
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
    await expect(createShare(actor(a), run.id, { minRole: 'admin', expiresInHours: 1 })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // A share row made some other way does not open either.
    const [share] = await q<{ id: string }>(`INSERT INTO report_shares(account_id,report_run_id,min_role,created_by,expires_at)
      VALUES($1,$2,'admin',$3,now() + interval '1 hour') RETURNING id`, [a.accountId, run.id, a.users.owner.userId]);
    await expect(openShare(actor(a), share.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(peekShare(actor(a), share.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('exports exactly the list, without text, phone filter or content in the run, job and audit rows', async () => {
    const run = await requestMessageLogExport(actor(a), input({ phone: `+${PHONE_A}` }));
    expect(run).toMatchObject({ status: 'queued', include_text: false });
    expect(Date.parse(run.expires_at) - Date.parse(run.created_at)).toBe(7 * 86_400_000);
    const [job] = await q<{ type: string; payload: unknown }>("SELECT type, payload FROM jobs WHERE tenant_id=$1 AND payload->>'reportId'=$2", [a.accountId, run.id]);
    expect(job).toEqual({ type: 'analytics.report', payload: { reportId: run.id } });
    const stored = JSON.stringify([
      await q('SELECT * FROM report_runs WHERE id=$1', [run.id]),
      await q("SELECT * FROM audit_logs WHERE account_id=$1 AND action='analytics.message_log_export_requested' AND resource_id=$2", [a.accountId, run.id]),
    ]);
    expect(stored).toContain('"phone_filter":true');
    expect(stored).not.toContain(PHONE_A);
    expect(stored).not.toContain('PRIVATE-TEXT');

    await runReportJob(a.accountId, { reportId: run.id });
    const csv = files.done.get(keyOf(a, run.id))!;
    const page = await list(a.users.owner, { contactIds: [a.contactId] });
    expect(dataRows(csv).map((cells) => cells.at(-1))).toEqual(ids(page));
    expect(csv).not.toContain('PRIVATE-TEXT');
    const [ready] = await q<Record<string, unknown>>('SELECT status,row_count,truncated,object_key,byte_size::int AS byte_size FROM report_runs WHERE id=$1', [run.id]);
    expect(ready).toEqual({ status: 'ready', row_count: page.messages.length, truncated: false, object_key: keyOf(a, run.id), byte_size: Buffer.byteLength(csv) });
    expect((await listMessageLogExports(actor(a)))[0]).toMatchObject({ id: run.id, status: 'ready', row_count: page.messages.length });

    // The same job again: the row stays ready under the same key.
    await runReportJob(a.accountId, { reportId: run.id });
    expect((await q('SELECT status, object_key FROM report_runs WHERE id=$1', [run.id]))[0]).toEqual({ status: 'ready', object_key: keyOf(a, run.id) });
  });

  it('includes the text only when asked, and keeps a formula in a name harmless', async () => {
    const run = await requestMessageLogExport(actor(a), input({ includeText: true }));
    await runReportJob(a.accountId, { reportId: run.id });
    const csv = files.done.get(keyOf(a, run.id))!;
    expect(dataRows(csv)).toHaveLength(expected.size);
    expect(dataRows(csv).every((cells) => cells.at(-1)!.startsWith('PRIVATE-TEXT'))).toBe(true);
    expect(csv).toContain(`"'=Second"`);
    expect(csv).not.toContain('"=Second"');
  });

  it('erasing a contact refuses the finished exports at once and the next sweep deletes their files, in that workspace only', async () => {
    const [mine, theirs] = [await requestMessageLogExport(actor(a), input()), await requestMessageLogExport(actor(b), input())];
    await runReportJob(a.accountId, { reportId: mine.id });
    await runReportJob(b.accountId, { reportId: theirs.id });
    const [other] = await q<{ id: string }>(`INSERT INTO report_runs(account_id,kind,format,params,requested_by,status,object_key)
      VALUES($1,'campaign_daily','csv','{}',$2,'ready',$3) RETURNING id`, [a.accountId, a.users.owner.userId, keyOf(a, randomUUID())]);
    const [gone] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Erase me') RETURNING id",
      [a.accountId, a.users.owner.userId, `9197${String(Date.now()).slice(-8)}`]);
    expect(await openReportDownload(actor(a), mine.id)).toMatchObject({ format: 'csv' });
    expect(await runContactErasure(a.accountId, { contactId: gone.id })).toMatchObject({ contacts: 1 });
    await expect(openReportDownload(actor(a), mine.id)).rejects.toMatchObject({ code: 'not_ready' });
    for (const fixture of [a, b]) await runReportSweep(fixture.accountId);
    expect(files.done.has(keyOf(a, mine.id))).toBe(false);
    expect(files.done.has(keyOf(b, theirs.id))).toBe(true);
    const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM report_runs WHERE id=$1', [id]))[0].status;
    expect([await status(mine.id), await status(theirs.id), await status(other.id)]).toEqual(['expired', 'ready', 'ready']);
  });

  it('finishes early and marked truncated at the row cap and at the time budget', async () => {
    const range = parseRange(WEEK, 'UTC');
    const params = { from: range.startDay, to: range.endDay, timezone: 'UTC',
      log: { channel: null, numberId: null, source: null, status: null, contactIds: null, includeText: false } };
    const all = ids(await list(a.users.owner));
    const build = async (over: Parameters<typeof buildMessageLogExport>[4]) => {
      const id = randomUUID();
      const built = await buildMessageLogExport(a.accountId, id, params, new Date(), over);
      return { built, rows: dataRows(files.done.get(keyOf(a, id))!).map((cells) => cells.at(-1)) };
    };
    const capped = await build({ maxRows: 5, chunk: 2 });
    expect(capped.built).toMatchObject({ rowCount: 5, truncated: true });
    expect(capped.rows).toEqual(all.slice(0, 5));
    // Exactly the cap with nothing left is complete, and small chunks change nothing.
    const exact = await build({ maxRows: all.length, chunk: 2 });
    expect(exact.built.truncated).toBe(false);
    expect(exact.rows).toEqual(all);
    // Filtered, with windows smaller than the gaps between matches and the cap met exactly.
    const id = randomUUID();
    const team = ids(await list(a.users.owner, { source: 'team' }));
    const sparse = await buildMessageLogExport(a.accountId, id, { ...params, log: { ...params.log, source: 'team' } }, new Date(), { maxRows: team.length, chunk: 1, scanRows: 2 });
    expect(sparse).toMatchObject({ rowCount: team.length, truncated: false });
    expect(dataRows(files.done.get(keyOf(a, id))!).map((cells) => cells.at(-1))).toEqual(team);
    let clock = 0;
    const slow = await build({ chunk: 3, budgetMs: 1, now: () => (clock += 1) });
    expect(slow.built).toMatchObject({ rowCount: 3, truncated: true });
  });

  it("keeps runs inside their workspace: B cannot see, build or name A's", async () => {
    const run = await requestMessageLogExport(actor(a), input());
    const seen = await withTenant(b.users.owner.context, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM report_runs WHERE id=${run.id}::uuid`);
    expect(seen).toEqual([]);
    expect((await listMessageLogExports(actor(b))).some((r) => r.id === run.id)).toBe(false);
    const starts = files.starts;
    await runReportJob(b.accountId, { reportId: run.id });
    expect(files.starts).toBe(starts);
    expect((await q('SELECT status FROM report_runs WHERE id=$1', [run.id]))[0]).toEqual({ status: 'queued' });
    const named = await requestMessageLogExport(actor(b), input({ phone: PHONE_A, numberId: secondNumber }));
    const [row] = await q<{ params: { log: { contactIds: string[] } } }>('SELECT params FROM report_runs WHERE id=$1', [named.id]);
    expect(row.params.log.contactIds).toEqual([]);
    await runReportJob(b.accountId, { reportId: named.id });
    expect(dataRows(files.done.get(keyOf(b, named.id))!)).toEqual([]);
    await runReportJob(a.accountId, { reportId: run.id });
  });

  it('with the switch off nothing is asked for, built or downloaded; with it on a download is audited', async () => {
    const ready = await requestMessageLogExport(actor(a), input());
    await runReportJob(a.accountId, { reportId: ready.id });
    const queued = await requestMessageLogExport(actor(a), input());
    const runs = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM report_runs WHERE account_id=$1', [a.accountId]))[0].n;
    const before = await runs();
    const starts = files.starts;
    vi.stubEnv('MESSAGE_LOG_ENABLED', '');
    await expect(requestMessageLogExport(actor(a), input())).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(await runs()).toBe(before);
    await runReportJob(a.accountId, { reportId: queued.id });
    expect((await q('SELECT status, error FROM report_runs WHERE id=$1', [queued.id]))[0]).toEqual({ status: 'failed', error: 'invalid_request' });
    expect(files.starts).toBe(starts);
    await expect(openReportDownload(actor(a), ready.id)).rejects.toMatchObject({ code: 'not_found' });
    vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
    const download = await openReportDownload(actor(a), ready.id);
    expect(download).toMatchObject({ objectKey: keyOf(a, ready.id), format: 'csv' });
    expect(download.filename).toMatch(/^message-log_.*\.csv$/);
    expect(await q("SELECT user_id FROM audit_logs WHERE account_id=$1 AND action='analytics.report_downloaded' AND resource_id=$2", [a.accountId, ready.id]))
      .toEqual([{ user_id: a.users.owner.userId }]);
  });

  it('refuses a 91-day export and an agent, and the database takes the new kind but no unknown one', async () => {
    const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    await expect(requestMessageLogExport(actor(a), input({ range: { preset: 'custom', from: day(90), to: day(0) } }))).rejects.toThrow(/too long/i);
    await expect(requestMessageLogExport({ ...actor(a), userId: a.users.agent.userId, role: 'agent' }, input())).rejects.toMatchObject({ code: 'not_found' });
    const insert = (kind: string) => q(`INSERT INTO report_runs(account_id,kind,format,params,requested_by,email_requested,expires_at)
      VALUES($1,$2,'csv','{}',$3,false,now()) RETURNING kind`, [b.accountId, kind, b.users.owner.userId]);
    for (const kind of ['campaign_daily', 'ads_summary', 'call_summary', 'message_log', 'ticket_summary']) expect(await insert(kind)).toEqual([{ kind }]);
    await expect(insert('everything')).rejects.toThrow(/report_runs_kind_check/);
  });
});
