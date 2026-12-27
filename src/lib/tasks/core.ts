/**
 * Follow-up tasks (CRM-01 had none). Agents and above write them; the
 * worker and markOutcome create rebook and next-step tasks automatically.
 *
 * v1.3-h: a task can also be about a deal, a chat or one message, with a note and a reminder
 * (reminders.ts). Those fields are read and written only through the lead functions and options
 * (/api/tasks); the appointment routes keep their own shape. Everywhere, a task on a chat exists only
 * for members who can see that chat, and once the chat is deleted (about_chat stays true) only for its assignee, its
 * creator, owners and admins. Titles and notes are staff text: stored, never logged.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { AppointmentFieldError, isUuid } from '@/lib/appointments/config';
import { getT } from '@/lib/i18n/translate';
import { conversationIdVisibleSql, conversationVisibleSql, SESSION_ROLE_SQL, SESSION_USER_SQL } from '@/lib/inbox/inbox-scope';
import { PHONE_LIKE } from '@/lib/inbox/masking-apply';
import {
  AppointmentError, SYSTEM_TASK_KINDS, TASK_KINDS, TASK_STATUSES, type SystemTaskKind, type TaskKind, type TaskStatus,
} from '@/lib/appointments/types';

export interface TaskRow {
  id: string;
  contact_id: string | null;
  appointment_id: string | null;
  kind: TaskKind;
  title: string;
  due_at: Date | null;
  assigned_to: string | null;
  status: TaskStatus;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/** A task as /api/tasks answers it. */
export interface LeadTaskRow extends TaskRow {
  deal_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  note: string | null;
  remind_at: Date | null;
  reminded_at: Date | null;
}

/** A listed task with the names of what it is about. */
export interface LeadTaskListRow extends LeadTaskRow {
  contact_name: string | null;
  deal_title: string | null;
}

const COLUMNS = 'id, contact_id, appointment_id, kind, title, due_at, assigned_to, status, created_by, created_at, updated_at';
const LEAD_COLUMNS = `${COLUMNS}, deal_id, conversation_id, message_id, note, remind_at, reminded_at`;
/**
 * SQL boolean over `tasks`: this member may see the task. It is not about a chat, or they can see that chat, or the chat
 * is deleted and the task is theirs (assigned or made). Always true for owners, admins and the worker. Trusted SQL only.
 */
export const taskVisibleSql = (userSql: string, roleSql: string) => `(CASE
    WHEN tasks.conversation_id IS NOT NULL THEN ${conversationIdVisibleSql('tasks.conversation_id', userSql, roleSql)}
    WHEN tasks.about_chat THEN ${roleSql} NOT IN ('agent','viewer')
      OR COALESCE(tasks.assigned_to = ${userSql}, false) OR COALESCE(tasks.created_by = ${userSql}, false)
    ELSE true END)`;
const VISIBLE = taskVisibleSql(SESSION_USER_SQL, SESSION_ROLE_SQL);
export const MAX_TASKS_PAGE = 200;
export const MAX_TASK_NOTE = 2000;

type Body = Record<string, unknown>;
function body(raw: unknown): Body {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppointmentError('invalid');
  return raw as Body;
}
function title(b: Body): string {
  if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 200) throw new AppointmentFieldError('title');
  return b.title.trim();
}
function optDate(b: Body, k: 'due_at' | 'remind_at'): Date | null {
  if (b[k] === null) return null;
  const d = typeof b[k] === 'string' ? new Date(b[k]) : null;
  if (!d || Number.isNaN(d.getTime())) throw new AppointmentFieldError(k);
  return d;
}
function note(b: Body): string | null {
  if (b.note === null) return null;
  if (typeof b.note !== 'string' || b.note.trim().length > MAX_TASK_NOTE) throw new AppointmentFieldError('note');
  return b.note.trim() || null;
}
function optId(b: Body, k: string): string | null {
  if (b[k] === null || b[k] === undefined || b[k] === '') return null;
  if (!isUuid(b[k])) throw new AppointmentFieldError(k);
  return b[k] as string;
}
/** A link's record deleted after leadLinks read it is reported as that link; any other key is the given field. */
const LINK_KEY = /tasks_(deal|conversation|message)_fkey/;
function dbError(error: unknown, field: string): never {
  const text = error instanceof Error ? error.message : '';
  if (!/foreign key|23503/i.test(text)) throw error;
  const link = LINK_KEY.exec(text)?.[1];
  throw new AppointmentFieldError(link ? `${link}_id` : field);
}

export interface TaskFilter {
  status?: TaskStatus;
  appointmentId?: string;
  assignedTo?: string;
  limit?: number;
}

/** Anything that is not a number is the default. */
const pageSize = (limit = 100) => Math.min(Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 100), MAX_TASKS_PAGE);

