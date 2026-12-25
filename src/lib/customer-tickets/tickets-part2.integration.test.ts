// v2.2-e on PostgreSQL: a ticket is alerted once as due and once as overdue, only to people who can see it; the workspace's
// own fields, saved views and settings stay inside the workspace (and the member); the solved message goes at most once, only
// inside the 24-hour window, and an unclear send is never repeated; webhooks carry ids only and are queued once per change.
// WhatsApp is never called: the engine sender is a fake. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ text: vi.fn(), bodies: [] as { url: string; body: string; headers: Record<string, string> }[] }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text, engineSendTemplate: vi.fn(), engineSendInteractive: vi.fn() }));
vi.mock('@/lib/webhooks/ssrf', async (original) => ({ ...(await original<object>()), isDeliverableUrl: async () => true }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<object>()),
  safeFetch: async (url: string, init: { body: string; headers: Record<string, string> }) => { h.bodies.push({ url, ...init }); return { ok: true, status: 200 }; } }));

import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { deliverQueuedWebhook } from '@/lib/webhooks/deliver';
import { withLeaseScope } from '@/lib/jobs/lease';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { createTicket, getTicket, listTicketPage, updateTicket } from './core';
import { runTicketDueSweep, scheduleTicketDueSweeps } from './due';
import { createTicketField, deleteTicketField, listTicketFields, updateTicketField } from './fields';
import type { TicketFilters } from './filters';
import { addDays, localDay, localMidnight } from '@/lib/analytics/range';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { getTicketSettings, saveTicketSettings } from './settings';
import { runTicketSolvedMessage } from './solved-message';
import { createTicketView, deleteTicketView, listTicketViews, updateTicketView } from './views';
import { handleTicketEventJob } from './webhook-events';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), outsiderA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, outsiderA, viewerA, ownerB];
type Who = TenantContext & { userId: string };
const as = (userId: string, role: NonNullable<TenantContext['role']>, accountId: string = A): Who => ({ accountId, userId, role });
const boss = as(ownerA, 'owner'), admin = as(adminA, 'admin'), agent = as(agentA, 'agent'), outsider = as(outsiderA, 'agent'), viewer = as(viewerA, 'viewer');
const bossB = as(ownerB, 'owner', B);
const seed = String(Date.now()).slice(-7);
const SECRET = 'Ticket text 4711';
const MINUTE = 60_000, HOUR = 60 * MINUTE;
let owner: pg.Client;
let phone = 0;

