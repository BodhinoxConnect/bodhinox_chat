// v3.0-f on PostgreSQL, the worker side: the file is built as the member who asked, lives 24 hours and is emailed once. Storage
// and SMTP are in memory. Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import JSZip from 'jszip';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  files: new Map<string, Buffer>(), deleted: [] as string[], aborted: 0, reads: [] as string[], mails: [] as Record<string, string>[], mailError: null as Error | null, undeletable: '',
  onStored: null as null | (() => Promise<unknown>), onWrite: null as null | (() => Promise<unknown>),
}));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  privateObjectSink: (key: string) => {
    const chunks: Buffer[] = [];
    return {
      write: async (chunk: Uint8Array) => { await h.onWrite?.(); chunks.push(Buffer.from(chunk)); },
      finish: async () => { const file = Buffer.concat(chunks); h.files.set(key, file); await h.onStored?.(); return file.length; },
      abort: async () => { h.aborted += 1; },
    };
  },
  getPrivateObject: async (key: string) => {
    h.reads.push(key);
    return { body: new Blob([`bytes of ${key.split('/').at(-1)}`]).stream(), size: undefined };
  },
  deletePrivateObjects: async (keys: string[]) => { for (const key of keys) { if (key === h.undeletable) throw new Error('storage down'); h.deleted.push(key); h.files.delete(key); } },
}));
vi.mock('@/lib/auth/email', async (original) => ({
  ...(await original<typeof import('@/lib/auth/email')>()),
  authEmailTransport: () => ({ sendMail: async (mail: Record<string, string>) => { h.mails.push(mail); if (h.mailError) throw h.mailError; }, close: () => {} }),
}));

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { openChatExportDownload, requestChatExport, type ChatExportActor } from '@/lib/inbox/chat-export';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { mediaObjectUrl } from '@/lib/storage/client';
import { runChatExportJob, runChatExportSweep, scheduleChatExportSweeps } from './chat-export';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, ownerB];
const asOwner: ChatExportActor = { accountId: A, userId: ownerA, role: 'owner' };
const seed = String(Date.now()).slice(-8);
const PHONE = `+9198${seed}`;
let owner: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];
const row = (id: string) => one('SELECT * FROM chat_exports WHERE id=$1', [id]);
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error as { code?: string }).code ?? String(error));

/** A new member, so no test meets another's waiting exports or role changes. */
async function member(role: ChatExportActor['role'] = 'agent', masked = false, verified = true): Promise<ChatExportActor> {
  const userId = randomUUID();
  users.push(userId);
  await q(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Export member','test-only-hash',$3)`,
    [userId, `${userId}@example.invalid`, verified ? new Date() : null]);
  await q('INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES($1,$2,$3,$4)', [A, userId, role, masked]);
  return { accountId: A, userId, role };
}
async function chat(assignee: string | null = null): Promise<string> {
  const contact = await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [A, ownerA, `9197${seed}${String(++serial).padStart(2, '0')}`, 'Ravi Kumar']);
  return (await one(`INSERT INTO conversations(account_id,user_id,contact_id,status,assigned_agent_id,last_message_text,last_message_at)
    VALUES($1,$2,$3,'open',$4,'newest',now()) RETURNING id`, [A, ownerA, contact.id, assignee])).id;
}
const message = (conversationId: string, text: string | null, over: { at?: string; hidden?: boolean; media?: string } = {}) => q(
  `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at,hidden_at,hidden_by,media_url)
   VALUES($1,$2,'customer',$3,$4,'delivered',$5,$6,$7,$8)`, [A, conversationId, over.media ? 'image' : 'text', text, over.at ?? '2026-11-10T06:00:00Z',
    over.hidden ? new Date() : null, over.hidden ? ownerA : null, over.media ?? null]);
async function build(who: ChatExportActor, conversationId: string, input: Record<string, unknown> = {}) {
  const { id } = await requestChatExport(who, conversationId, { format: 'csv', ...input });
  await runChatExportJob(A, { exportId: id });
  const saved = await row(id);
  return { id, saved, file: saved.object_key ? h.files.get(saved.object_key) : undefined };
}