export async function listTasks(tx: TenantTransaction, accountId: string, filter: TaskFilter = {}): Promise<TaskRow[]> {
  const status = filter.status && (TASK_STATUSES as readonly string[]).includes(filter.status) ? filter.status : null;
  const appointment = filter.appointmentId && isUuid(filter.appointmentId) ? filter.appointmentId : null;
  const assignee = filter.assignedTo && isUuid(filter.assignedTo) ? filter.assignedTo : null;
  const limit = pageSize(filter.limit);
  return tx.$queryRawUnsafe<TaskRow[]>(`SELECT ${COLUMNS} FROM tasks WHERE account_id=$1::uuid
      AND ($2::text IS NULL OR status=$2) AND ($3::uuid IS NULL OR appointment_id=$3::uuid) AND ($4::uuid IS NULL OR assigned_to=$4::uuid) AND ${VISIBLE}
    ORDER BY (status='open') DESC, due_at NULLS LAST, created_at DESC LIMIT ${limit}`, accountId, status, appointment, assignee);
}

export interface LeadTaskFilter {
  id?: string;
  /** Tasks of this member: assigned to them, or unassigned ones they made. */
  mine?: string;
  status?: string;
  dealId?: string;
  conversationId?: string;
  contactId?: string;
  limit?: number;
}

/** A contact without a name may be listed under its number: never shown here, so number masking cannot leak. */
const nameOnly = (value: string | null) => (value && !PHONE_LIKE.test(value.trim()) ? value : null);

/** A task for a member without the area Deals: no deal title (a closing reminder is named after its deal). */
export const withoutDealTitle = <T extends TaskRow>(task: T): T => ({
  ...task, ...('deal_title' in task && { deal_title: null }), ...(task.kind === 'deal_closing' && { title: getT('Tasks')('dealFallbackTitle') }),
});

/** Tasks for /tasks, with the contact's name and the deal's title. An unknown status means every status. */
export async function listLeadTasks(tx: TenantTransaction, accountId: string, filter: LeadTaskFilter = {}): Promise<LeadTaskListRow[]> {
  const status = (TASK_STATUSES as readonly unknown[]).includes(filter.status) ? filter.status : null;
  const ids = [filter.id, filter.mine, filter.dealId, filter.conversationId, filter.contactId];
  // A malformed id matches nothing; it never widens the list.
  if (ids.some((value) => value !== undefined && !isUuid(value))) return [];
  const rows = await tx.$queryRawUnsafe<LeadTaskListRow[]>(`SELECT ${LEAD_COLUMNS.split(', ').map((c) => `tasks.${c}`).join(', ')},
      lead_contact.name AS contact_name, lead_deal.title AS deal_title
    FROM tasks
    LEFT JOIN contacts lead_contact ON lead_contact.account_id=tasks.account_id AND lead_contact.id=tasks.contact_id
    LEFT JOIN deals lead_deal ON lead_deal.account_id=tasks.account_id AND lead_deal.id=tasks.deal_id
    WHERE tasks.account_id=$1::uuid AND ($2::text IS NULL OR tasks.status=$2) AND ($3::uuid IS NULL OR tasks.id=$3::uuid)
      AND ($4::uuid IS NULL OR tasks.assigned_to=$4::uuid OR (tasks.assigned_to IS NULL AND tasks.created_by=$4::uuid))
      AND ($5::uuid IS NULL OR tasks.deal_id=$5::uuid) AND ($6::uuid IS NULL OR tasks.conversation_id=$6::uuid)
      AND ($7::uuid IS NULL OR tasks.contact_id=$7::uuid) AND ${VISIBLE}
    ORDER BY (tasks.status='open') DESC, tasks.due_at NULLS LAST, tasks.created_at DESC LIMIT ${pageSize(filter.limit)}`,
    accountId, status, ...ids.map((value) => value ?? null));
  return rows.map((row) => ({ ...row, contact_name: nameOnly(row.contact_name), deal_title: nameOnly(row.deal_title) }));
}

/** Open tasks per deal that this member can see, in one query. A deal without any has no entry. */
export async function openTaskCountsByDeal(tx: TenantTransaction, accountId: string, dealIds: string[]): Promise<Map<string, number>> {
  if (!dealIds.length) return new Map();
  const rows = await tx.$queryRawUnsafe<{ deal_id: string; open: number }[]>(`SELECT tasks.deal_id::text AS deal_id, count(*)::int AS open
    FROM tasks WHERE tasks.account_id=$1::uuid AND tasks.status='open' AND tasks.deal_id=ANY($2::uuid[]) AND ${VISIBLE} GROUP BY 1`, accountId, dealIds);
  return new Map(rows.map((row) => [row.deal_id, row.open]));
}

