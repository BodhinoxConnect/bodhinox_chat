/** Customer tickets (v2.2-d): words, limits and row shapes shared by the server and the browser. */
export const TICKET_STATUSES = ['open', 'pending', 'solved', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export const TICKET_EVENT_KINDS = ['created', 'status', 'priority', 'assignee', 'team', 'due', 'subject', 'description'] as const;
export type TicketEventKind = (typeof TICKET_EVENT_KINDS)[number];

export const MAX_TICKET_SUBJECT = 200;
export const MAX_TICKET_DESCRIPTION = 4000;
export const MAX_TICKETS_PAGE = 200;

export interface TicketRow {
  id: string;
  /** Per workspace, from 1. */
  number: number;
  subject: string;
  description: string | null;
  status: TicketStatus;
  priority: TicketPriority;
  due_at: Date | null;
  assigned_to: string | null;
  team_id: string | null;
  contact_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  created_by: string | null;
  solved_at: Date | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** One change. Values are enum words, ids or ISO times; a subject or description change stores none. */
export interface TicketEventRow {
  id: string;
  actor_id: string | null;
  kind: TicketEventKind;
  from_value: string | null;
  to_value: string | null;
  created_at: Date;
}

type Wire<T> = { [K in keyof T]: Exclude<T[K], Date> | (Date extends T[K] ? string : never) };
/** As /api/tickets answers them. */
export type TicketDto = Wire<TicketRow>;
export type TicketEventDto = Wire<TicketEventRow>;
