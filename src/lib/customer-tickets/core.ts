/**
 * Customer tickets (v2.2-d), used by /api/tickets only. A ticket is opened from a chat (or one of its messages), has a
 * number per workspace and keeps a history. It exists only for members who can see its chat; the assignee gets no exception.
 * Once the chat is deleted the ticket stays, and only its assignee, its creator, owners and admins see it. A closed ticket
 * never changes again. Subjects and descriptions are staff text: stored, never logged and never copied into the history.
 * Nothing here is sent: a change only queues, in its own transaction, the webhook job and (when asked) the solved message
 * (v2.2-e, outbox.ts).
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { AppointmentFieldError, isUuid } from '@/lib/appointments/config';
import { AppointmentError } from '@/lib/appointments/types';
import { conversationIdVisibleSql, conversationVisibleSql, messageNotHiddenSql, SESSION_ROLE_SQL, SESSION_USER_SQL } from '@/lib/inbox/inbox-scope';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { dueAlertAt } from './due-alert';
import { saveTicketFieldValues, ticketFieldValues } from './fields';
import { decodeCursor, encodeCursor, type TicketFilters } from './filters';
import { queueTicketEvent, requestSolvedNotice } from './outbox';
import {
  MAX_TICKET_DESCRIPTION, MAX_TICKET_SUBJECT, MAX_TICKETS_PAGE, TICKET_PRIORITIES, TICKET_STATUSES,
  type TicketEventKind, type TicketEventRow, type TicketFieldValueDto, type TicketFormAnswers, type TicketNoticeRow, type TicketPriority, type TicketRow, type TicketStatus,
} from './types';

const COLUMNS = `id, number, subject, description, status, priority, due_at, assigned_to, team_id, contact_id, conversation_id,
  message_id, created_by, solved_at, closed_at, overdue_marked_at AS overdue_at, created_at, updated_at`;
const MAX_EVENTS = 200;

/**
 * SQL boolean over `tickets`: this member may see the ticket. They can see its chat, or the chat is deleted and the ticket
 * is theirs (assigned or made). Always true for owners, admins and the worker. Trusted SQL only.
 */
export const ticketVisibleSql = (userSql: string, roleSql: string) => `(CASE
    WHEN tickets.conversation_id IS NOT NULL THEN ${conversationIdVisibleSql('tickets.conversation_id', userSql, roleSql)}
    ELSE ${roleSql} NOT IN ('agent','viewer')
      OR COALESCE(tickets.assigned_to = ${userSql}, false) OR COALESCE(tickets.created_by = ${userSql}, false) END)`;
const VISIBLE = ticketVisibleSql(SESSION_USER_SQL, SESSION_ROLE_SQL);

type Body = Record<string, unknown>;
function body(raw: unknown): Body {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppointmentError('invalid');
  return raw as Body;
}
function subject(b: Body): string {
  const value = typeof b.subject === 'string' ? b.subject.trim() : '';
  if (!value || value.length > MAX_TICKET_SUBJECT) throw new AppointmentFieldError('subject');
  return value;
}
function description(b: Body): string | null {
  if (b.description === null) return null;
  if (typeof b.description !== 'string' || b.description.trim().length > MAX_TICKET_DESCRIPTION) throw new AppointmentFieldError('description');
  return b.description.trim() || null;
}
function oneOf<T extends string>(b: Body, k: string, words: readonly T[]): T {
  if (!(words as readonly unknown[]).includes(b[k])) throw new AppointmentFieldError(k);
  return b[k] as T;
}
function dueAt(b: Body): Date | null {
  if (b.due_at === null) return null;
  const d = typeof b.due_at === 'string' ? new Date(b.due_at) : null;
  if (!d || Number.isNaN(d.getTime())) throw new AppointmentFieldError('due_at');
  return d;
}
function optId(b: Body, k: string): string | null {
  if (b[k] === null || b[k] === undefined || b[k] === '') return null;
  if (!isUuid(b[k])) throw new AppointmentFieldError(k);
  return (b[k] as string).toLowerCase();
}

/** A member, team, chat or message that is not (or no longer) in this workspace is reported as its field. */
const KEY_FIELD: Record<string, string> = {
  contact: 'conversation_id', conversation: 'conversation_id', message: 'message_id', assignee: 'assigned_to', team: 'team_id',
};
function dbError(error: unknown): never {
  const key = /tickets_(contact|conversation|message|assignee|team)_fkey/.exec(error instanceof Error ? error.message : '')?.[1];
  if (!key) throw error;
  throw new AppointmentFieldError(KEY_FIELD[key]);
}