/**
 * What a new lead task is about, checked in this workspace. A message brings its chat and a chat its customer; a chat
 * the member cannot see is refused exactly like one that does not exist. A deal of another customer is refused.
 */
async function leadLinks(tx: TenantTransaction, accountId: string, b: Body) {
  if (optId(b, 'appointment_id')) throw new AppointmentFieldError('appointment_id');
  let contactId = optId(b, 'contact_id');
  let conversationId = optId(b, 'conversation_id');
  const messageId = optId(b, 'message_id');
  const dealId = optId(b, 'deal_id');
  if (messageId || conversationId) {
    const [chat] = await tx.$queryRawUnsafe<{ id: string; contact_id: string | null }[]>(`SELECT c.id::text AS id, c.contact_id::text AS contact_id
      FROM conversations c WHERE c.account_id=$1::uuid AND ($2::uuid IS NULL OR c.id=$2::uuid)
        AND ($3::uuid IS NULL OR c.id=(SELECT m.conversation_id FROM messages m WHERE m.account_id=$1::uuid AND m.id=$3::uuid))
        AND ${conversationVisibleSql('c')}`, accountId, conversationId, messageId);
    if (!chat) throw new AppointmentFieldError(messageId ? 'message_id' : 'conversation_id');
    if (contactId && contactId.toLowerCase() !== chat.contact_id) throw new AppointmentFieldError('contact_id');
    conversationId = chat.id;
    contactId = chat.contact_id;
  }
  if (dealId) {
    const [deal] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT contact_id::text AS contact_id FROM deals
      WHERE account_id=${accountId}::uuid AND id=${dealId}::uuid`;
    if (!deal) throw new AppointmentFieldError('deal_id');
    if (contactId && deal.contact_id && deal.contact_id !== contactId.toLowerCase()) throw new AppointmentFieldError('deal_id');
    contactId ??= deal.contact_id;
  }
  if (contactId) {
    const [contact] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
    if (!contact) throw new AppointmentFieldError('contact_id');
  }
  return { contactId, conversationId, messageId, dealId };
}

/** A manual task about a deal, a chat, a message, a contact or nothing (/api/tasks). */
export async function createLeadTask(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<LeadTaskRow> {
  const b = body(raw);
  const values = [title(b), b.note === undefined ? null : note(b), b.due_at === undefined ? null : optDate(b, 'due_at'),
    b.remind_at === undefined ? null : optDate(b, 'remind_at'), optId(b, 'assigned_to'), userId];
  const links = await leadLinks(tx, accountId, b);
  const [row] = await tx.$queryRawUnsafe<LeadTaskRow[]>(`INSERT INTO tasks(kind,title,note,due_at,remind_at,assigned_to,created_by,
      contact_id,deal_id,conversation_id,message_id,about_chat)
    VALUES('manual',$1,$2,$3,$4,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10::uuid,$9::uuid IS NOT NULL) RETURNING ${LEAD_COLUMNS}`,
    ...values, links.contactId, links.dealId, links.conversationId, links.messageId)
    .catch((e) => dbError(e, 'assigned_to'));
  return row;
}

export async function createTask(tx: TenantTransaction, accountId: string, userId: string | null, raw: unknown): Promise<TaskRow> {
  const b = body(raw);
  const kind = b.kind === undefined ? 'manual' : b.kind;
  if (!(TASK_KINDS as readonly unknown[]).includes(kind)) throw new AppointmentFieldError('kind');
  const appointmentId = optId(b, 'appointment_id');
  let contactId = optId(b, 'contact_id');
  // A task on an appointment follows that appointment's customer.
  if (appointmentId) {
    const [appt] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT contact_id FROM appointments
      WHERE account_id=${accountId}::uuid AND id=${appointmentId}::uuid`;
    if (!appt) throw new AppointmentFieldError('appointment_id');
    contactId = appt.contact_id;
  }
  const [row] = await tx.$queryRawUnsafe<TaskRow[]>(`INSERT INTO tasks(contact_id,appointment_id,kind,title,due_at,assigned_to,created_by)
    VALUES($1::uuid,$2::uuid,$3,$4,$5,$6::uuid,$7::uuid) RETURNING ${COLUMNS}`,
    contactId, appointmentId, kind, title(b), b.due_at === undefined ? null : optDate(b, 'due_at'), optId(b, 'assigned_to'), userId)
    .catch((e) => dbError(e, 'assigned_to'));
  return row;
}

/**
 * Opens a worker-only task (Phase 9: meeting_sync, meeting_outcome; v2.2-g: calendar_check) for an
 * appointment's customer, assigned to the practitioner's linked member while
 * that member is still in the workspace. At most one open task per
 * appointment and kind (partial unique tasks_open_meeting_key and tasks_open_calendar_key), so a repeated
 * call is a no-op. Returns whether a task was opened. Members never create
 * these kinds (createTask accepts TASK_KINDS only).
 */
