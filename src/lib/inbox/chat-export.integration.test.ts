// v3.0-f on PostgreSQL, the web side: who may export a chat, what the file holds, and what is recorded. The worker side is in
// src/lib/jobs/chat-export.integration.test.ts. Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import JSZip from 'jszip';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { setMemberChannels } from './channel-access';
import {
  CHAT_EXPORT_JOB, exportConversationV2, listChatExports, openChatExportDownload, requestChatExport, type ChatExportActor,
} from './chat-export';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), agent2A = randomUUID(), maskedA = randomUUID(), limitedA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, agent2A, maskedA, limitedA, ownerB];
const actor = (accountId: string, userId: string, role: ChatExportActor['role']) => ({ accountId, userId, role });
const asAdmin = actor(A, adminA, 'admin'), asAgent = actor(A, agentA, 'agent'), asAgent2 = actor(A, agent2A, 'agent');
const asMasked = actor(A, maskedA, 'agent'), asLimited = actor(A, limitedA, 'agent'), asB = actor(B, ownerB, 'owner');
const seed = String(Date.now()).slice(-8);
const PHONE = `+9198${seed}`;
let owner: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];

async function chat(assignee: string | null = null, whatsappConfig: string | null = null): Promise<string> {
  const contact = await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [A, ownerA, `9197${seed}${String(++serial).padStart(2, '0')}`, 'Ravi Kumar']);
  return (await one(`INSERT INTO conversations(account_id,user_id,contact_id,status,assigned_agent_id,whatsapp_config_id,last_message_text,last_message_at)
    VALUES($1,$2,$3,'open',$4,$5,'newest',now()) RETURNING id`, [A, ownerA, contact.id, assignee, whatsappConfig])).id;
}
const message = async (conversationId: string, text: string, at = '2026-11-10T06:00:00Z', hidden = false): Promise<string> => (await one(
  `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at,hidden_at,hidden_by)
   VALUES($1,$2,'customer','text',$3,'delivered',$4,$5,$6) RETURNING id`, [A, conversationId, text, at, hidden ? at : null, hidden ? adminA : null])).id;
