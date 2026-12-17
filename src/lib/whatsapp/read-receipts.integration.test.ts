// v1.3-q on PostgreSQL: opening or bulk-marking unread WhatsApp chats queues one receipt job per latest customer
// message through the constrained app role, and the worker marks it through a fake Meta.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ session: {} as { accountId: string; userId: string; role: 'owner' | 'agent' | 'viewer' } }));
vi.mock('@/lib/auth/account', async (original) => {
  const real = await original<typeof import('@/lib/auth/account')>();
  const { hasMinRole } = await import('@/lib/auth/roles');
  return { ...real, requireRole: async (minimum: Parameters<typeof hasMinRole>[1]) => {
    if (!hasMinRole(h.session.role, minimum)) throw new real.ForbiddenError('Insufficient workspace role');
    return { ...h.session };
  } };
});

import { POST as postUnread } from '@/app/api/conversations/[id]/unread/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { bulkConversationAction } from '@/lib/inbox/bulk-actions';
import { loadInboxSettings, parseInboxSettingsInput, saveInboxSettings } from '@/lib/inbox/inbox-settings';
import { handleJob } from '@/lib/jobs/handlers';
import { claimJob, finishJob, type Job } from '@/lib/jobs/queue';
import { executeRpc } from '@/lib/repositories/rpc';
import { encrypt } from '@/lib/whatsapp/encryption';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
const asOwner = { accountId: A, userId: ownerA, role: 'owner' as const };
const asAgent = { accountId: A, userId: agentA, role: 'agent' as const };
const asViewer = { accountId: A, userId: viewerA, role: 'viewer' as const };
const asOwnerB = { accountId: B, userId: ownerB, role: 'owner' as const };
let owner: pg.Client;
let serial = 0;
const configs: Record<string, string> = {};
const meta = vi.fn();
const rows = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;