export async function openSystemTask(
  tx: TenantTransaction, accountId: string, input: { kind: SystemTaskKind; appointmentId: string; dueAt?: Date | null },
): Promise<boolean> {
  if (!(SYSTEM_TASK_KINDS as readonly string[]).includes(input.kind) || !isUuid(input.appointmentId)) throw new AppointmentError('invalid');
  const inserted = await tx.$executeRaw`INSERT INTO tasks(contact_id,appointment_id,kind,title,due_at,assigned_to,created_by)
    SELECT a.contact_id, a.id, ${input.kind}, left(a.service_name, 200), ${input.dueAt ?? new Date()},
      (SELECT m.user_id FROM appointment_staff s JOIN account_memberships m ON m.account_id=s.account_id AND m.user_id=s.user_id
        WHERE s.account_id=a.account_id AND s.id=a.staff_id),
      NULL
    FROM appointments a WHERE a.account_id=${accountId}::uuid AND a.id=${input.appointmentId}::uuid
    ON CONFLICT DO NOTHING`;
  return inserted > 0;
}

/** The title an edit stores. A closing reminder is named after its deal: only a member with the area Deals changes it, a title another one sends is ignored. */
const editedTitle = (b: Record<string, unknown>, current: TaskRow, seesDeals: boolean) =>
  b.title === undefined || (!seesDeals && current.kind === 'deal_closing') ? current.title : title(b);

export async function updateTask(tx: TenantTransaction, accountId: string, id: string, raw: unknown, seesDeals = true): Promise<TaskRow> {
  const b = body(raw);
  const [current] = await tx.$queryRawUnsafe<TaskRow[]>(`SELECT ${COLUMNS} FROM tasks WHERE account_id=$1::uuid AND id=$2::uuid AND ${VISIBLE} FOR UPDATE`, accountId, id);
  if (!current) throw new AppointmentError('not_found');
  const status = b.status === undefined ? current.status : b.status;
  if (!(TASK_STATUSES as readonly unknown[]).includes(status)) throw new AppointmentFieldError('status');
  const [row] = await tx.$queryRawUnsafe<TaskRow[]>(`UPDATE tasks SET title=$3, due_at=$4, assigned_to=$5::uuid, status=$6, updated_at=now()
    WHERE account_id=$1::uuid AND id=$2::uuid RETURNING ${COLUMNS}`, accountId, id,
    editedTitle(b, current, seesDeals),
    b.due_at === undefined ? current.due_at : optDate(b, 'due_at'),
    b.assigned_to === undefined ? current.assigned_to : optId(b, 'assigned_to'),
    status).catch((e) => dbError(e, 'assigned_to'));
  return row;
}

/**
 * Change a task from /tasks. An appointment's task is not found here: it changes through the appointment route, which
 * checks appointments.manage. What the task is about never changes. A new reminder time reminds again.
 */
export async function updateLeadTask(tx: TenantTransaction, accountId: string, id: string, raw: unknown, seesDeals = true): Promise<LeadTaskRow> {
  const b = body(raw);
  const [current] = await tx.$queryRawUnsafe<LeadTaskRow[]>(`SELECT ${LEAD_COLUMNS} FROM tasks
    WHERE account_id=$1::uuid AND id=$2::uuid AND appointment_id IS NULL AND ${VISIBLE} FOR UPDATE`, accountId, id);
  if (!current) throw new AppointmentError('not_found');
  const status = b.status === undefined ? current.status : b.status;
  if (!(TASK_STATUSES as readonly unknown[]).includes(status)) throw new AppointmentFieldError('status');
  const remindAt = b.remind_at === undefined ? current.remind_at : optDate(b, 'remind_at');
  const reminded = remindAt?.getTime() === current.remind_at?.getTime() ? current.reminded_at : null;
  const [row] = await tx.$queryRawUnsafe<LeadTaskRow[]>(`UPDATE tasks SET title=$3, note=$4, due_at=$5, remind_at=$6, reminded_at=$7,
      assigned_to=$8::uuid, status=$9, updated_at=now()
    WHERE account_id=$1::uuid AND id=$2::uuid RETURNING ${LEAD_COLUMNS}`, accountId, id,
    editedTitle(b, current, seesDeals),
    b.note === undefined ? current.note : note(b),
    b.due_at === undefined ? current.due_at : optDate(b, 'due_at'),
    remindAt, reminded,
    b.assigned_to === undefined ? current.assigned_to : optId(b, 'assigned_to'),
    status).catch((e) => dbError(e, 'assigned_to'));
  return row;
}