async function exported(who: ChatExportActor, conversationId: string, input: { format?: string; from?: string; to?: string } = {}) {
  const file = await withTenant(who, (tx) => exportConversationV2(tx, who, conversationId, { format: 'csv', ...input }));
  if (input.format !== 'xlsx') return new TextDecoder().decode(file.bytes);
  const zip = await JSZip.loadAsync(file.bytes);
  return (await Promise.all(Object.keys(zip.files).filter((f) => /^xl\/(worksheets\/sheet[^/]*|sharedStrings)\.xml$/.test(f)).map((f) => zip.file(f)!.async('string')))).join('\n');
}
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error as { code?: string }).code ?? String(error));
/** The rows a member sees through row-level security alone. */
const visibleRows = (who: TenantContext) => withTenant(who, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM chat_exports`).then((r) => r.map((x) => x.id));
const makeReady = (id: string) => q(`UPDATE chat_exports SET status='ready', object_key=$2, masked=false, includes_hidden=false, message_count=1, finished_at=now(),
  expires_at=now()+interval '24 hours' WHERE id=$1`, [id, `${A}/chat-exports/${id}.csv`]);

describe('chat export v2, web side (v3.0-f)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Export test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Export A',$2),($3,'Export B',$4)", [A, ownerA, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES ($1,$2,'owner',false),($1,$3,'admin',false),
      ($1,$4,'agent',false),($1,$5,'agent',false),($1,$6,'agent',true),($1,$7,'agent',false),($8,$9,'owner',false)`,
      [A, ownerA, adminA, agentA, agent2A, maskedA, limitedA, B, ownerB]);
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Asia/Kolkata') ON CONFLICT (account_id) DO UPDATE SET timezone='Asia/Kolkata'", [A]);
  });
  beforeEach(() => {
    vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', '');
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'https://test-only.invalid');
    vi.stubEnv('SMTP_URL', '');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  }, 60_000);

  it('keeps workspaces apart on every path', async () => {
    const c = await chat();
    await message(c, 'hello');
    const { id } = await requestChatExport(asAgent, c, { format: 'csv' });
    await makeReady(id);
    expect(await code(exported(asB, c))).toBe('not_found');
    expect(await code(requestChatExport(asB, c, { format: 'csv' }))).toBe('not_found');
    expect(await code(openChatExportDownload(asB, id))).toBe('not_found');
    expect(await visibleRows(asB)).toEqual([]);
    expect(await listChatExports(asB)).toEqual([]);
    expect(await openChatExportDownload(asAgent, id)).toEqual({
      objectKey: `${A}/chat-exports/${id}.csv`, fileName: 'ravi-kumar.csv', contentType: 'text/csv; charset=utf-8',
    });
    expect((await one("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='conversation.export_downloaded' AND resource_id=$2", [A, id])).metadata)
      .toEqual({ conversationId: c, format: 'csv', media: false, messages: 1 });
  });

  it("keeps a member's exports from everyone else in the workspace, admins included", async () => {
    const c = await chat();
    const { id } = await requestChatExport(asAgent, c, { format: 'txt' });
    await makeReady(id);
    for (const other of [asAgent2, asAdmin]) {
      expect(await code(openChatExportDownload(other, id))).toBe('not_found');
      expect(await listChatExports(other, c)).toEqual([]);
      expect(await visibleRows(other)).not.toContain(id);
    }
    expect((await listChatExports(asAgent, c)).map((e) => [e.id, e.status])).toEqual([[id, 'ready']]);
    expect(await visibleRows(asAgent)).toContain(id);
  });

  it('follows the chats an agent may see: assignment and channel', async () => {
    const c = await chat(agentA);
    await message(c, 'assigned');
    try {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
      expect(await exported(asAgent, c)).toContain('assigned');
      expect(await code(exported(asAgent2, c))).toBe('not_found');
      expect(await code(requestChatExport(asAgent2, c, { format: 'csv' }))).toBe('not_found');
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
    const numbers = await Promise.all([1, 2].map(async (n) => (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,'enc','connected',$4) RETURNING id`, [A, ownerA, `pn-${seed}-${n}`, n === 1])).id as string));
    await setMemberChannels(asAdmin, limitedA, { mode: 'selected', whatsapp: [numbers[0]], instagram: [] });
    const open = await chat(null, numbers[0]), closed = await chat(null, numbers[1]);
    expect(await code(exported(asLimited, open))).toBeNull();
    expect(await code(exported(asLimited, closed))).toBe('not_found');
    expect(await code(requestChatExport(asLimited, closed, { format: 'csv' }))).toBe('not_found');
  });

  it('masks numbers for a masked member in every format', async () => {
    const c = await chat();
    await message(c, `call me on ${PHONE}`);
    for (const format of ['csv', 'txt', 'xlsx']) {
      expect(await exported(asMasked, c, { format }), format).not.toContain(PHONE.slice(1));
      expect(await exported(asAgent, c, { format }), format).toContain(PHONE);
    }
  });

  it('leaves out messages hidden from the team for an agent, not for an admin', async () => {
    const c = await chat();
    await message(c, 'shown');
    await message(c, 'hidden words', '2026-11-10T06:01:00Z', true);
    const forAgent = await exported(asAgent, c);
    expect(forAgent).toContain('shown');
    expect(forAgent).not.toContain('hidden words');
    expect(await exported(asAdmin, c)).toContain('hidden words');
  });

  it('covers whole local days, both ends included', async () => {
    const c = await chat();
    // India midnight is 18:30 UTC the day before.
    await message(c, 'm-before', '2026-11-09T18:29:59.999Z');
    await message(c, 'm-first', '2026-11-09T18:30:00Z');
    await message(c, 'm-last', '2026-11-11T18:29:59.999Z');
    await message(c, 'm-after', '2026-11-11T18:30:00Z');
    const found = async (input: { from?: string; to?: string }) => (await exported(asAgent, c, input)).match(/m-[a-z]+/g);
    expect(await found({ from: '2026-11-10', to: '2026-11-11' })).toEqual(['m-first', 'm-last']);
    expect(await found({ from: '2026-11-12' })).toEqual(['m-after']);
    expect(await found({ to: '2026-11-09' })).toEqual(['m-before']);
    expect(await found({})).toHaveLength(4);
    expect(await code(exported(asAgent, c, { from: '2026-11-12', to: '2026-11-11' }))).toBe('invalid_request');
    expect(await code(exported(asAgent, c, { format: 'pdf' }))).toBe('invalid_request');
  });

  it('sends a chat of more than 10,000 messages to the prepared export', async () => {
    const c = await chat();
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
      SELECT $1,$2,'customer','text','n'||n,'delivered',timestamptz '2026-11-01T00:00:00Z' + n * interval '1 minute' FROM generate_series(1,10001) n`, [A, c]);
    expect(await code(exported(asAgent, c))).toBe('too_large');
    expect((await exported(asAgent, c, { from: '2026-11-02' })).split('\r\n').length).toBeLessThan(10_001);
    // Without file storage nothing can be prepared, so the newest 10,000 are sent and the file says so.
    vi.stubEnv('S3_BUCKET', '');
    const newest = (await exported(asAgent, c)).trimEnd().split('\r\n');
    expect(newest).toHaveLength(10_002);
    expect(newest[1]).toContain('"n2"');
    expect(newest.at(-1)).toContain('Only the latest 10000 messages are included');
    expect((await exported(asAgent, c, { format: 'txt' })).trimEnd().split('\n').at(-1)).toBe('Only the latest 10000 messages are included');
  });

  it('records a request, its job and its audit row together, and allows three waiting', async () => {
    const c = await chat();
    const item = await requestChatExport(asAgent2, c, { format: 'xlsx', from: '2026-11-01', to: '2026-11-02', media: true });
    expect(item).toMatchObject({ conversationId: c, format: 'xlsx', from: '2026-11-01', to: '2026-11-02', media: true, email: false, status: 'queued' });
    const jobs = (await q("SELECT type, tenant_id, payload FROM jobs WHERE payload->>'exportId'=$1", [item.id])).rows;
    expect(jobs).toEqual([{ type: CHAT_EXPORT_JOB, tenant_id: A, payload: { exportId: item.id } }]);
    const audits = (await q('SELECT action, user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2', [A, item.id])).rows;
    expect(audits).toEqual([{ action: 'conversation.export_requested', user_id: agent2A,
      metadata: { conversationId: c, format: 'xlsx', from: '2026-11-01', to: '2026-11-02', media: true, email: false } }]);

    // Three more at once cannot pass the limit together.
    const more = await Promise.all([1, 2, 3].map(() => code(requestChatExport(asAgent2, c, { format: 'csv' }))));
    expect(more.sort()).toEqual([null, null, 'too_many_pending'].sort());
    expect((await one("SELECT count(*)::int AS n FROM chat_exports WHERE requested_by=$1", [agent2A])).n).toBe(3);
    expect((await one("SELECT count(*)::int AS n FROM jobs WHERE type=$1 AND tenant_id=$2 AND payload->>'exportId' IN (SELECT id::text FROM chat_exports WHERE requested_by=$3)",
      [CHAT_EXPORT_JOB, A, agent2A])).n).toBe(3);
  });

  it('refuses a request this server cannot carry out, and records nothing', async () => {
    const c = await chat();
    const rows = async () => (await one('SELECT count(*)::int AS n FROM chat_exports WHERE conversation_id=$1', [c])).n;
    expect(await code(requestChatExport(asAgent, c, { format: 'csv', email: true }))).toBe('email_unavailable');
    expect(await code(requestChatExport(asAgent, c, { format: 'csv', media: 'yes' }))).toBe('invalid_request');
    expect(await code(requestChatExport(actor(A, agentA, 'viewer'), c, { format: 'csv' }))).toBe('not_found');
    vi.stubEnv('S3_BUCKET', '');
    expect(await code(requestChatExport(asAgent, c, { format: 'csv' }))).toBe('storage_not_configured');
    expect(await rows()).toBe(0);
  });

  it('lets the app role only read and ask for its own exports', async () => {
    const c = await chat();
    const run = (sql: string, ...params: unknown[]) => withTenant(asAgent, (tx) => tx.$executeRawUnsafe(sql, ...params));
    const refused = /permission denied|row-level security/;
    await expect(run("UPDATE chat_exports SET status='ready'")).rejects.toThrow(refused);
    await expect(run('DELETE FROM chat_exports')).rejects.toThrow(refused);
    const insert = 'INSERT INTO chat_exports(account_id,conversation_id,requested_by,format,timezone';
    await expect(run(`${insert}) VALUES($1::uuid,$2::uuid,$3::uuid,'csv','UTC')`, A, c, adminA)).rejects.toThrow(refused);
    await expect(run(`${insert}) VALUES($1::uuid,$2::uuid,$3::uuid,'csv','UTC')`, B, c, agentA)).rejects.toThrow(refused);
    await expect(run(`${insert},status) VALUES($1::uuid,$2::uuid,$3::uuid,'csv','UTC','ready')`, A, c, agentA)).rejects.toThrow(refused);
    await expect(run('SELECT * FROM crm_accounts_with_chat_exports_due()')).rejects.toThrow(refused);
    await expect(run('SELECT * FROM crm_chat_export_recipient($1::uuid)', agentA)).rejects.toThrow(refused);
  });

  it('audits a direct download with counts only', async () => {
    const c = await chat();
    await message(c, `private words ${PHONE}`);
    await exported(asMasked, c, { format: 'txt', from: '2026-11-01' });
    const row = await one("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 AND action='conversation.exported'", [A, c]);
    expect(row).toEqual({ user_id: maskedA, metadata: { format: 'txt', from: '2026-11-01', to: null, messages: 1, calls: 0, masked: true } });
  });
});