interface TicketEvent { kind: TicketEventKind; from_value: string | null; to_value: string | null }
/** Returns the id of each kind's new row (a change adds at most one of each). */
async function addEvents(tx: TenantTransaction, ticketId: string, actorId: string | null, events: TicketEvent[]): Promise<Map<TicketEventKind, string>> {
  const rows = await tx.$queryRawUnsafe<{ id: string; kind: TicketEventKind }[]>(`INSERT INTO ticket_events(ticket_id,actor_id,kind,from_value,to_value)
    SELECT $1::uuid, $2::uuid, e.kind, e.from_value, e.to_value
    FROM jsonb_to_recordset($3::jsonb) AS e(kind text, from_value text, to_value text)
    RETURNING id::text AS id, kind`, ticketId, actorId, JSON.stringify(events));
  return new Map(rows.map((row) => [row.kind, row.id]));
}

export interface TicketFilter {
  id?: string;
  conversationId?: string;
  contactId?: string;
  status?: string;
  limit?: number;
  /** The Tickets page's filters (v2.2-e). */
  filters?: TicketFilters;
  /** next_cursor of the page before. */
  cursor?: string;
}

/** Tickets this member can see, open and pending first, then the newest. An unknown status means every status. */
export async function listTickets(tx: TenantTransaction, accountId: string, filter: TicketFilter = {}): Promise<TicketRow[]> {
  return (await listTicketPage(tx, accountId, filter)).tickets;
}

/** The same list with the cursor of the page after it, or null at the end. */
export async function listTicketPage(tx: TenantTransaction, accountId: string, filter: TicketFilter = {}): Promise<{ tickets: TicketRow[]; nextCursor: string | null }> {
  const status = (TICKET_STATUSES as readonly unknown[]).includes(filter.status) ? filter.status : null;
  const ids = [filter.id, filter.conversationId, filter.contactId];
  // A malformed id matches nothing; it never widens the list.
  if (ids.some((value) => value !== undefined && !isUuid(value))) return { tickets: [], nextCursor: null };
  const limit = Math.min(Math.max(1, Number.isFinite(filter.limit) ? Math.floor(filter.limit as number) : 100), MAX_TICKETS_PAGE);
  const { statuses, priority, assignedTo, teamId, overdue, q } = filter.filters ?? {};
  const cursor = filter.cursor === undefined ? null : decodeCursor(filter.cursor);
  if (filter.cursor !== undefined && !cursor) throw new AppointmentFieldError('cursor');
  // Digits (also "#12") are a ticket number; anything else is looked for in the subject, with % and _ as plain text.
  const digits = /^#?(\d{1,9})$/.exec(q ?? '')?.[1];
  const text = q && !digits ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;
  const rows = await tx.$queryRawUnsafe<(TicketRow & { cursor_at: string })[]>(`SELECT ${COLUMNS},
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at FROM tickets
    WHERE account_id=$1::uuid AND ($2::text IS NULL OR status=$2) AND ($3::uuid IS NULL OR id=$3::uuid)
      AND ($4::uuid IS NULL OR conversation_id=$4::uuid) AND ($5::uuid IS NULL OR contact_id=$5::uuid)
      AND ($6::text[] IS NULL OR status=ANY($6::text[])) AND ($7::text IS NULL OR priority=$7)
      AND ($8::text IS NULL OR CASE $8 WHEN 'none' THEN assigned_to IS NULL WHEN 'me' THEN assigned_to=${SESSION_USER_SQL} ELSE assigned_to::text=$8 END)
      AND ($9::uuid IS NULL OR team_id=$9::uuid) AND (NOT $10::boolean OR (status IN ('open','pending') AND due_at <= now()))
      AND ($11::int IS NULL OR number=$11::int) AND ($12::text IS NULL OR subject ILIKE $12)
      AND ($13::boolean IS NULL OR (status IN ('open','pending'), created_at, id) < ($13::boolean, $14::timestamptz, $15::uuid))
      AND ${VISIBLE}
    ORDER BY (status IN ('open','pending')) DESC, created_at DESC, id DESC LIMIT ${limit + 1}`,
    accountId, status, ...ids.map((value) => value ?? null), statuses ?? null, priority ?? null, assignedTo ?? null, teamId ?? null, overdue === true,
    digits ? Number(digits) : null, text, cursor?.active ?? null, cursor?.createdAt ?? null, cursor?.id ?? null);
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page[page.length - 1] : null;
  return {
    tickets: page.map(({ cursor_at, ...ticket }) => { void cursor_at; return ticket; }),
    nextCursor: last && encodeCursor({ active: last.status === 'open' || last.status === 'pending', createdAt: last.cursor_at, id: last.id }),
  };
}