interface MessageOptions { account?: string; sentAt?: string; origin?: string | null; wamid?: string | null }
interface ChatOptions extends MessageOptions { unread?: number }
async function inbound(conversationId: string, { account = A, sentAt = '1 hour', origin = null, wamid }: MessageOptions = {}) {
  const [message] = await rows(`INSERT INTO messages(account_id,conversation_id,sender_type,message_id,content_type,content_text,status,coexistence_origin,created_at)
    VALUES($1,$2,'customer',$3,'text','private words','delivered',$4,now() - $5::interval) RETURNING id`,
  [account, conversationId, wamid === undefined ? `wamid.rr${seed}${++serial}` : wamid, origin, sentAt]);
  return message.id as string;
}
const bump = (id: string, unread: number) => owner.query('UPDATE conversations SET unread_count=$2 WHERE id=$1', [id, unread]);
async function chat({ unread = 2, ...message }: ChatOptions = {}) {
  const account = message.account ?? A;
  const user = account === A ? ownerA : ownerB;
  const [contact] = await rows(`INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Receipt test') RETURNING id`,
    [account, user, `9196${seed}${++serial}`]);
  const [conversation] = await rows(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status)
    VALUES($1,$2,$3,$4,'open') RETURNING id`, [account, user, contact.id, configs[account]]);
  const messageId = await inbound(conversation.id, message);
  await bump(conversation.id, unread);
  return { id: conversation.id as string, messageId };
}
const jobs = (conversationId: string) => rows(`SELECT id, tenant_id, payload, max_attempts, status FROM jobs
  WHERE type='whatsapp.mark_read' AND payload->>'conversationId'=$1 ORDER BY created_at`, [conversationId]);
const jobCounts = async (...chats: { id: string }[]) => Promise.all(chats.map(async (c) => (await jobs(c.id)).length));
const unreadOf = async (id: string) => (await rows('SELECT unread_count FROM conversations WHERE id=$1', [id]))[0].unread_count;
const open = (ctx: { accountId: string; userId: string; role: 'owner' | 'agent' | 'viewer' }, id: string) =>
  executeRpc('mark_conversation_read', { p_conversation_id: id }, ctx, true);
async function mark(ctx: typeof h.session, id: string, unread: boolean) {
  h.session = ctx;
  const request = new Request('http://localhost/api/conversations/x/unread', { method: 'POST', body: JSON.stringify({ unread }) });
  return (await postUnread(request, { params: Promise.resolve({ id }) })).status;
}
const setting = (account: string, on: boolean) => owner.query(`INSERT INTO workspace_inbox_settings(account_id,send_read_receipts) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET send_read_receipts=EXCLUDED.send_read_receipts`, [account, on]);
const run = (account: string, conversationId: string, messageId: string) => handleJob({ id: randomUUID(), type: 'whatsapp.mark_read',
  tenant_id: account, payload: { conversationId, messageId }, attempts: 1, max_attempts: 3, lease_token: randomUUID() } as Job);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('read receipts on PostgreSQL (v1.3-q)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await rows('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Receipt test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, agentA, viewerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Receipt A',$2),($3,'Receipt B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'viewer'),($5,$6,'owner')",
      [A, ownerA, agentA, viewerA, B, ownerB]);
    for (const [account, user] of [[A, ownerA], [B, ownerB]]) {
      const [row] = await rows(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
        VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`,
      [account, user, `81${seed}${++serial}`, `82${seed}${serial}`, encrypt('test-only-token'), encrypt('test-only-verify')]);
      configs[account] = row.id;
    }
  });
  beforeEach(async () => {
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
    vi.stubGlobal('fetch', meta);
    meta.mockReset().mockImplementation(async () => new Response('{"success":true}', { status: 200 }));
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
    await setting(A, true);
    await setting(B, true);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, viewerA, ownerB]]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('opening an unread chat queues one job for its latest customer message, once per message', async () => {
    const c = await chat();
    await inbound(c.id, { sentAt: '2 hours' });
    await bump(c.id, 2);
    await open(asAgent, c.id);
    expect(await jobs(c.id)).toMatchObject([
      { tenant_id: A, payload: { conversationId: c.id, messageId: c.messageId }, max_attempts: 3, status: 'pending' }]);
    expect(await unreadOf(c.id)).toBe(0);
    await bump(c.id, 1);
    await open(asAgent, c.id);
    expect(await jobs(c.id)).toHaveLength(1);
    const newer = await inbound(c.id, { sentAt: '1 minute' });
    await bump(c.id, 1);
    await open(asAgent, c.id);
    expect((await jobs(c.id)).map((job) => job.payload.messageId)).toEqual([c.messageId, newer]);
  });

  it('queues nothing for a viewer, with the setting off, or with the switch off; a teammate reading still clears the count', async () => {
    const c = await chat();
    // A viewer is refused altogether, so the chat stays unread for the team.
    expect((await open(asViewer, c.id)).error?.code).toBe('FORBIDDEN');
    expect(await unreadOf(c.id)).toBe(2);
    await setting(A, false);
    await bump(c.id, 1);
    await open(asAgent, c.id);
    expect(await unreadOf(c.id)).toBe(0);
    await setting(A, true);
    vi.stubEnv('READ_RECEIPTS_ENABLED', '');
    await bump(c.id, 1);
    await open(asAgent, c.id);
    expect(await unreadOf(c.id)).toBe(0);
    await bump(c.id, 1);
    await bulkConversationAction(asAgent, { action: { type: 'read' }, target: { ids: [c.id] } });
    expect(await unreadOf(c.id)).toBe(0);
    expect(await jobs(c.id)).toEqual([]);
  });

  it('queues nothing for an already read chat, an old or history message, or one without a Meta id', async () => {
    for (const options of [{ unread: 0 }, { sentAt: '31 days' }, { origin: 'history' }, { wamid: null }] as ChatOptions[]) {
      const c = await chat(options);
      await open(asAgent, c.id);
      expect(await jobs(c.id), JSON.stringify(options)).toEqual([]);
    }
  });

  it('never touches an Instagram or website chat', async () => {
    const [account] = await rows(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id)
      VALUES($1,$2,'receipt_shop','x',$3) RETURNING id`, [A, `83${seed}`, ownerA]);
    const [contact] = await rows(`INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Receipt test') RETURNING id`, [A, ownerA]);
    const [c] = await rows(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id,status)
      VALUES($1,$2,$3,'instagram',$4,'open') RETURNING id`, [A, ownerA, contact.id, account.id]);
    const [widget] = await rows("INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,'Receipt widget',$2) RETURNING id",
      [A, `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]);
    const [web] = await rows(`INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id,status)
      VALUES($1,$2,$3,'webchat',$4,'open') RETURNING id`, [A, ownerA, contact.id, widget.id]);
    for (const { id } of [c, web]) {
      const messageId = await inbound(id);
      await bump(id, 1);
      await open(asOwner, id);
      await bump(id, 1);
      await bulkConversationAction(asOwner, { action: { type: 'read' }, target: { ids: [id] } });
      expect(await unreadOf(id)).toBe(0);
      expect(await jobs(id)).toEqual([]);
      await run(A, id, messageId);
    }
    expect(meta).not.toHaveBeenCalled();
  });

  it('bulk read queues one job per unread WhatsApp chat; unread and a second read queue none', async () => {
    const first = await chat(), second = await chat(), seen = await chat({ unread: 0 }), foreign = await chat({ account: B });
    const bulk = (type: 'read' | 'unread') =>
      bulkConversationAction(asAgent, { action: { type }, target: { ids: [first.id, second.id, seen.id, foreign.id] } });
    expect((await bulk('read')).refusedIds).toEqual([foreign.id]);
    expect(await jobCounts(first, second, seen, foreign)).toEqual([1, 1, 0, 0]);
    await bulk('read');
    await bulk('unread');
    expect(await jobCounts(first, second, seen, foreign)).toEqual([1, 1, 0, 0]);
    // Marked unread and read again: the first two already had a receipt for that message.
    await bulk('read');
    expect(await jobCounts(first, second, seen, foreign)).toEqual([1, 1, 1, 0]);
  });

  it('a bulk read is due one a second, newest first, so a running campaign\'s next pass goes before the rest', async () => {
    const chats = [];
    for (let i = 0; i < 12; i++) chats.push(await chat({ sentAt: `${i + 1} minutes` }));
    const offsets = () => rows(`SELECT payload->>'conversationId' AS id, EXTRACT(EPOCH FROM run_at - min(run_at) OVER ())::float8 AS at FROM jobs
      WHERE tenant_id=$1 AND type='whatsapp.mark_read' ORDER BY run_at`, [A]);
    const bulk = (some: { id: string }[]) => bulkConversationAction(asAgent, { action: { type: 'read' }, target: { ids: some.map((c) => c.id) } });
    await bulk(chats.slice(0, 8));
    expect(await offsets()).toEqual(chats.slice(0, 8).map((c, i) => ({ id: c.id, at: i })));
    // The next chunk or bulk action follows the first instead of running beside it.
    await bulk(chats.slice(8, 11));
    expect(await offsets()).toEqual(chats.slice(0, 11).map((c, i) => ({ id: c.id, at: i })));
    // One chat opened meanwhile does not wait for them.
    await open(asAgent, chats[11].id);
    expect((await rows("SELECT run_at <= now() AS due FROM jobs WHERE tenant_id=$1 AND payload->>'conversationId'=$2", [A, chats[11].id]))[0].due).toBe(true);
    // A campaign pass queues its next one 2 seconds ahead (lib/jobs/handlers.ts). As if those 2 seconds have passed:
    // only what was due before it is claimed first.
    await owner.query("INSERT INTO jobs(type,tenant_id,payload,run_at) SELECT 'broadcast.dispatch',$1,'{}',min(run_at)+interval '1.5 seconds' FROM jobs WHERE tenant_id=$1", [A]);
    await owner.query("UPDATE jobs SET run_at=run_at-interval '20 years' WHERE tenant_id=$1", [A]);
    const order: string[] = [];
    while (order.at(-1) !== 'broadcast.dispatch' && order.length < 13) {
      const job = await claimJob('bulk');
      order.push(job!.type);
      await finishJob(job!);
    }
    expect(order.length).toBeLessThanOrEqual(4);
    expect(order.at(-1)).toBe('broadcast.dispatch');
  });

  it('marking one chat as read queues one job; marking it unread, a viewer or another workspace queues none', async () => {
    const c = await chat();
    expect(await mark(asViewer, c.id, false)).toBe(403);
    expect(await mark(asOwnerB, c.id, false)).toBe(404);
    expect(await mark(asAgent, 'not-a-uuid', false)).toBe(404);
    expect(await mark(asAgent, c.id, true)).toBe(200);
    expect(await jobs(c.id)).toEqual([]);
    expect(await mark(asAgent, c.id, false)).toBe(200);
    expect(await unreadOf(c.id)).toBe(0);
    expect(await jobs(c.id)).toMatchObject([{ tenant_id: A, payload: { conversationId: c.id, messageId: c.messageId } }]);
    expect(await mark(asAgent, c.id, true)).toBe(200);
    expect(await mark(asAgent, c.id, false)).toBe(200);
    expect(await jobs(c.id)).toHaveLength(1);
    const off = await chat();
    vi.stubEnv('READ_RECEIPTS_ENABLED', '');
    expect(await mark(asAgent, off.id, false)).toBe(200);
    expect(await unreadOf(off.id)).toBe(0);
    expect(await jobs(off.id)).toEqual([]);
  });

  it('a chat the member may not see, or another workspace\'s chat, queues nothing', async () => {
    const hidden = await chat();
    await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
    await owner.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [hidden.id, ownerA]);
    try {
      for (const ctx of [asAgent, asOwnerB]) {
        expect((await open(ctx, hidden.id)).error?.code).toBe('RECORD_NOT_FOUND');
        expect((await bulkConversationAction(ctx, { action: { type: 'read' }, target: { ids: [hidden.id] } })).refusedIds).toEqual([hidden.id]);
      }
      expect(await jobs(hidden.id)).toEqual([]);
      await open(asOwner, hidden.id);
      expect(await jobs(hidden.id)).toHaveLength(1);
    } finally {
      await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
  });

  it('the worker marks the message with the chat\'s own number, through the job handler', async () => {
    const c = await chat();
    await run(A, c.id, c.messageId);
    expect(meta).toHaveBeenCalledTimes(1);
    const [number] = await rows('SELECT phone_number_id FROM whatsapp_config WHERE id=$1', [configs[A]]);
    const [message] = await rows('SELECT message_id FROM messages WHERE id=$1', [c.messageId]);
    expect(String(meta.mock.calls[0][0])).toContain(`/${number.phone_number_id}/messages`);
    expect(JSON.parse(meta.mock.calls[0][1].body)).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: message.message_id });
    meta.mockImplementation(async () => new Response('{"error":{"code":2}}', { status: 500 }));
    await expect(run(A, c.id, c.messageId)).rejects.toThrow('read receipt retry');
  });

  it('through the real queue, a Meta failure is tried three times and then the job fails', async () => {
    const c = await chat();
    await open(asAgent, c.id);
    meta.mockImplementation(async () => new Response('{"error":{"message":"private words","code":2}}', { status: 500 }));
    const states = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Due long ago, so it is claimed before any job another test file left behind.
      await owner.query("UPDATE jobs SET run_at='2000-01-01' WHERE tenant_id=$1 AND type='whatsapp.mark_read'", [A]);
      const job = await claimJob('bulk');
      expect(job?.payload).toEqual({ conversationId: c.id, messageId: c.messageId });
      await finishJob(job!, await handleJob(job!).then(() => undefined, (error: unknown) => error));
      states.push((await rows('SELECT status, attempts, last_error FROM jobs WHERE id=$1', [job!.id]))[0]);
    }
    expect(states.map(({ status, attempts }) => [status, attempts])).toEqual([['pending', 1], ['pending', 2], ['failed', 3]]);
    expect(JSON.stringify(states)).not.toContain('private words');
    expect(meta).toHaveBeenCalledTimes(3);
  });

  it('the worker calls nobody once the job no longer holds', async () => {
    const c = await chat(), other = await chat(), foreign = await chat({ account: B });
    await run(A, foreign.id, foreign.messageId);
    await run(A, c.id, foreign.messageId);
    await run(A, c.id, other.messageId);
    const old = await chat({ sentAt: '31 days' }), history = await chat({ origin: 'history' });
    await run(A, old.id, old.messageId);
    await run(A, history.id, history.messageId);
    await setting(A, false);
    await run(A, c.id, c.messageId);
    await setting(A, true);
    vi.stubEnv('READ_RECEIPTS_ENABLED', '');
    await run(A, c.id, c.messageId);
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
    await owner.query("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [configs[A]]);
    try {
      await run(A, c.id, c.messageId);
    } finally {
      await owner.query("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [configs[A], encrypt('test-only-token')]);
    }
    await owner.query('UPDATE accounts SET is_demo=true WHERE id=$1', [A]);
    try {
      await run(A, c.id, c.messageId);
    } finally {
      await owner.query('UPDATE accounts SET is_demo=false WHERE id=$1', [A]);
    }
    expect(meta).not.toHaveBeenCalled();
    await run(A, c.id, c.messageId);
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('a save without the setting keeps it; a new row starts off', async () => {
    const base = { timezone: 'UTC', working_hours: {}, away_message_enabled: false, away_message: null };
    expect((await saveInboxSettings(asOwner, parseInboxSettingsInput(base))).send_read_receipts).toBe(true);
    expect((await saveInboxSettings(asOwner, parseInboxSettingsInput({ ...base, send_read_receipts: false }))).send_read_receipts).toBe(false);
    await owner.query('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
    expect((await loadInboxSettings(asOwner)).send_read_receipts).toBe(false);
    expect((await saveInboxSettings(asOwner, parseInboxSettingsInput(base))).send_read_receipts).toBe(false);
  });
});