const rows = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows as T[];
const one = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
/** A chat whose customer last wrote `age` ms ago (null: never). */
async function chat(options: { assignee?: string | null; channel?: string; age?: number | null; account?: string; user?: string } = {}) {
  const { assignee = null, channel = 'whatsapp', age = HOUR, account = A, user = ownerA } = options;
  const contactId = await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)', [account, user, `9196${seed}${String(phone++).padStart(2, '0')}`, 'Asha']);
  const instagram = channel === 'instagram' ? await one("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,$3,'synthetic',$4)",
    [account, randomUUID().replace(/\D/g, ''), `t_${randomUUID().slice(0, 8)}`, user]) : null;
  const widget = channel === 'webchat' ? await one('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3)',
    [account, 'Site', `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]) : null;
  const id = await one('INSERT INTO conversations(account_id,user_id,contact_id,channel,assigned_agent_id,instagram_account_id,web_widget_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [account, user, contactId, channel, assignee, instagram, widget]);
  if (age !== null)
    await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hello',$3)",
      [account, id, new Date(Date.now() - age)]);
  return { id, contactId };
}
const run = <T>(who: Who, work: (tx: TenantTransaction) => Promise<T>) => withTenant(who, work);
const create = (who: Who, body: Record<string, unknown>) => run(who, (tx) => createTicket(tx, who.accountId, who.userId, { subject: SECRET, ...body }));
const patch = (who: Who, id: string, body: Record<string, unknown>) => run(who, (tx) => updateTicket(tx, who.accountId, who.userId, id, body));
const read = (who: Who, id: string) => run(who, (tx) => getTicket(tx, who.accountId, id));
const list = (who: Who, filters: TicketFilters = {}, more: { limit?: number; cursor?: string; contactId?: string } = {}) =>
  run(who, (tx) => listTicketPage(tx, who.accountId, { limit: 200, ...more, filters }));
const marks = async (id: string) => (await rows<{ due_alert_sent_at: Date | null; overdue_marked_at: Date | null }>('SELECT due_alert_sent_at, overdue_marked_at FROM tickets WHERE id=$1', [id]))[0];
const alerts = (ticketId: string) => rows<{ user_id: string; kind: string }>("SELECT user_id::text AS user_id, split_part(dedupe_key, ':', 1) AS kind FROM notifications WHERE link=$1 ORDER BY created_at, dedupe_key",
  [`/tickets?ticket=${ticketId}`]);
const notices = (ticketId: string) => rows<{ id: string; event_id: string; status: string; reason: string | null; requested_by: string }>(
  'SELECT id::text AS id, event_id::text AS event_id, status, reason, requested_by::text AS requested_by FROM ticket_customer_notices WHERE ticket_id=$1 ORDER BY created_at, id', [ticketId]);
const intents = (ticketId: string) => rows<{ key: string; status: string }>("SELECT idempotency_key AS key, status FROM outbound_intents WHERE idempotency_key LIKE $1", [`%:ticket-solved:${ticketId}:%`]);
const jobs = (type: string, account = A) => rows<{ id: string; payload: Record<string, string>; dedupe_key: string }>('SELECT id::text AS id, payload, dedupe_key FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY created_at, id', [account, type]);
const solveAndNotify = async (options: Parameters<typeof chat>[0] = {}) => {
  const c = await chat(options);
  const ticket = await create(agent, { conversation_id: c.id });
  await patch(agent, ticket.id, { status: 'solved', notify_customer: true });
  const [notice] = await notices(ticket.id);
  return { c, ticket, notice };
};
/** The provider call itself fails: beforeSend has passed. */
const failing = (error: Error) => async (args: { beforeSend: () => Promise<void> }) => { await args.beforeSend(); throw error; };
const TEXT = 'Ticket {{ticket_number}} is solved.';
const setting = (enabled: boolean, text: string | null = TEXT) => run(admin, (tx) => saveTicketSettings(tx, A, adminA, { solved_message_enabled: enabled, solved_message_text: text }));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('customer tickets part 2 on PostgreSQL (v2.2-e)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Ticket test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tickets A',$2),($3,'Tickets B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'viewer'),($7,$8,'owner')`, [A, ownerA, adminA, agentA, outsiderA, viewerA, B, ownerB]);
    await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'all')", [A]);
  });
  beforeEach(async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    h.text.mockReset();
    h.text.mockImplementation(async (args: { beforeSend?: () => Promise<void> }) => { await args.beforeSend?.(); return { whatsapp_message_id: 'wamid.x' }; });
    h.bodies.length = 0;
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('due and overdue alerts', () => {
    it('tells the assignee once that a ticket is due soon, also under concurrent sweeps, and again after the due date moves', async () => {
      const c = await chat();
      const soon = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: new Date(Date.now() + 30 * MINUTE).toISOString() });
      const later = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: new Date(Date.now() + 3 * HOUR).toISOString() });
      const results = await Promise.all([runTicketDueSweep(A), runTicketDueSweep(A), runTicketDueSweep(A)]);
      expect(results.reduce((sum, r) => sum + r.dueSoon, 0)).toBe(1);
      expect(await alerts(soon.id)).toEqual([{ user_id: agentA, kind: 'ticket-due' }]);
      expect(await alerts(later.id)).toEqual([]);
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 0, dueSoon: 0 });
      // Another field keeps the mark; a new due date clears it and alerts again.
      await patch(boss, soon.id, { priority: 'high' });
      expect((await marks(soon.id)).due_alert_sent_at).not.toBeNull();
      await patch(boss, soon.id, { due_at: new Date(Date.now() + 40 * MINUTE).toISOString() });
      expect(await marks(soon.id)).toEqual({ due_alert_sent_at: null, overdue_marked_at: null });
      expect((await runTicketDueSweep(A)).dueSoon).toBe(1);
      expect(await alerts(soon.id)).toHaveLength(2);
    });

    it('alerts again when the due date is moved away and back to a time already alerted', async () => {
      const c = await chat();
      const at = { soon: new Date(Date.now() + 30 * MINUTE).toISOString(), late: new Date(Date.now() - HOUR).toISOString() };
      const away = new Date(Date.now() + 72 * HOUR).toISOString();
      const soon = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: at.soon });
      const late = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: at.late });
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 1, dueSoon: 1 });
      for (const [ticket, due] of [[soon, at.soon], [late, at.late]] as const) {
        await patch(boss, ticket.id, { due_at: away });
        await patch(boss, ticket.id, { due_at: due });
      }
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 1, dueSoon: 1 });
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 0, dueSoon: 0 });
      expect((await alerts(soon.id)).map((a) => a.kind)).toEqual(['ticket-due', 'ticket-due']);
      expect((await alerts(late.id)).map((a) => a.kind)).toEqual(['ticket-overdue', 'ticket-overdue']);
    });

    it('marks a ticket overdue once; one first seen late gets only that alert; solved and closed ones none until reopened', async () => {
      const c = await chat();
      const past = new Date(Date.now() - HOUR).toISOString();
      const late = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: past });
      const solved = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: past });
      const closed = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: past });
      await patch(boss, solved.id, { status: 'solved' });
      await patch(boss, closed.id, { status: 'closed' });
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 1, dueSoon: 0 });
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 0, dueSoon: 0 });
      expect(await alerts(late.id)).toEqual([{ user_id: agentA, kind: 'ticket-overdue' }]);
      for (const ticket of [solved, closed]) expect(await marks(ticket.id)).toEqual({ due_alert_sent_at: null, overdue_marked_at: null });
      await patch(boss, solved.id, { status: 'open' });
      expect((await runTicketDueSweep(A)).overdue).toBe(1);
      expect((await read(boss, late.id)).ticket.overdue_at).not.toBeNull();
    });

    it('a picked due day is alerted from that morning, not an hour before midnight', async () => {
      const zone = 'Asia/Kolkata', today = localDay(new Date(), zone);
      const endOf = (day: string) => new Date(localMidnight(addDays(day, 1), zone).getTime() - MINUTE).toISOString();
      const c = await chat();
      const ticket = await create(boss, { conversation_id: c.id, assigned_to: agentA, due_at: endOf(addDays(today, 3)) });
      const stored = async () => (await rows<{ at: Date | null }>('SELECT due_alert_at AS at FROM tickets WHERE id=$1', [ticket.id]))[0].at;
      expect(await stored()).toEqual(new Date(`${addDays(today, 3)}T03:30:00Z`)); // 09:00 in India
      expect((await runTicketDueSweep(A)).dueSoon).toBe(0);
      // The morning has come while the end of the day is hours away.
      await owner.query("UPDATE tickets SET due_at=now() + interval '14 hours', due_alert_at=now() - interval '1 minute' WHERE id=$1", [ticket.id]);
      await scheduleTicketDueSweeps();
      expect(await jobs('tickets.due_sweep')).toHaveLength(1);
      expect(await runTicketDueSweep(A)).toEqual({ overdue: 0, dueSoon: 1 });
      expect(await alerts(ticket.id)).toEqual([{ user_id: agentA, kind: 'ticket-due' }]);
      // An exact time, and no due date, go back to the hour before.
      await patch(boss, ticket.id, { due_at: new Date(Date.now() + 30 * HOUR + 1).toISOString() });
      expect(await stored()).toBeNull();
      await patch(boss, ticket.id, { due_at: endOf(addDays(today, 5)) });
      expect(await stored()).not.toBeNull();
      await patch(boss, ticket.id, { due_at: null });
      expect(await stored()).toBeNull();
    });

    it('goes only to someone who can see the ticket, and says nothing about it', async () => {
      await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
      try {
        const c = await chat({ assignee: agentA });
        const due = new Date(Date.now() - HOUR).toISOString();
        // The assignee cannot see the chat, so the creator is told; with neither, the owner and the admins.
        const first = await create(agent, { conversation_id: c.id, assigned_to: outsiderA, due_at: due });
        const second = await create(boss, { conversation_id: c.id, assigned_to: outsiderA, due_at: due });
        await owner.query('UPDATE tickets SET created_by=$2 WHERE id=$1', [second.id, outsiderA]);
        await runTicketDueSweep(A);
        expect((await alerts(first.id)).map((a) => a.user_id)).toEqual([agentA]);
        expect((await alerts(second.id)).map((a) => a.user_id).sort()).toEqual([ownerA, adminA].sort());
        const [stored] = await rows('SELECT * FROM notifications WHERE link=$1', [`/tickets?ticket=${first.id}`]);
        expect(stored).toMatchObject({ type: 'task_due', title: 'A ticket is overdue' });
        expect(JSON.stringify(stored)).not.toMatch(new RegExp(`${SECRET}|Asha|${c.id}|${c.contactId}|#${first.number}\\b`));
      } finally {
        await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
      }
    });

    it('is scheduled only for workspaces with something to mark, once a minute', async () => {
      await runTicketDueSweep(A);
      await scheduleTicketDueSweeps();
      expect(await jobs('tickets.due_sweep')).toEqual([]);
      const c = await chat();
      await create(boss, { conversation_id: c.id, due_at: new Date(Date.now() - HOUR).toISOString() });
      const now = Date.now();
      await scheduleTicketDueSweeps(now);
      await scheduleTicketDueSweeps(now);
      expect(await jobs('tickets.due_sweep')).toHaveLength(1);
      expect(await jobs('tickets.due_sweep', B)).toEqual([]);
      await runTicketDueSweep(A);
    });
  });

  describe('ticket fields', () => {
    const add = (who: Who, body: Record<string, unknown>) => run(who, (tx) => createTicketField(tx, who.accountId, who.userId, body));

    it('stay in their workspace, and only admins change them', async () => {
      const field = await add(admin, { name: `Order ${randomUUID().slice(0, 6)}`, type: 'text' });
      const c = await chat();
      const ticket = await create(agent, { conversation_id: c.id });
      expect((await run(bossB, (tx) => listTicketFields(tx, B))).some((f) => f.id === field.id)).toBe(false);
      await expect(run(bossB, (tx) => updateTicketField(tx, B, field.id, { name: 'x' }))).rejects.toMatchObject({ code: 'not_found' });
      await expect(run(bossB, (tx) => deleteTicketField(tx, B, field.id))).rejects.toMatchObject({ code: 'not_found' });
      for (const who of [agent, viewer]) {
        await expect(add(who, { name: 'Mine', type: 'text' })).rejects.toThrow(/row-level security|42501/i);
        await expect(run(who, (tx) => deleteTicketField(tx, A, field.id))).rejects.toMatchObject({ code: 'not_found' });
      }
      // Another workspace's field is refused on its key, and nothing of the change is kept.
      const theirs = await add(bossB, { name: 'Theirs', type: 'text' });
      await expect(patch(agent, ticket.id, { subject: 'changed', fields: { [theirs.id]: 'x' } })).rejects.toMatchObject({ code: 'invalid', field: 'fields' });
      expect((await read(agent, ticket.id)).ticket.subject).toBe(SECRET);
      await expect(run(agent, (tx) => tx.$executeRaw`INSERT INTO ticket_field_values(ticket_id,field_id,value) VALUES(${ticket.id}::uuid,${theirs.id}::uuid,'x')`))
        .rejects.toThrow(/foreign key|23503/i);
      await expect(run(bossB, (tx) => tx.$executeRaw`INSERT INTO ticket_field_values(ticket_id,field_id,value) VALUES(${ticket.id}::uuid,${theirs.id}::uuid,'x')`))
        .rejects.toThrow(/foreign key|23503/i);
      await expect(run(viewer, (tx) => tx.$executeRaw`INSERT INTO ticket_field_values(ticket_id,field_id,value) VALUES(${ticket.id}::uuid,${field.id}::uuid,'x')`))
        .rejects.toThrow(/row-level security|42501/i);
    });

    it('an agent sets checked values; they leave no history, and go with the choice or the field', async () => {
      const contactFields = await rows('SELECT count(*)::int AS n FROM custom_fields WHERE account_id=$1', [A]);
      const text = await add(admin, { name: 'Serial', type: 'text' }), size = await add(admin, { name: 'Size', type: 'choice', choices: ['Small', 'Large'] });
      const c = await chat();
      const ticket = await create(agent, { conversation_id: c.id });
      const values = async () => Object.fromEntries((await read(agent, ticket.id)).fields.filter((f) => f.value !== null).map((f) => [f.name, f.value]));
      await patch(agent, ticket.id, { fields: { [text.id]: ' SN-1 ', [size.id]: ' large ' } });
      expect(await values()).toEqual({ Serial: 'SN-1', Size: 'Large' });
      expect((await read(agent, ticket.id)).events).toHaveLength(1);
      const before = (await read(agent, ticket.id)).ticket.updated_at;
      await patch(agent, ticket.id, { fields: { [text.id]: 'SN-1' } });
      expect((await read(agent, ticket.id)).ticket.updated_at).toEqual(before);
      await expect(patch(agent, ticket.id, { fields: { [size.id]: 'Huge' } })).rejects.toMatchObject({ field: 'fields' });
      await run(admin, (tx) => updateTicketField(tx, A, size.id, { choices: ['Small', 'Medium'] }));
      expect(await values()).toEqual({ Serial: 'SN-1' });
      await patch(agent, ticket.id, { fields: { [size.id]: 'Small', [text.id]: null } });
      expect(await values()).toEqual({ Size: 'Small' });
      // Only the capitals changed: the value stays, under the new spelling.
      await run(admin, (tx) => updateTicketField(tx, A, size.id, { choices: ['small', 'Medium'] }));
      expect(await values()).toEqual({ Size: 'small' });
      await run(admin, (tx) => deleteTicketField(tx, A, size.id));
      expect(await rows('SELECT 1 FROM ticket_field_values WHERE ticket_id=$1', [ticket.id])).toEqual([]);
      await patch(agent, ticket.id, { status: 'closed' });
      await expect(patch(agent, ticket.id, { fields: { [text.id]: 'x' } })).rejects.toMatchObject({ code: 'conflict' });
      expect(await rows('SELECT count(*)::int AS n FROM custom_fields WHERE account_id=$1', [A])).toEqual(contactFields);
    });

    it('names are unique and the 21st field is refused, also under concurrent saves', async () => {
      await owner.query('DELETE FROM ticket_fields WHERE account_id=$1', [A]);
      const made = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => add(admin, { name: `F${i}`, type: 'text' })));
      expect(made.filter((r) => r.status === 'fulfilled')).toHaveLength(20);
      for (const r of made) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'limit' });
      const [first] = await run(admin, (tx) => listTicketFields(tx, A));
      await owner.query('DELETE FROM ticket_fields WHERE account_id=$1 AND id<>$2', [A, first.id]);
      await expect(add(admin, { name: first.name.toLowerCase(), type: 'text' })).rejects.toMatchObject({ code: 'name_taken' });
    });
  });

  it('saved views belong to one member, keep no search text and stop at 20', async () => {
    const save = (who: Who, name: string) => run(who, (tx) => createTicketView(tx, who.accountId, who.userId, { name, filters: { statuses: ['open'], q: 'Asha' } }));
    const mine = await save(viewer, 'Mine');
    expect(mine.filters).toEqual({ statuses: ['open'] });
    expect(JSON.stringify(await rows('SELECT filters FROM ticket_views WHERE id=$1', [mine.id]))).not.toContain('Asha');
    for (const who of [boss, agent, bossB]) {
      expect(await run(who, (tx) => listTicketViews(tx, who.accountId, who.userId))).toEqual([]);
      await expect(run(who, (tx) => updateTicketView(tx, who.accountId, who.userId, mine.id, { name: 'x' }))).rejects.toMatchObject({ code: 'not_found' });
      await expect(run(who, (tx) => deleteTicketView(tx, who.accountId, who.userId, mine.id))).rejects.toMatchObject({ code: 'not_found' });
      // The row policy says so too, without the code's filters.
      expect(await run(who, (tx) => tx.$queryRaw`SELECT id FROM ticket_views WHERE id=${mine.id}::uuid`)).toEqual([]);
    }
    expect((await run(viewer, (tx) => updateTicketView(tx, A, viewerA, mine.id, { name: 'Renamed' }))).name).toBe('Renamed');
    for (let i = 1; i < 20; i++) await save(viewer, `V${i}`);
    await expect(save(viewer, 'one more')).rejects.toMatchObject({ code: 'limit' });
    await run(viewer, (tx) => deleteTicketView(tx, A, viewerA, mine.id));
    expect(await run(viewer, (tx) => listTicketViews(tx, A, viewerA))).toHaveLength(19);
  });

  it('the list filters, pages without repeats and never shows a ticket on an invisible chat', async () => {
    const team = await one("INSERT INTO teams(account_id,name) VALUES($1,'Service')", [A]);
    const c = await chat({ assignee: agentA });
    const make = (subject: string, body: Record<string, unknown> = {}) => create(boss, { conversation_id: c.id, subject, ...body });
    const lamp = await make('Broken 100% lamp', { priority: 'urgent', assigned_to: agentA, team_id: team });
    const late = await make('Late chair', { due_at: new Date(Date.now() - HOUR).toISOString() });
    const done = await make('Done desk');
    await patch(boss, done.id, { status: 'solved' });
    const ids = async (who: Who, filters: TicketFilters) => (await list(who, filters, { contactId: c.contactId })).tickets.map((t) => t.id);
    expect(await ids(boss, {})).toEqual([late.id, lamp.id, done.id]);
    expect(await ids(boss, { statuses: ['solved', 'closed'] })).toEqual([done.id]);
    expect(await ids(boss, { priority: 'urgent' })).toEqual([lamp.id]);
    expect(await ids(agent, { assignedTo: 'me' })).toEqual([lamp.id]);
    expect(await ids(boss, { assignedTo: agentA })).toEqual([lamp.id]);
    expect(await ids(boss, { assignedTo: 'none' })).toEqual([late.id, done.id]);
    expect(await ids(boss, { teamId: team })).toEqual([lamp.id]);
    expect(await ids(boss, { overdue: true })).toEqual([late.id]);
    expect(await ids(boss, { q: String(lamp.number) })).toEqual([lamp.id]);
    expect(await ids(boss, { q: `#${lamp.number}` })).toEqual([lamp.id]);
    expect(await ids(boss, { q: 'LAMP' })).toEqual([lamp.id]);
    expect(await ids(boss, { q: '100%' })).toEqual([lamp.id]);
    expect(await ids(boss, { q: '%' })).toEqual([lamp.id]);
    expect(await ids(boss, { q: '_' })).toEqual([]);

    // Made in one instant: only the id tells them apart.
    for (let i = 0; i < 7; i++) await make(`Same ${i}`);
    await owner.query("UPDATE tickets SET created_at='2027-01-01T00:00:00.123456Z' WHERE subject LIKE 'Same %' AND account_id=$1", [A]);
    const all = await ids(boss, {});
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list(boss, {}, { contactId: c.contactId, limit: 3, cursor });
      seen.push(...page.tickets.map((t) => t.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all);
    await expect(list(boss, {}, { cursor: 'nope' })).rejects.toMatchObject({ field: 'cursor' });

    await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
    try {
      for (const filters of [{}, { q: String(lamp.number) }, { overdue: true }, { assignedTo: agentA }] as TicketFilters[]) expect(await ids(outsider, filters)).toEqual([]);
      expect(await ids(agent, {})).toEqual(all);
    } finally {
      await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
    expect((await list(bossB, { q: String(lamp.number) }, { contactId: c.contactId })).tickets).toEqual([]);
  });

  describe('the solved message', () => {
    beforeEach(async () => { await setting(true); });

    it('is an admin\'s setting of one workspace', async () => {
      expect(await run(viewer, (tx) => getTicketSettings(tx, A))).toEqual({ solved_message_enabled: true, solved_message_text: TEXT });
      expect(await run(bossB, (tx) => getTicketSettings(tx, B))).toEqual({ solved_message_enabled: false, solved_message_text: null });
      await expect(run(agent, (tx) => saveTicketSettings(tx, A, agentA, { solved_message_enabled: false, solved_message_text: null }))).rejects.toThrow(/row-level security|42501/i);
    });

    it('goes once per solve: queued with the change, one intent, and never again on a rerun or in parallel', async () => {
      const c = await chat();
      const ticket = await create(agent, { conversation_id: c.id });
      // A change that rolls back leaves neither a notice nor a job.
      await expect(run(agent, async (tx) => {
        await updateTicket(tx, A, agentA, ticket.id, { status: 'solved', notify_customer: true });
        throw new Error('rolled back');
      })).rejects.toThrow('rolled back');
      expect(await notices(ticket.id)).toEqual([]);
      expect(await jobs('tickets.solved_message')).toEqual([]);

      await patch(agent, ticket.id, { status: 'solved', notify_customer: true });
      const [notice] = await notices(ticket.id);
      expect(notice).toMatchObject({ status: 'pending', requested_by: agentA });
      const [job] = await jobs('tickets.solved_message');
      expect(job.payload).toEqual({ noticeId: notice.id });
      await Promise.all([runTicketSolvedMessage(A, job.payload), runTicketSolvedMessage(A, job.payload)]);
      expect(await runTicketSolvedMessage(A, job.payload)).toBeNull();
      expect(h.text).toHaveBeenCalledTimes(1);
      expect(h.text.mock.calls[0][0]).toMatchObject({ accountId: A, userId: agentA, conversationId: c.id, contactId: c.contactId, text: `Ticket ${ticket.number} is solved.`, serviceMessage: true });
      expect(await intents(ticket.id)).toEqual([{ key: `${A}:ticket-solved:${ticket.id}:${notice.event_id}`, status: 'accepted' }]);
      expect((await read(agent, ticket.id)).notice).toMatchObject({ status: 'sent', reason: null });

      // Reopened and solved again: a second message, for the second change.
      await patch(agent, ticket.id, { status: 'open' });
      await patch(agent, ticket.id, { status: 'solved', notify_customer: true });
      const [, again] = await notices(ticket.id);
      expect(await runTicketSolvedMessage(A, { noticeId: again.id })).toBe('sent');
      expect(h.text).toHaveBeenCalledTimes(2);
    });

    it('a crash between the claim and the send neither loses nor repeats it', async () => {
      const { ticket, notice } = await solveAndNotify();
      await owner.query("UPDATE ticket_customer_notices SET status='sending' WHERE id=$1", [notice.id]);
      expect(await runTicketSolvedMessage(A, { noticeId: notice.id })).toBe('sent');
      // Crashed after the provider took it, before the notice was written.
      await owner.query("UPDATE ticket_customer_notices SET status='sending' WHERE id=$1", [notice.id]);
      expect(await runTicketSolvedMessage(A, { noticeId: notice.id })).toBe('sent');
      // Crashed during the send: nobody knows.
      await owner.query("UPDATE ticket_customer_notices SET status='sending' WHERE id=$1", [notice.id]);
      await owner.query("UPDATE outbound_intents SET status='dispatching' WHERE idempotency_key LIKE $1", [`%:ticket-solved:${ticket.id}:%`]);
      expect(await runTicketSolvedMessage(A, { noticeId: notice.id })).toBe('unknown');
      expect(h.text).toHaveBeenCalledTimes(1);
    });

    it('is skipped outside the window, on another channel, for a contact who opted out or is blocked, and once the ticket or setting changed', async () => {
      const cases: [string, Parameters<typeof chat>[0], ((x: Awaited<ReturnType<typeof solveAndNotify>>) => Promise<unknown>)?][] = [
        ['window_closed', { age: 25 * HOUR }],
        ['window_closed', { age: null }],
        ['channel', { channel: 'instagram' }],
        ['channel', { channel: 'webchat' }],
        ['blocked', {}, (x) => owner.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [x.c.contactId])],
        ['blocked', {}, (x) => owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [x.c.contactId])],
        ['no_chat', {}, (x) => owner.query('DELETE FROM conversations WHERE id=$1', [x.c.id])],
        ['reopened', {}, (x) => patch(agent, x.ticket.id, { status: 'open' })],
        ['setting_off', {}, () => setting(false)],
      ];
      for (const [reason, options, before] of cases) {
        await setting(true);
        const made = await solveAndNotify(options);
        await before?.(made);
        expect(await runTicketSolvedMessage(A, { noticeId: made.notice.id }), reason).toBe('skipped');
        expect((await notices(made.ticket.id))[0]).toMatchObject({ status: 'skipped', reason });
        expect(await intents(made.ticket.id), reason).toEqual([]);
        expect(await runTicketSolvedMessage(A, { noticeId: made.notice.id }), reason).toBeNull();
      }
      expect(h.text).not.toHaveBeenCalled();
      await setting(true);
      const inside = await solveAndNotify({ age: 24 * HOUR - 5 * MINUTE });
      expect(await runTicketSolvedMessage(A, { noticeId: inside.notice.id })).toBe('sent');
    });

    it('stands down when the customer opts out just before the send', async () => {
      const { c, ticket, notice } = await solveAndNotify();
      h.text.mockImplementation(async (args: { beforeSend: () => Promise<void> }) => {
        await owner.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [c.contactId]);
        await args.beforeSend();
        throw new Error('must not reach the provider');
      });
      expect(await runTicketSolvedMessage(A, { noticeId: notice.id })).toBe('skipped');
      expect((await notices(ticket.id))[0]).toMatchObject({ status: 'skipped', reason: 'blocked' });
    });

    it('an unclear send is kept for a person and never repeated; a refusal is failed', async () => {
      const unclear = await solveAndNotify();
      h.text.mockImplementation(failing(new Error('socket hang up')));
      expect(await runTicketSolvedMessage(A, { noticeId: unclear.notice.id })).toBe('unknown');
      expect(await runTicketSolvedMessage(A, { noticeId: unclear.notice.id })).toBe('unknown');
      expect(h.text).toHaveBeenCalledTimes(1);
      expect((await intents(unclear.ticket.id))[0].status).toBe('unknown');
      expect((await read(agent, unclear.ticket.id)).notice).toMatchObject({ status: 'unknown' });
      const refused = await solveAndNotify();
      h.text.mockImplementation(failing(new MetaApiError('no', { httpStatus: 400 } as ConstructorParameters<typeof MetaApiError>[1])));
      expect(await runTicketSolvedMessage(A, { noticeId: refused.notice.id })).toBe('failed');
      expect((await notices(refused.ticket.id))[0]).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
    });

    it('a send that never left is failed, not unclear, and asks nobody to review it', async () => {
      const { ticket, notice } = await solveAndNotify();
      h.text.mockRejectedValue(new Error('WhatsApp is not configured'));
      expect(await runTicketSolvedMessage(A, { noticeId: notice.id })).toBe('failed');
      expect((await notices(ticket.id))[0]).toMatchObject({ status: 'failed', reason: 'not_sent' });
      expect((await intents(ticket.id))[0].status).toBe('failed');
      expect((await listNeedsReview(boss, { pageSize: 50 })).items.some((item) => item.conversation_id === ticket.conversation_id)).toBe(false);
    });

    it('Needs review names the customer; "send again" sends once more, "was sent" only marks it', async () => {
      const unclearSend = async () => {
        const made = await solveAndNotify();
        const [job] = (await jobs('tickets.solved_message')).filter((j) => j.payload.noticeId === made.notice.id);
        h.text.mockImplementation(failing(new Error('socket hang up')));
        // As the worker runs it, so the intent knows its job.
        expect(await withLeaseScope(() => {}, () => runTicketSolvedMessage(A, job.payload), job.id)).toBe('unknown');
        await owner.query("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
        h.text.mockReset();
        h.text.mockImplementation(async (args: { beforeSend: () => Promise<void> }) => { await args.beforeSend(); return { whatsapp_message_id: 'wamid.y' }; });
        const item = (await listNeedsReview(boss, { pageSize: 50 })).items.find((i) => i.conversation_id === made.c.id);
        expect(item).toMatchObject({ kind: 'other', contact: { id: made.c.contactId, name: 'Asha' }, can_send_again: true });
        return { ...made, itemId: item!.id };
      };
      const copyOf = async (itemId: string) => (await jobs('tickets.solved_message')).filter((j) => j.dedupe_key === `needs-review:${itemId}`);

      const again = await unclearSend();
      expect(await resolveNeedsReview(boss, again.itemId, 'send_again')).toMatchObject({ requeued: true });
      const [copy] = await copyOf(again.itemId);
      expect(copy.payload).toEqual({ noticeId: again.notice.id });
      await Promise.all([runTicketSolvedMessage(A, copy.payload), runTicketSolvedMessage(A, copy.payload)]);
      expect(await runTicketSolvedMessage(A, copy.payload)).toBeNull();
      expect(h.text).toHaveBeenCalledTimes(1);
      expect((await notices(again.ticket.id))[0]).toMatchObject({ status: 'sent', reason: null });

      const sent = await unclearSend();
      await resolveNeedsReview(boss, sent.itemId, 'was_sent');
      const [settle] = await copyOf(sent.itemId);
      expect(await runTicketSolvedMessage(A, settle.payload)).toBe('sent');
      expect(h.text).not.toHaveBeenCalled();
      expect((await notices(sent.ticket.id))[0]).toMatchObject({ status: 'sent' });
    });

    it('is not asked for without the box, without a change to solved, or while the setting is off', async () => {
      const c = await chat();
      const plain = await create(agent, { conversation_id: c.id });
      await patch(agent, plain.id, { status: 'solved' });
      await patch(agent, plain.id, { status: 'solved', priority: 'high', notify_customer: true });
      await patch(agent, plain.id, { status: 'closed', notify_customer: true });
      await setting(false);
      const off = await create(agent, { conversation_id: c.id });
      await patch(agent, off.id, { status: 'solved', notify_customer: true });
      for (const ticket of [plain, off]) expect(await notices(ticket.id)).toEqual([]);
      expect(await jobs('tickets.solved_message')).toEqual([]);
      await expect(patch(agent, off.id, { notify_customer: 'yes' })).rejects.toMatchObject({ field: 'notify_customer' });
    });

    it('is not found from another workspace, and the app cannot rewrite its outcome', async () => {
      const { notice } = await solveAndNotify();
      expect(await runTicketSolvedMessage(B, { noticeId: notice.id })).toBeNull();
      expect(h.text).not.toHaveBeenCalled();
      await expect(run(boss, (tx) => tx.$executeRaw`UPDATE ticket_customer_notices SET status='sent' WHERE id=${notice.id}::uuid`)).rejects.toThrow(/permission denied|42501/i);
    });
  });

  it('webhooks: one job per new ticket and status change, one signed delivery per endpoint, ids only', async () => {
    const endpoint = (account: string, user: string) => one('INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,is_active,channels) VALUES($1,$2,$3,$4,$5,true,$6)',
      [account, user, `https://hooks.example.com/${account}`, encrypt('whsec_test'), ['ticket.created', 'ticket.status_changed'], ['whatsapp']]);
    await endpoint(A, ownerA);
    await endpoint(B, ownerB);
    const c = await chat();
    const ticket = await create(agent, { conversation_id: c.id, description: 'their story' });
    await patch(agent, ticket.id, { priority: 'high' });
    await patch(agent, ticket.id, { status: 'pending' });
    await patch(agent, ticket.id, { status: 'solved' });
    await expect(run(agent, async (tx) => { await updateTicket(tx, A, agentA, ticket.id, { status: 'open' }); throw new Error('back'); })).rejects.toThrow('back');
    const queued = await jobs('tickets.event');
    expect(queued.map((job) => job.payload.kind)).toEqual(['created', 'status_changed', 'status_changed']);
    expect(JSON.stringify(queued)).not.toMatch(/Ticket text|story/);
    for (const job of [...queued, ...queued]) await handleTicketEventJob(A, job.payload);
    const deliveries = await jobs('webhook.delivery');
    expect(deliveries).toHaveLength(3);
    expect(await jobs('webhook.delivery', B)).toEqual([]);
    for (const job of deliveries) await deliverQueuedWebhook(createAdminClient({ accountId: A, role: 'owner' }), A, job.payload);
    expect(h.bodies.map((sent) => sent.url)).toEqual(Array(3).fill(`https://hooks.example.com/${A}`));
    const bodies = h.bodies.map((sent) => JSON.parse(sent.body));
    expect(bodies.map((b) => [b.event, b.data.previous_status, b.data.status]).sort()).toEqual([
      ['ticket.created', undefined, 'open'], ['ticket.status_changed', 'open', 'pending'], ['ticket.status_changed', 'pending', 'solved']].sort());
    expect(bodies[0].data).toMatchObject({ ticket_id: ticket.id, number: ticket.number, contact_id: c.contactId, conversation_id: c.id });
    expect(JSON.stringify(h.bodies)).not.toMatch(/Ticket text|story|Asha/);
  });

  it('with the switch off nothing is marked, sent or delivered', async () => {
    await setting(true);
    const c = await chat();
    const ticket = await create(agent, { conversation_id: c.id, assigned_to: agentA, due_at: new Date(Date.now() - HOUR).toISOString() });
    const { notice, ticket: solved } = await solveAndNotify();
    const [event] = await jobs('tickets.event');
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    expect(await scheduleTicketDueSweeps()).toBe(0);
    expect(await runTicketDueSweep(A)).toEqual({ overdue: 0, dueSoon: 0 });
    expect(await marks(ticket.id)).toEqual({ due_alert_sent_at: null, overdue_marked_at: null });
    await handleTicketEventJob(A, event.payload);
    expect(await jobs('webhook.delivery')).toEqual([]);
    expect(await runTicketSolvedMessage(A, { noticeId: notice.id })).toBe('skipped');
    expect((await notices(solved.id))[0]).toMatchObject({ reason: 'switch_off' });
    expect(h.text).not.toHaveBeenCalled();
  });

  it('erasing a contact takes the ticket\'s values and notices; deleting the chat keeps them', async () => {
    await setting(true);
    const field = await run(admin, (tx) => createTicketField(tx, A, adminA, { name: `Erase ${randomUUID().slice(0, 6)}`, type: 'text' }));
    const { c, ticket } = await solveAndNotify();
    await patch(agent, ticket.id, { fields: { [field.id]: 'private' } });
    const left = async () => (await rows(`SELECT (SELECT count(*) FROM ticket_field_values WHERE ticket_id=$1)::int AS values,
      (SELECT count(*) FROM ticket_customer_notices WHERE ticket_id=$1)::int AS notices`, [ticket.id]))[0];
    await owner.query('DELETE FROM conversations WHERE id=$1', [c.id]);
    expect(await left()).toEqual({ values: 1, notices: 1 });
    await runContactErasure(A, { contactId: c.contactId });
    expect(await left()).toEqual({ values: 0, notices: 0 });
    expect((await run(admin, (tx) => listTicketFields(tx, A))).some((f) => f.id === field.id)).toBe(true);
  });

  it('every new constraint is validated', async () => {
    expect(await rows(`SELECT conname FROM pg_constraint WHERE NOT convalidated AND conrelid=ANY(ARRAY['tickets','ticket_fields','ticket_field_values',
      'ticket_views','ticket_settings','ticket_customer_notices']::regclass[]) OR conname IN ('report_runs_kind_check','report_schedules_kind_check') AND NOT convalidated`)).toEqual([]);
  });
});