describe('chat export v2, worker side (v3.0-f)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) SELECT x, x::text || '@example.invalid', 'Export test', 'test-only-hash', now() FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Export job A',$2),($3,'Export job B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES ($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Asia/Kolkata') ON CONFLICT (account_id) DO UPDATE SET timezone='Asia/Kolkata'", [A]);
  });
  beforeEach(() => {
    h.files.clear();
    Object.assign(h, { deleted: [], aborted: 0, reads: [], mails: [], mailError: null, undeletable: '', onStored: null, onWrite: null });
    vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    vi.stubEnv('WHATSAPP_MESSAGE_DELETE_ENABLED', '');
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'https://test-only.invalid');
    vi.stubEnv('SMTP_URL', 'smtp://test-only.invalid');
    vi.stubEnv('AUTH_EMAIL_FROM', 'no-reply@example.invalid');
    vi.stubEnv('APP_URL', 'https://app.example.test');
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

  it('builds as the member who asked: masking and hidden messages', async () => {
    const c = await chat();
    await message(c, `call ${PHONE}`);
    await message(c, 'hidden words', { at: '2026-11-10T06:01:00Z', hidden: true });
    const masked = await build(await member('agent', true), c);
    expect(masked.saved).toMatchObject({ status: 'ready', masked: true, includes_hidden: false, message_count: 1, call_count: 0, truncated: false,
      object_key: `${A}/chat-exports/${masked.id}.csv`, byte_size: String(masked.file!.length) });
    expect(masked.file!.toString()).not.toContain(PHONE.slice(1));
    expect(masked.file!.toString()).not.toContain('hidden words');
    const admin = await build(await member('admin'), c, { format: 'txt' });
    expect(admin.saved).toMatchObject({ masked: false, includes_hidden: true, message_count: 2 });
    for (const text of ['Chat with Ravi Kumar', PHONE, 'hidden words']) expect(admin.file!.toString()).toContain(text);
    const sheet = await JSZip.loadAsync((await build(asOwner, c, { format: 'xlsx' })).file!);
    expect(Object.keys(sheet.files)).toContain('xl/workbook.xml');
  });

  it('reads a long chat page by page, every message once and in order', async () => {
    const c = await chat();
    // Many share one time, so the page cursor has to use the id as well.
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
      SELECT $1,$2,'customer','text','n'||n||'.','delivered',timestamptz '2026-11-01T00:00:00.123456Z' + (n/1500) * interval '1 minute' FROM generate_series(1,4500) n`, [A, c]);
    const { saved, file } = await build(asOwner, c);
    expect(saved.message_count).toBe(4500);
    expect(new Set(file!.toString().match(/n\d+\./g)).size).toBe(4500);
    expect(file!.toString().trimEnd().split('\r\n')).toHaveLength(4501);
  });

  it('stores nothing for a member who was removed, lowered or lost the chat', async () => {
    const c = await chat();
    const [removed, lowered, hiddenFrom] = await Promise.all([member(), member(), member()]);
    const ids = await Promise.all([removed, lowered, hiddenFrom].map(async (who) => (await requestChatExport(who, c, { format: 'csv' })).id));
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, removed.userId]);
    await q("UPDATE account_memberships SET role='viewer' WHERE account_id=$1 AND user_id=$2", [A, lowered.userId]);
    try {
      // A chat nobody has is open to every agent; one of somebody else is not.
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c, ownerA]);
      await q("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
      for (const id of ids) {
        await runChatExportJob(A, { exportId: id });
        expect(await row(id)).toMatchObject({ status: 'failed', error: 'no_access', object_key: null });
      }
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
    expect(h.files.size).toBe(0);
  });

  it('keeps the file for 24 hours, then the sweep removes it whatever the switch says', async () => {
    const c = await chat();
    const { id, saved } = await build(asOwner, c);
    expect(saved.expires_at.getTime() - saved.finished_at.getTime()).toBe(24 * 3_600_000);
    expect((await openChatExportDownload(asOwner, id)).objectKey).toBe(saved.object_key);
    expect(await runChatExportSweep(A)).toEqual({ failed: 0, expired: 0 });
    await q("UPDATE chat_exports SET expires_at=now() - interval '1 second' WHERE id=$1", [id]);
    expect(await code(openChatExportDownload(asOwner, id))).toBe('not_ready');
    vi.stubEnv('CHAT_EXPORT_V2_ENABLED', '');
    await scheduleChatExportSweeps(Date.now(), true);
    expect((await one("SELECT count(*)::int AS n FROM jobs WHERE type='inbox.chat_export_sweep' AND tenant_id=$1", [A])).n).toBe(1);
    expect((await one("SELECT count(*)::int AS n FROM jobs WHERE type='inbox.chat_export_sweep' AND tenant_id=$1", [B])).n).toBe(0);
    expect(await runChatExportSweep(B)).toEqual({ failed: 0, expired: 0 });
    expect(await runChatExportSweep(A)).toEqual({ failed: 0, expired: 1 });
    expect(h.deleted).toEqual([saved.object_key]);
    expect(await row(id)).toMatchObject({ status: 'expired', object_key: null });
  });

  it('refuses a file that holds more than the member may see now', async () => {
    const c = await chat();
    const [later, moved, demoted] = [await member(), await member(), await member('admin')];
    const [one1, two, three] = [await build(later, c), await build(moved, c), await build(demoted, c)];
    expect(await code(openChatExportDownload(later, one1.id))).toBeNull();
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, later.userId]);
    expect(await code(openChatExportDownload(later, one1.id))).toBe('not_available');
    expect(await code(openChatExportDownload({ ...demoted, role: 'agent' }, three.id))).toBe('not_available');
    try {
      // A chat nobody has is open to every agent; one of somebody else is not.
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c, ownerA]);
      await q("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
      expect(await code(openChatExportDownload(moved, two.id))).toBe('not_found');
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
  });

  it('refuses an agent a file made before a message was hidden from the team', async () => {
    const c = await chat(), other = await chat();
    await message(c, 'taken back');
    await message(other, 'stays');
    const agent = await member(), admin = await member('admin');
    const [mine, theirs, elsewhere] = [await build(agent, c), await build(admin, c), await build(agent, other)];
    expect(mine.file!.toString()).toContain('taken back');
    expect(await code(openChatExportDownload(agent, mine.id))).toBeNull();
    await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE conversation_id=$1', [c, ownerA]);
    expect(await code(openChatExportDownload(agent, mine.id))).toBe('not_available');
    // Hidden while the file was being built: after it was asked for, before it was finished.
    await q("UPDATE messages SET hidden_at=(SELECT created_at + (finished_at - created_at)/2 FROM chat_exports WHERE id=$2) WHERE conversation_id=$1", [c, mine.id]);
    expect(await code(openChatExportDownload(agent, mine.id))).toBe('not_available');
    expect(await code(openChatExportDownload(admin, theirs.id))).toBeNull();
    expect(await code(openChatExportDownload(agent, elsewhere.id))).toBeNull();
    // Asked for again, without the hidden message.
    const again = await build(agent, c);
    expect(again.file!.toString()).not.toContain('taken back');
    expect(await code(openChatExportDownload(agent, again.id))).toBeNull();
  });

  it('deletes the prepared files of an erased contact, also with the switch off, and no others', async () => {
    const c = await chat(), other = await chat();
    await message(c, 'erase me');
    const who = await member();
    const [ready, kept, stubborn] = [await build(who, c), await build(who, other), await build(who, c, { format: 'txt' })];
    const waiting = await requestChatExport(who, c, { format: 'csv' });
    vi.stubEnv('CHAT_EXPORT_V2_ENABLED', '');
    h.undeletable = stubborn.saved.object_key;
    const contact = (await one('SELECT contact_id FROM conversations WHERE id=$1', [c])).contact_id;
    expect(await runContactErasure(A, { contactId: contact })).toMatchObject({ contacts: 1 });
    expect(await row(ready.id)).toMatchObject({ status: 'expired', object_key: null });
    expect(await row(waiting.id)).toMatchObject({ status: 'failed', error: 'no_access' });
    expect([...h.files.keys()].sort()).toEqual([kept.saved.object_key, stubborn.saved.object_key].sort());
    expect((await row(kept.id)).status).toBe('ready');
    // The file storage would not delete is due at once; a repeated erasure or the sweep takes it.
    h.undeletable = '';
    expect(await runChatExportSweep(A)).toEqual({ failed: 0, expired: 1 });
    expect([...h.files.keys()]).toEqual([kept.saved.object_key]);
  });

  it('goes on with the sweep when storage refuses one file, and ends as failed', async () => {
    const c = await chat();
    const [first, second] = [await build(asOwner, c), await build(asOwner, c)];
    await q("UPDATE chat_exports SET expires_at=now() - interval '1 second' WHERE id=ANY($1::uuid[])", [[first.id, second.id]]);
    h.undeletable = first.saved.object_key;
    await expect(runChatExportSweep(A)).rejects.toThrow('Chat export sweep incomplete');
    expect((await row(first.id)).status).toBe('ready');
    expect((await row(second.id)).status).toBe('expired');
    h.undeletable = '';
    expect(await runChatExportSweep(A)).toEqual({ failed: 0, expired: 1 });
  });

  it('takes the file of a failed export later when its own delete failed, or its worker stopped first', async () => {
    const c = await chat();
    const who = await member();
    const { id } = await requestChatExport(who, c, { format: 'csv' });
    const key = `${A}/chat-exports/${id}.csv`;
    // Closed (an erasure, the two-hour limit) right after the file was stored, and storage refuses the delete.
    h.undeletable = key;
    h.onStored = () => q("UPDATE chat_exports SET status='failed', error='no_access', finished_at=now() WHERE id=$1", [id]);
    await runChatExportJob(A, { exportId: id });
    h.onStored = null;
    expect([...h.files.keys()]).toEqual([key]);
    expect(await row(id)).toMatchObject({ status: 'failed', object_key: key });
    h.undeletable = '';
    // Not while the build could still be going.
    await runChatExportSweep(A);
    expect(h.files.size).toBe(1);
    await q("UPDATE chat_exports SET finished_at=now() - interval '121 minutes' WHERE id=$1", [id]);
    await q("DELETE FROM jobs WHERE type='inbox.chat_export_sweep' AND tenant_id=$1", [A]);
    await scheduleChatExportSweeps(Date.now(), true);
    expect((await one("SELECT count(*)::int AS n FROM jobs WHERE type='inbox.chat_export_sweep' AND tenant_id=$1", [A])).n).toBe(1);
    await runChatExportSweep(A);
    expect(h.files.size).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'failed', object_key: null });
  });

  it('stores nothing once the request was closed while it was being built', async () => {
    const c = await chat();
    const { id } = await requestChatExport(await member(), c, { format: 'csv' });
    h.onWrite = () => q("UPDATE chat_exports SET status='failed', error='no_access', finished_at=now() WHERE id=$1", [id]);
    await runChatExportJob(A, { exportId: id });
    h.onWrite = null;
    expect([h.files.size, h.aborted]).toEqual([0, 1]);
    expect(await row(id)).toMatchObject({ status: 'failed', error: 'no_access', object_key: null });
  });

  it('puts the files in a zip, up to the size limit, and only from this workspace', async () => {
    const c = await chat();
    const key = (name: string, account = A) => `account-${account}/${name}`;
    const add = (name: string, bytes: number) => q(`INSERT INTO media_objects(account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name)
      VALUES($1,$2,$3,'chat-media','image/jpeg',$4,$5)`, [A, ownerA, key(name), bytes, name]);
    await add('huge.jpg', 251 * 1024 * 1024);
    await add('small.jpg', 100);
    await message(c, null, { at: '2026-11-10T06:00:00Z', media: mediaObjectUrl('chat-media', key('huge.jpg')) });
    await message(c, null, { at: '2026-11-10T06:01:00Z', media: 'https://cdn.example.com/x.jpg' });
    await message(c, null, { at: '2026-11-10T06:02:00Z', media: mediaObjectUrl('chat-media', key('theirs.jpg', B)) });
    await message(c, 'photo', { at: '2026-11-10T06:03:00Z', media: mediaObjectUrl('chat-media', key('small.jpg')) });
    const { saved, file } = await build(asOwner, c, { media: true });
    expect(saved).toMatchObject({ status: 'ready', media_count: 1, media_skipped: 3, object_key: expect.stringMatching(/\.zip$/) });
    expect(h.reads).toEqual([`${A}/chat-media/${key('small.jpg')}`]);
    const zip = await JSZip.loadAsync(file!);
    expect(Object.keys(zip.files).sort()).toEqual(['chat.csv', 'media/0001-small.jpg']);
    expect(await zip.file('media/0001-small.jpg')!.async('string')).toBe('bytes of small.jpg');
    const csv = await zip.file('chat.csv')!.async('string');
    expect(csv).toContain('"media/0001-small.jpg"');
    expect(csv.match(/yes \(not included\)/g)).toHaveLength(3);
  });

  it('lists calls with time and length only while calling is on', async () => {
    const c = await chat();
    await message(c, 'hello');
    const number = (await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'enc','connected') RETURNING id",
      [A, ownerA, `pn-${seed}`])).id;
    const answering = await member();
    await q(`INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1,'Asha','asha@example.invalid',$2,'agent')
      ON CONFLICT (user_id) DO UPDATE SET full_name='Asha', account_id=excluded.account_id`, [answering.userId, A]);
    await q(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,conversation_id,answered_by,started_at,accepted_at,ended_at,duration_seconds,last_event_at)
      VALUES($1,$2,$3,'outbound','completed',$4,$5,'2026-11-10T07:00:00Z','2026-11-10T07:00:05Z','2026-11-10T07:03:17Z',192,now())`, [A, number, `wacid.${seed}`, c, answering.userId]);
    expect((await build(asOwner, c)).file!.toString()).not.toContain('call');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    const { saved, file } = await build(asOwner, c);
    expect(saved).toMatchObject({ message_count: 1, call_count: 1 });
    expect(file!.toString()).toContain('Outgoing call, answered, 3 min 12 s');
    expect(file!.toString()).toContain('"Asha"');
  });

  it('emails one link to the verified sign-in address, and never twice', async () => {
    const c = await chat();
    await message(c, 'secret words');
    const who = await member();
    const { id } = await build(who, c, { email: true });
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0]).toMatchObject({ to: `${who.userId}@example.invalid`, from: 'no-reply@example.invalid' });
    expect(h.mails[0].text).toContain(`https://app.example.test/api/chat-exports/${id}/download`);
    expect(JSON.stringify(h.mails[0])).not.toMatch(/Ravi|secret/);
    // The job runs again after a crash that came before it was finished.
    await q("UPDATE chat_exports SET status='running' WHERE id=$1", [id]);
    await runChatExportJob(A, { exportId: id });
    await runChatExportJob(A, { exportId: id });
    expect(h.mails).toHaveLength(1);
    // An unclear send leaves the file ready and is not repeated.
    h.mailError = new Error('connection lost');
    const unclear = await build(who, c, { email: true });
    expect(unclear.saved.status).toBe('ready');
    h.mailError = null;
    await q("UPDATE chat_exports SET status='running' WHERE id=$1", [unclear.id]);
    await runChatExportJob(A, { exportId: unclear.id });
    expect(h.mails).toHaveLength(2);
  });

  it('emails nobody whose address is not verified or whose user is disabled, and says so in the audit log', async () => {
    const c = await chat();
    const unverified = await member('agent', false, false), disabled = await member();
    await q('UPDATE auth_users SET disabled_at=now() WHERE id=$1', [disabled.userId]);
    for (const who of [unverified, disabled]) {
      const { id, saved } = await build(who, c, { email: true });
      expect(saved.status).toBe('ready');
      expect((await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 AND action='conversation.export_email_skipped'", [A, id])).rows)
        .toEqual([{ user_id: null, metadata: { recipient: who.userId } }]);
    }
    expect(h.mails).toEqual([]);
  });

  it('leaves a trace when web offered the email but the worker cannot send it', async () => {
    const who = await member();
    const { id } = await requestChatExport(who, await chat(), { format: 'csv', email: true });
    vi.stubEnv('SMTP_URL', '');
    await runChatExportJob(A, { exportId: id });
    expect((await row(id)).status).toBe('ready');
    expect((await one("SELECT metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 AND action='conversation.export_email_skipped'", [A, id])).metadata)
      .toEqual({ recipient: who.userId, reason: 'not_configured' });
  });

  it('finds the address only for a member of the workspace it works in', async () => {
    const find = (accountId: string, userId: string) => withTenant({ accountId, role: 'owner' },
      (tx) => tx.$queryRaw<{ email: string; role: string }[]>`SELECT * FROM crm_chat_export_recipient(${userId}::uuid)`, getWorkerPrisma());
    expect(await find(A, ownerA)).toEqual([{ email: `${ownerA}@example.invalid`, role: 'owner' }]);
    expect(await find(A, ownerB)).toEqual([]);
    expect(await find(B, ownerA)).toEqual([]);
  });

  it('builds nothing while the switch is off, and fails a request stuck for two hours', async () => {
    const c = await chat();
    const who = await member();
    const { id } = await requestChatExport(who, c, { format: 'csv' });
    vi.stubEnv('CHAT_EXPORT_V2_ENABLED', '');
    await runChatExportJob(A, { exportId: id });
    expect(await row(id)).toMatchObject({ status: 'failed', error: 'switch_off', object_key: null });
    vi.stubEnv('CHAT_EXPORT_V2_ENABLED', 'true');
    const stuck = await requestChatExport(who, c, { format: 'csv' });
    await q("UPDATE chat_exports SET status='running', created_at=now() - interval '121 minutes' WHERE id=$1", [stuck.id]);
    expect(await runChatExportSweep(A)).toEqual({ failed: 1, expired: 0 });
    expect(await row(stuck.id)).toMatchObject({ status: 'failed', error: 'timed_out' });
    await runChatExportJob(A, { exportId: stuck.id });
    expect(h.files.size).toBe(0);
  });
});