export interface TicketDetails { ticket: TicketRow; events: TicketEventRow[]; fields: TicketFieldValueDto[]; notice: TicketNoticeRow | null; formAnswers: TicketFormAnswers | null }

/**
 * One ticket with its newest MAX_EVENTS changes, oldest first (changes saved together share a time, so kind orders them), its
 * own fields and what became of the latest solved message. A ticket that a flow opened for a sent form also has the form's
 * answers, read from the chat message and never kept on the ticket.
 */
export async function getTicket(tx: TenantTransaction, accountId: string, id: string): Promise<TicketDetails> {
  const [ticket] = await listTickets(tx, accountId, { id });
  if (!ticket) throw new AppointmentError('not_found');
  const events = await tx.$queryRaw<TicketEventRow[]>`SELECT * FROM (
      SELECT id, actor_id, kind, from_value, to_value, created_at FROM ticket_events
      WHERE account_id=${accountId}::uuid AND ticket_id=${ticket.id}::uuid ORDER BY created_at DESC, kind DESC LIMIT ${MAX_EVENTS}
    ) e ORDER BY created_at, kind`;
  const fields = await ticketFieldValues(tx, accountId, ticket.id);
  const [notice] = await tx.$queryRaw<TicketNoticeRow[]>`SELECT status, reason, created_at FROM ticket_customer_notices
    WHERE account_id=${accountId}::uuid AND ticket_id=${ticket.id}::uuid ORDER BY created_at DESC, id DESC LIMIT 1`;
  const [form] = await tx.$queryRawUnsafe<TicketFormAnswers[]>(`SELECT (SELECT NULLIF(m.content_text, '') FROM messages m
      WHERE m.account_id=tickets.account_id AND m.id=tickets.message_id AND m.conversation_id=tickets.conversation_id
        AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL${hideMessagesEnabled() ? ` AND ${messageNotHiddenSql('m')}` : ''}) AS text
    FROM tickets WHERE account_id=$1::uuid AND id=$2::uuid AND source_key LIKE 'form:%'`, accountId, ticket.id);
  return { ticket, events, fields, notice: notice ?? null, formAnswers: form ?? null };
}

/** The chat a new ticket is about. One the member cannot see is refused exactly like one that does not exist. */
async function ticketChat(tx: TenantTransaction, accountId: string, b: Body) {
  const conversationId = optId(b, 'conversation_id');
  const messageId = optId(b, 'message_id');
  if (!conversationId && !messageId) throw new AppointmentFieldError('conversation_id');
  const [chat] = await tx.$queryRawUnsafe<{ id: string; contact_id: string | null }[]>(`SELECT c.id::text AS id, c.contact_id::text AS contact_id
    FROM conversations c WHERE c.account_id=$1::uuid AND ($2::uuid IS NULL OR c.id=$2::uuid)
      AND ($3::uuid IS NULL OR c.id=(SELECT m.conversation_id FROM messages m WHERE m.account_id=$1::uuid AND m.id=$3::uuid))
      AND ${conversationVisibleSql('c')}`, accountId, conversationId, messageId);
  if (!chat) throw new AppointmentFieldError(messageId ? 'message_id' : 'conversation_id');
  return { conversationId: chat.id, contactId: chat.contact_id, messageId };
}

/** The workspace's next number. Locks its counter row until commit, so numbers are unique and a rollback leaves no gap. */
async function nextNumber(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ number: number }[]>`INSERT INTO ticket_counters(account_id, next_number) VALUES(${accountId}::uuid, 2)
    ON CONFLICT (account_id) DO UPDATE SET next_number = ticket_counters.next_number + 1 RETURNING next_number - 1 AS number`;
  return row.number;
}

/** `userId` null and a `sourceKey`: opened by a flow (from-flow.ts), which has checked that there is none for that key yet. */
export async function createTicket(tx: TenantTransaction, accountId: string, userId: string | null, raw: unknown, sourceKey: string | null = null): Promise<TicketRow> {
  const b = body(raw);
  const due = b.due_at === undefined ? null : dueAt(b);
  const values = [subject(b), b.description === undefined ? null : description(b),
    b.priority === undefined ? 'normal' : oneOf(b, 'priority', TICKET_PRIORITIES), due,
    optId(b, 'assigned_to'), optId(b, 'team_id')];
  const chat = await ticketChat(tx, accountId, b);
  const number = await nextNumber(tx, accountId);
  const [ticket] = await tx.$queryRawUnsafe<TicketRow[]>(`INSERT INTO tickets(number,subject,description,priority,due_at,assigned_to,team_id,
      created_by,contact_id,conversation_id,message_id,due_alert_at,source_key)
    VALUES($1::int,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10::uuid,$11::uuid,$12,$13) RETURNING ${COLUMNS}`,
    number, ...values, userId, chat.contactId, chat.conversationId, chat.messageId, await dueAlertAt(tx, accountId, due), sourceKey).catch(dbError);
  const added = await addEvents(tx, ticket.id, userId, [{ kind: 'created', from_value: null, to_value: null }]);
  await queueTicketEvent(tx, accountId, ticket.id, added.get('created') as string, 'created');
  return ticket;
}

