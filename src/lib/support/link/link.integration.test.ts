/// <reference types="vite/client" />
// The signed support link (migration 20270123000000_support_link) on PostgreSQL. Outbound: a hand-off,
// a later member message, a resolve and a rating each write their outbox event in the same transaction
// (numbered per conversation, with the delivery job queued by the trigger, nothing kept on rollback);
// delivery is signed, in order, retried, failed after the last attempt and never cleared automatically
// (an operator's Retry is audited). Inbound: the SOP app's events apply once (the receipt commits with
// the change, a refused event keeps no receipt), add system lines and one notification for the requester
// only with no message text, and never reach another workspace's thread. files/url and changes answer per
// contract without crossing workspaces. Tenant roles cannot run the link or console functions. A first
// message with handoff (page notes sent as a ticket) writes one ticket.created with the note and its
// screenshot and no Khaga answer; a refused one writes no event and no job.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { kidOf, signatureHeader, SIGNATURE_HEADER, verifySignature } from './sign';
import { deliverOutboxJob, LinkDeliveryError, sweepSupportLink, resetSweepClock } from './deliver';
import { resetStatsCache } from './stats';
import { resetTicketsCache } from './tickets';
import { resetTeamCache } from './team';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/support/khaga', () => ({
  answerWithKhaga: async () => ({ body: 'Open Settings, then WhatsApp.', notice: null, articleIds: [] }),
}));

import * as list from '@/app/api/support/conversations/route';
import * as one from '@/app/api/support/conversations/[id]/route';
import * as messages from '@/app/api/support/conversations/[id]/messages/route';
import * as csat from '@/app/api/support/conversations/[id]/csat/route';
import * as events from '@/app/api/support-link/v1/events/route';
import * as files from '@/app/api/support-link/v1/files/url/route';
import * as changes from '@/app/api/support-link/v1/changes/route';
import { loadPlatformSupportTickets, retrySupportLinkEvent } from '@/lib/platform/support-tickets';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const pool = () => fixtureOwnerPool();
const tag = randomUUID().slice(0, 8);
const SECRET_IN = `link-in-${tag}`.padEnd(48, 'i');
const SECRET_OUT = `link-out-${tag}`.padEnd(48, 'o');
const LINK_ENV = { SUPPORT_LINK_SECRET_IN: SECRET_IN, SUPPORT_LINK_SECRET_OUT: SECRET_OUT, SUPPORT_LINK_URL: 'https://support.link.test' };
const MEMBER_TEXT = `my card is 4111 ${tag}`;
const STAFF_TEXT = `staff answer ${tag}`;
const ADMIN = `ops-${tag}@bodhinox.test`;

type Json = Record<string, unknown> & { thread?: { conversation: Record<string, unknown> } };
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function member(t: TenantFixture, role: FixtureRole, method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const id = /conversations\/([^/]+)/.exec(url)?.[1];
  const handler = (url.endsWith('/messages') ? messages.POST : url.endsWith('/csat') ? csat.POST
    : (id ? one : list)[method as 'GET' & 'PATCH' & 'POST']) as unknown as Handler;
  const response = await callRoute<Record<string, string>>(handler, await signedRequest(t.users[role], method, url, body), id ? { id } : {});
  return { status: response.status, json: (await response.json()) as Json };
}

const signed = (path: string, value: unknown, secret = SECRET_IN, t = Math.floor(Date.now() / 1000)) => {
  const raw = JSON.stringify(value);
  return new Request(`https://app.test${path}`, { method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signatureHeader(raw, secret, t) } });
};
async function sop(value: Record<string, unknown>, secret?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await events.POST(signed('/api/support-link/v1/events', value, secret));
  return { status: res.status, json: await res.json() };
}
const envelope = (accountId: string, conversationId: string, kind: string, data: Record<string, unknown>, eventId = randomUUID()) => ({
  event_id: eventId, kind, occurred_at: new Date().toISOString(), account_id: accountId, conversation_id: conversationId, seq: 1, data,
});

const outbox = (conversationId: string) => pool().query<{ id: string; kind: string; seq: number; status: string; attempts: number;
  last_error: string | null; payload: Record<string, unknown> }>(
  'SELECT id::text, kind, seq, status, attempts, last_error, payload FROM support_link_outbox WHERE conversation_id=$1 ORDER BY seq', [conversationId])
  .then((r) => r.rows);