/**
 * Change a ticket. Its number and what it is about never change. Fields left out, or sent as they are, change nothing.
 * `fields` sets the workspace's own fields (no history row). `notify_customer: true` asks for the solved message, and counts
 * only when this change is the one that solves the ticket.
 */
export async function updateTicket(tx: TenantTransaction, accountId: string, userId: string, id: string, raw: unknown): Promise<TicketRow> {
  const b = body(raw);
  const [current] = await tx.$queryRawUnsafe<TicketRow[]>(`SELECT ${COLUMNS} FROM tickets
    WHERE account_id=$1::uuid AND id=$2::uuid AND ${VISIBLE} FOR UPDATE`, accountId, id);
  if (!current) throw new AppointmentError('not_found');
  if (current.status === 'closed') throw new AppointmentError('conflict');
  const next = {
    subject: b.subject === undefined ? current.subject : subject(b),
    description: b.description === undefined ? current.description : description(b),
    status: b.status === undefined ? current.status : oneOf<TicketStatus>(b, 'status', TICKET_STATUSES),
    priority: b.priority === undefined ? current.priority : oneOf<TicketPriority>(b, 'priority', TICKET_PRIORITIES),
    due_at: b.due_at === undefined ? current.due_at : dueAt(b),
    assigned_to: b.assigned_to === undefined ? current.assigned_to : optId(b, 'assigned_to'),
    team_id: b.team_id === undefined ? current.team_id : optId(b, 'team_id'),
  };
  if (b.notify_customer !== undefined && typeof b.notify_customer !== 'boolean') throw new AppointmentFieldError('notify_customer');
  const valuesChanged = b.fields !== undefined && (await saveTicketFieldValues(tx, accountId, current.id, b.fields));
  const events: TicketEvent[] = [];
  const changed = (kind: TicketEventKind, from: string | null, to: string | null, stored = true) => {
    if (from !== to) events.push({ kind, from_value: stored ? from : null, to_value: stored ? to : null });
  };
  changed('status', current.status, next.status);
  changed('priority', current.priority, next.priority);
  changed('assignee', current.assigned_to, next.assigned_to);
  changed('team', current.team_id, next.team_id);
  changed('due', current.due_at?.toISOString() ?? null, next.due_at?.toISOString() ?? null);
  changed('subject', current.subject, next.subject, false);
  changed('description', current.description, next.description, false);
  if (!events.length && !valuesChanged) return current;
  const dueChanged = events.some((event) => event.kind === 'due');
  const [ticket] = await tx.$queryRawUnsafe<TicketRow[]>(`UPDATE tickets SET subject=$3, description=$4, status=$5, priority=$6, due_at=$7,
      assigned_to=$8::uuid, team_id=$9::uuid,
      solved_at=CASE WHEN $5 IN ('solved','closed') THEN COALESCE(solved_at, now()) END,
      closed_at=CASE WHEN $5='closed' THEN now() END, updated_at=now(),
      due_alert_sent_at=CASE WHEN $10::boolean THEN NULL ELSE due_alert_sent_at END,
      overdue_marked_at=CASE WHEN $10::boolean THEN NULL ELSE overdue_marked_at END,
      due_alert_at=CASE WHEN $10::boolean THEN $11 ELSE due_alert_at END
    WHERE account_id=$1::uuid AND id=$2::uuid RETURNING ${COLUMNS}`, accountId, id,
    next.subject, next.description, next.status, next.priority, next.due_at, next.assigned_to, next.team_id,
    // A moved due date alerts again.
    dueChanged, dueChanged ? await dueAlertAt(tx, accountId, next.due_at) : null).catch(dbError);
  if (!events.length) return ticket;
  const statusEvent = (await addEvents(tx, id, userId, events)).get('status');
  if (statusEvent) {
    await queueTicketEvent(tx, accountId, ticket.id, statusEvent, 'status_changed');
    if (b.notify_customer === true && ticket.status === 'solved')
      await requestSolvedNotice(tx, accountId, { ticketId: ticket.id, eventId: statusEvent, conversationId: ticket.conversation_id, userId });
  }
  return ticket;
}