const jobOf = (outboxId: string) => pool().query<{ status: string; tenant_id: string | null; max_attempts: number }>(
  "SELECT status, tenant_id::text, max_attempts FROM jobs WHERE type='support.link_deliver' AND dedupe_key=$1", [`support-link:${outboxId}`])
  .then((r) => r.rows[0]);

describe.skipIf(!databases)('support link on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let thread = '';
  let otherThread = '';

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'supportlink' });
    ({ a, b } = pair);
  }, 60000);
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('KHAGA_SUPPORT_ENABLED', 'true');
    for (const [k, v] of Object.entries(LINK_ENV)) vi.stubEnv(k, v);
    vi.unstubAllGlobals();
    resetStatsCache();
    resetTicketsCache();
    resetTeamCache();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (pair) {
      const ids = [a.accountId, b.accountId];
      await pool().query("DELETE FROM jobs WHERE type='support.link_deliver' AND payload->>'accountId' = ANY($1::text[])", [ids]);
      await pool().query('DELETE FROM support_link_outbox WHERE account_id = ANY($1::uuid[])', [ids]);
      await cleanupTenants(ids);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('writes ticket.created with the hand-off, numbered, with its delivery job (no workspace on the job)', async () => {
    const started = await member(a, 'agent', 'POST', '/api/support/conversations', { message: MEMBER_TEXT });
    thread = String(started.json.id);
    expect(await outbox(thread)).toEqual([]);
    const handoff = await member(a, 'agent', 'PATCH', `/api/support/conversations/${thread}`,
      { action: 'handoff', topic: 'broken', page: { path: '/inbox?token=x#y', viewport: '1280x800' } });
    expect(handoff.status).toBe(200);
    const [created] = await outbox(thread);
    expect(created).toMatchObject({ kind: 'ticket.created', seq: 1, status: 'pending', attempts: 0 });
    expect(created.payload).toMatchObject({ event_id: created.id, kind: 'ticket.created', account_id: a.accountId, conversation_id: thread, seq: 1 });
    const data = created.payload.data as Record<string, Record<string, unknown> & unknown[]>;
    expect(data.requester).toMatchObject({ user_id: a.users.agent.userId, role: 'agent' });
    expect(data.ticket).toMatchObject({ topic: 'broken' });
    expect(data.context).toMatchObject({ path: '/inbox', viewport: '1280x800' });
    // The thread so far: the member's question, Khaga's answer and Khaga's hand-off notice.
    expect((data.messages as unknown as { kind: string; body: string }[]).map((m) => m.kind)).toEqual(['customer', 'khaga', 'khaga']);
    expect(await jobOf(created.id)).toEqual({ status: 'pending', tenant_id: null, max_attempts: 8 });

    // A later member message and a resolve follow in order; a never-handed-off thread writes nothing.
    await member(a, 'agent', 'POST', `/api/support/conversations/${thread}/messages`, { message: 'Any news?' });
    const own = await member(b, 'agent', 'POST', '/api/support/conversations', { message: 'Just Khaga' });
    otherThread = String(own.json.id);
    await member(b, 'agent', 'PATCH', `/api/support/conversations/${otherThread}`, { action: 'resolve' });
    expect(await outbox(otherThread)).toEqual([]);
    expect((await outbox(thread)).map((r) => [r.kind, r.seq])).toEqual([['ticket.created', 1], ['message.created', 2]]);
  });

  it('keeps no event and no job when the transaction rolls back, and refuses an event for an unknown conversation', async () => {
    const id = randomUUID();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query("INSERT INTO support_link_outbox(id, account_id, conversation_id, kind, payload) VALUES ($1,$2,$3,'message.created','{}')",
        [id, a.accountId, thread]);
      await client.query('ROLLBACK');
      await expect(client.query("INSERT INTO support_link_outbox(account_id, conversation_id, kind, payload) VALUES ($1,$2,'message.created','{}')",
        [b.accountId, thread])).rejects.toThrow(/unknown_conversation/);
    } finally {
      client.release();
    }
    expect(await pool().query('SELECT 1 FROM support_link_outbox WHERE id=$1', [id]).then((r) => r.rowCount)).toBe(0);
    expect(await jobOf(id)).toBeUndefined();
  });

  it('delivers in order, signed with the outbound secret, retries, fails after the last attempt and waits for Retry', async () => {
    const [first, second] = await outbox(thread);
    const sent: string[] = [];
    let answer = 200;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://support.link.test/link/v1/events');
      const raw = String(init.body);
      const check = verifySignature(new Headers(init.headers).get(SIGNATURE_HEADER), raw, new Map([[kidOf(SECRET_OUT), SECRET_OUT]]),
        Math.floor(Date.now() / 1000));
      expect(check.ok).toBe(true);
      sent.push(JSON.parse(raw).event_id);
      return new Response(answer === 200 ? '{"ok":true}' : '{}', { status: answer });
    }));
    const job = (id: string, attempts = 1) => ({ payload: { outboxId: id, accountId: a.accountId }, attempts, max_attempts: 8 });

    // The link off: nothing sent, the row waits.
    expect(await deliverOutboxJob(job(first.id), {})).toBe('off');
    // The second event waits behind the first without using an attempt.
    expect(await deliverOutboxJob(job(second.id))).toBe('waiting');
    expect(sent).toEqual([]);
    await pool().query("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`support-link:${second.id}`]);
    expect(await deliverOutboxJob(job(first.id))).toBe('delivered');
    expect(sent).toEqual([first.id]);
    // Delivering the first queued the second again.
    expect((await jobOf(second.id)).status).toBe('pending');
    expect(await deliverOutboxJob(job(first.id))).toBe('gone');

    answer = 500;
    await expect(deliverOutboxJob(job(second.id, 1))).rejects.toBeInstanceOf(LinkDeliveryError);
    expect((await outbox(thread))[1]).toMatchObject({ status: 'pending', attempts: 1, last_error: 'http_500' });
    await expect(deliverOutboxJob(job(second.id, 8))).rejects.toBeInstanceOf(LinkDeliveryError);
    expect((await outbox(thread))[1]).toMatchObject({ status: 'failed', attempts: 2 });
    // A failed event is never picked up again by the sweep.
    resetSweepClock();
    await sweepSupportLink();
    expect((await outbox(thread))[1].status).toBe('failed');

    if (platformUrl) {
      await expect(retrySupportLinkEvent(ADMIN, first.id)).rejects.toMatchObject({ status: 409, code: 'not_failed' });
      await expect(retrySupportLinkEvent(ADMIN, randomUUID())).rejects.toMatchObject({ status: 404 });
      await retrySupportLinkEvent(ADMIN, second.id);
      expect((await outbox(thread))[1]).toMatchObject({ status: 'pending', attempts: 0, last_error: null });
      expect((await jobOf(second.id)).status).toBe('pending');
      const audit = await pool().query("SELECT action, target_ref FROM platform_audit_log WHERE admin_email=$1", [ADMIN]);
      expect(audit.rows).toEqual([{ action: 'support_link.retry', target_ref: second.id }]);
      answer = 200;
      expect(await deliverOutboxJob(job(second.id))).toBe('delivered');
    }
  });

  it('applies SOP events once, with system lines and one notification for the requester only', async () => {
    const queuedId = randomUUID();
    const queued = envelope(a.accountId, thread, 'ticket.queued', { ticket_key: 'CS-1001' }, queuedId);
    expect(await sop(queued)).toEqual({ status: 200, json: { ok: true } });
    expect(await sop(queued)).toEqual({ status: 200, json: { ok: true, duplicate: true } });

    expect((await sop(envelope(a.accountId, thread, 'ticket.assigned',
      { ticket_key: 'CS-1001', status: 'open', agent_ref: `agent-${tag}`, display_name: 'Asha Rao', email: `asha-${tag}@bodhinox.test` }))).status).toBe(200);
    const staffMessage = randomUUID();
    const reply = envelope(a.accountId, thread, 'staff.message.created', { ticket_key: 'CS-1001', agent_ref: `agent-${tag}`, display_name: 'Asha Rao',
      email: `asha-${tag}@bodhinox.test`, message: { id: staffMessage, body: STAFF_TEXT, occurred_at: new Date().toISOString() } });
    expect((await sop(reply)).status).toBe(200);
    expect((await sop({ ...reply, event_id: randomUUID() })).status).toBe(200); // same message, new event id: stored once
    expect((await sop(envelope(a.accountId, thread, 'ticket.status', { ticket_key: 'CS-1001', status: 'pending' }))).status).toBe(200);
    expect((await sop(envelope(a.accountId, thread, 'ticket.status', { ticket_key: 'CS-1001', status: 'solved', agent_ref: `agent-${tag}` }))).status).toBe(200);
    expect((await sop(envelope(a.accountId, thread, 'ticket.viewed', { ticket_key: 'CS-1001', agent_ref: `agent-${tag}` }))).status).toBe(200);

    const conv = (await pool().query('SELECT ticket_key, ticket_status, status, assignee_name FROM support_conversations WHERE id=$1', [thread])).rows[0];
    expect(conv).toEqual({ ticket_key: 'CS-1001', ticket_status: 'solved', status: 'resolved', assignee_name: 'Asha' });
    const lines = (await pool().query("SELECT system_event FROM support_messages WHERE conversation_id=$1 AND author='system' ORDER BY created_at, id",
      [thread])).rows.map((r) => r.system_event);
    expect(lines).toEqual(['ticket_queued', 'ticket_assigned', 'ticket_pending', 'ticket_solved']);
    // The assignment line carries the first name (the panel translates it); no other line does, and no email.
    const named = (await pool().query("SELECT system_event, staff_name, staff_email FROM support_messages WHERE conversation_id=$1 AND author='system' AND staff_name IS NOT NULL",
      [thread])).rows;
    expect(named).toEqual([{ system_event: 'ticket_assigned', staff_name: 'Asha', staff_email: null }]);
    const shown = await member(a, 'agent', 'GET', `/api/support/conversations/${thread}`);
    expect((shown.json.messages as { systemEvent: string | null; staffName: string | null }[]).find((m) => m.systemEvent === 'ticket_assigned'))
      .toMatchObject({ staffName: 'Asha' });
    await expect(pool().query("INSERT INTO support_messages(account_id,conversation_id,author,system_event,staff_email,body) VALUES($1,$2,'system','x_y','a@b.test','x')",
      [a.accountId, thread])).rejects.toMatchObject({ code: '23514' });
    expect((await pool().query("SELECT count(*)::int AS n FROM support_messages WHERE id=$1 AND author='staff'", [staffMessage])).rows[0].n).toBe(1);

    const notes = (await pool().query('SELECT user_id::text, title, body, link FROM notifications WHERE account_id=$1 AND type=$2 ORDER BY created_at',
      [a.accountId, 'support_update'])).rows;
    expect(notes.map((n) => n.title)).toEqual(['Ticket CS-1001 is in the queue', 'Asha is handling CS-1001', 'New reply on CS-1001',
      'CS-1001 needs your reply', 'CS-1001 resolved']);
    expect(new Set(notes.map((n) => n.user_id))).toEqual(new Set([a.users.agent.userId]));
    expect(notes.every((n) => n.link === `/dashboard?support=${thread}`)).toBe(true);
    const stored = JSON.stringify(notes) + JSON.stringify((await pool().query('SELECT metadata FROM audit_logs WHERE account_id=$1', [a.accountId])).rows);
    expect(stored).not.toContain(STAFF_TEXT);
    expect(stored).not.toContain(MEMBER_TEXT);
    expect(stored).not.toContain('asha-');
    const audit = (await pool().query("SELECT action, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'support.%' ORDER BY created_at",
      [a.accountId])).rows;
    expect(audit.map((r) => r.action)).toEqual(['support.replied', 'support.status', 'support.status', 'support.viewed']);
    expect(audit[0].metadata).toMatchObject({ agent_ref: `agent-${tag}`, ticket_key: 'CS-1001', chars: STAFF_TEXT.length });

    // The member's rating goes out as csat.submitted.
    expect((await member(a, 'agent', 'POST', `/api/support/conversations/${thread}/csat`, { rating: 'good' })).status).toBe(200);
    expect((await outbox(thread)).at(-1)).toMatchObject({ kind: 'csat.submitted' });
    expect((await outbox(thread)).at(-1)!.payload.data).toEqual({ ticket_key: 'CS-1001', rating: 'good' });
  });

  it('never applies an event to another workspace thread, and keeps no receipt for a refused event', async () => {
    const eventId = randomUUID();
    const wrong = envelope(b.accountId, thread, 'ticket.status', { status: 'on_hold' }, eventId);
    expect(await sop(wrong)).toEqual({ status: 409, json: { error: 'unknown_conversation' } });
    expect(await sop(envelope(a.accountId, otherThread, 'ticket.status', { status: 'on_hold' }))).toMatchObject({ status: 409 });
    expect(await sop(envelope(a.accountId, thread, 'ticket.status', { status: 'everything' }))).toMatchObject({ status: 422 });
    expect(await sop(envelope(a.accountId, thread, 'internal.note.created', { body: 'secret' }))).toMatchObject({ status: 422 });
    expect(await pool().query('SELECT 1 FROM support_link_receipts WHERE event_id=$1', [eventId]).then((r) => r.rowCount)).toBe(0);
    // The same event id, now for the right workspace, applies (the refusal kept nothing).
    expect(await sop({ ...wrong, account_id: a.accountId })).toEqual({ status: 200, json: { ok: true } });
    expect((await pool().query('SELECT ticket_status FROM support_conversations WHERE id=$1', [thread])).rows[0].ticket_status).toBe('on_hold');
    // A bad signature or the switch off changes nothing.
    expect(await sop(envelope(a.accountId, thread, 'ticket.status', { status: 'open' }), SECRET_OUT)).toMatchObject({ status: 401 });
    vi.stubEnv('SUPPORT_LINK_ENABLED', 'false');
    expect(await sop(envelope(a.accountId, thread, 'ticket.status', { status: 'open' }))).toMatchObject({ status: 503 });
    expect((await pool().query('SELECT ticket_status FROM support_conversations WHERE id=$1', [thread])).rows[0].ticket_status).toBe('on_hold');
  });

  it('serves a file URL only for an attached file of that workspace and conversation', async () => {
    const [msg] = (await pool().query("SELECT id::text FROM support_messages WHERE conversation_id=$1 AND author='member' LIMIT 1", [thread])).rows;
    const insert = (state: string, messageId: string | null) => pool().query<{ id: string }>(`INSERT INTO support_attachments(account_id, conversation_id,
      message_id, user_id, kind, name, mime, size, sha256, object_key, state) VALUES ($1,$2,$3,$4,'file','a.txt','text/plain',4,$5,$6,$7) RETURNING id::text`,
    [a.accountId, thread, messageId, a.users.agent.userId, 'a'.repeat(64), `obj-${randomUUID()}`, state]).then((r) => r.rows[0].id);
    const attached = await insert('attached', msg.id);
    const draft = await insert('draft', null);
    const ask = async (value: Record<string, unknown>) => {
      const res = await files.POST(signed('/api/support-link/v1/files/url', value));
      return [res.status, (await res.json()).error ?? null];
    };
    const base = { attachment_id: attached, account_id: a.accountId, conversation_id: thread };
    expect(await ask({ ...base, account_id: b.accountId })).toEqual([404, 'not_found']);
    expect(await ask({ ...base, conversation_id: otherThread })).toEqual([404, 'not_found']);
    expect(await ask({ ...base, attachment_id: draft })).toEqual([404, 'not_found']);
    expect(await ask({ ...base, extra: 1 })).toEqual([422, 'invalid']);
    const ok = await ask(base);
    expect([200, 503]).toContain(ok[0]); // 503 storage_unavailable when the test runs without object storage
  });

  it('pages the catch-up feed by cursor (settled events only, each once)', async () => {
    await pool().query("UPDATE support_link_outbox SET created_at = created_at - interval '5 minutes' WHERE account_id=$1", [a.accountId]);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const res = await changes.POST(signed('/api/support-link/v1/changes', { cursor }));
      expect(res.status).toBe(200);
      const page = await res.json() as { events: { event_id: string; account_id: string }[]; next_cursor: string | null; has_more: boolean };
      seen.push(...page.events.filter((e) => e.account_id === a.accountId).map((e) => e.event_id));
      cursor = page.next_cursor;
      if (!page.has_more) break;
    }
    const ours = (await outbox(thread)).map((r) => r.id);
    expect(seen).toEqual(expect.arrayContaining(ours));
    expect(new Set(seen).size).toBe(seen.length);
    const bad = await changes.POST(signed('/api/support-link/v1/changes', { cursor: 'nope' }));
    expect(bad.status).toBe(422);
  });

  it.skipIf(!platformUrl)('shows the console projection when the SOP app is unreachable, with keys and first names only', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    const data = await loadPlatformSupportTickets(LINK_ENV);
    expect(data.source).toBe('projection');
    expect(data.counts.breaching).toBeNull();
    const row = data.tickets.find((r) => r.ticketKey === 'CS-1001');
    expect(row).toMatchObject({ accountId: a.accountId, status: 'on_hold', assigneeName: 'Asha' });
    expect(data.supportTicketUrl).toBe('https://support.link.test/support/tickets/');
    const text = JSON.stringify(data);
    for (const secret of [SECRET_IN, SECRET_OUT, MEMBER_TEXT, STAFF_TEXT, 'asha-']) expect(text).not.toContain(secret);
  });

  it.skipIf(!platformUrl)('lists live SOP rows with workspace names from chat data, and staff emails only when asked', async () => {
    const row = (key: string, accountId: string) => ({ ticket_key: key, account_id: accountId, status: 'open', retest_state: 'assigned',
      priority: 'normal', queue: null, assignee_name: 'Asha', retester_name: 'Ravi', test_id: 'CON-PPL-01', created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-02T00:00:00Z', subject: MEMBER_TEXT });
    const member = { ref: randomUUID(), name: 'Asha Rao', email: `asha-${tag}@staff.test`, hub_role: 'tester', hub_status: 'approved',
      support_role: 'agent', tester: true, active: true, away: false, mfa: true, open: 1, retest: 1, solved_week: 0, password_hash: `pw-${tag}` };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/link/v1/tickets')) return json({ tickets: [row('CS-9001', a.accountId), row('CS-9002', b.accountId)], next_cursor: null });
      if (url.endsWith('/link/v1/team')) return json({ members: [member], generated_at: '2026-12-02T00:00:00Z' });
      return new Response('{}', { status: 404 });
    }));
    const { rows: [nameB] } = await pool().query<{ name: string }>('SELECT name FROM accounts WHERE id = $1', [b.accountId]);
    const data = await loadPlatformSupportTickets(LINK_ENV);
    expect(data.ticketsSource).toBe('live');
    expect(data.tickets.map((r) => [r.ticketKey, r.accountName, r.retestState, r.testId])).toEqual([
      ['CS-9001', expect.any(String), 'assigned', 'CON-PPL-01'], ['CS-9002', nameB.name, 'assigned', 'CON-PPL-01']]);
    expect(data.team?.members[0]).toMatchObject({ name: 'Asha Rao', email: null });
    const text = JSON.stringify(data);
    for (const secret of [MEMBER_TEXT, `pw-${tag}`, `asha-${tag}`]) expect(text).not.toContain(secret);
    resetTicketsCache();
    resetTeamCache();
    expect((await loadPlatformSupportTickets(LINK_ENV, { includeEmails: true })).team?.members[0].email).toBe(`asha-${tag}@staff.test`);
  });

  it('keeps the link and console functions away from tenant roles', async () => {
    const app = new pg.Client({ connectionString: databases!.app });
    await app.connect();
    try {
      for (const sql of [`SELECT crm_support_link_apply('${a.accountId}', '${thread}', 'ticket.viewed', '{}')`,
        'SELECT * FROM crm_support_link_changes(NULL, NULL, 1)', 'SELECT * FROM crm_support_link_stuck(1)',
        'SELECT crm_platform_support_tickets(1)', 'SELECT crm_platform_support_link_health()',
        `SELECT crm_platform_support_link_retry('${randomUUID()}', 'x@y.test')`])
        await expect(app.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });
  it("sends a note's location fields to the support app, cleaned, with the member's message", async () => {
    const location = { area: 'contacts.import', crumbs: ['Bodhinox Connect', 'Contacts', 'Import contacts', '"Import" button'],
      files: ['src/components/contacts/import-modal.tsx'], route: `/contacts/${randomUUID()}`, query: { view: 'all', q: 'secret' }, tab: null, dialog: null };
    const annotation = { id: randomUUID(), path: '/contacts', element: { tag: 'button', role: null, label: 'Import' }, note: 'Nothing happens',
      selector: 'main > button', rect: null, viewport: null, screenshot_id: null, captured_at: new Date().toISOString(),
      location: { ...location, extra: 'dropped' },
      page: { build: 'abc1234', theme: 'dark', locale: 'en', device: 'desktop', role: 'agent' },
      errors: [{ type: 'network', at: '2026-12-07T10:00:00.000Z', method: 'POST', route: '/api/contacts/import?x=1', status: 500 }],
      report: { kind: 'bug', did: 'Importing a file', expected: 'New contacts', happened: 'Call me on +91 98765 43210' } };
    const sent = await member(a, 'agent', 'POST', `/api/support/conversations/${thread}/messages`, { message: 'Here it is', annotations: [annotation] });
    expect(sent.status).toBeLessThan(300);
    const rows = await outbox(thread);
    const last = rows[rows.length - 1];
    expect(last.kind).toBe('message.created');
    const [note] = (last.payload.data as { message: { annotations: Record<string, unknown>[] } }).message.annotations;
    expect(note.location).toEqual({ ...location, route: '/contacts/[id]', query: { view: 'all' } });
    expect(note.page).toEqual(annotation.page);
    expect(note.errors).toEqual([{ type: 'network', at: '2026-12-07T10:00:00.000Z', method: 'POST', route: '/api/contacts/import', status: 500 }]);
    expect(note.report).toEqual({ kind: 'bug', did: 'Importing a file', expected: 'New contacts', happened: null });
    expect(JSON.stringify(last.payload)).not.toContain('98765');
  });

  it('a first message with handoff writes one ticket.created with the note and its screenshot; a refused one writes nothing', async () => {
    const user = a.users.admin.userId;
    const shot = randomUUID();
    await pool().query(`INSERT INTO support_attachments(id,account_id,user_id,kind,name,mime,size,width,height,sha256,object_key)
      VALUES($1,$2,$3,'screenshot','screenshot.webp','image/webp',2048,800,450,$4,$5)`,
    [shot, a.accountId, user, 'b'.repeat(64), `account-${a.accountId}/support/drafts/${user}/${shot}`]);
    const draft = (await pool().query<{ id: string }>(`INSERT INTO support_drafts(account_id,user_id,path,selector,element,note,screenshot_id,details)
      VALUES($1,$2,'/contacts','main > table','{"tag":"table"}','Add a CSV column',$3,$4) RETURNING id::text`,
    [a.accountId, user, shot, JSON.stringify({ report: { kind: 'idea', did: null, expected: null, happened: null } })])).rows[0].id;
    const events = () => pool().query<{ n: number }>('SELECT count(*)::int AS n FROM support_link_outbox WHERE account_id=$1', [a.accountId])
      .then((r) => r.rows[0].n);
    const jobs = () => pool().query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE type='support.link_deliver'").then((r) => r.rows[0].n);
    const [eventsBefore, jobsBefore] = [await events(), await jobs()];

    // Another workspace's note in the same send: the whole start rolls back, with no event and no job.
    const foreign = (await pool().query<{ id: string }>(`INSERT INTO support_drafts(account_id,user_id,path,selector,element,note)
      VALUES($1,$2,'/inbox','main','{"tag":"main"}','x') RETURNING id::text`, [b.accountId, b.users.admin.userId])).rows[0].id;
    const refused = await member(a, 'admin', 'POST', '/api/support/conversations',
      { message: 'Add a CSV column', draftIds: [draft, foreign], handoff: { topic: 'idea' } });
    expect(refused.status).toBe(400);
    expect([await events(), await jobs()]).toEqual([eventsBefore, jobsBefore]);

    const started = await member(a, 'admin', 'POST', '/api/support/conversations',
      { message: 'Add a CSV column', draftIds: [draft], clientRef: randomUUID(), handoff: { topic: 'idea', page: { path: '/contacts?q=asha#x', viewport: '1440x900' } } });
    expect(started.status).toBe(201);
    const rows = await outbox(String(started.json.id));
    expect(rows.map((r) => r.kind)).toEqual(['ticket.created']);
    expect(await jobOf(rows[0].id)).toMatchObject({ status: 'pending' });
    const data = rows[0].payload.data as { ticket: Record<string, unknown>; context: Record<string, unknown>;
      messages: { kind: string; annotations: { report?: { kind: string } }[]; attachments: Record<string, unknown>[] }[] };
    expect(data.ticket).toMatchObject({ topic: 'idea' });
    expect(data.context).toMatchObject({ path: '/contacts', viewport: '1440x900' });
    // The member's message and the hand-off notice, with no Khaga answer between them.
    expect(data.messages.map((m) => m.kind)).toEqual(['customer', 'khaga']);
    expect(data.messages[0].annotations[0].report?.kind).toBe('idea');
    expect(data.messages[0].attachments).toEqual([{ id: shot, kind: 'screenshot', name: 'screenshot.webp', mime: 'image/webp', size: 2048, width: 800, height: 450 }]);
    await pool().query('DELETE FROM support_drafts WHERE id=$1', [foreign]);
  });
});
