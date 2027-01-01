/** Customer tickets (v2.2-d, part 2 v2.2-e): words, limits and row shapes shared by the server and the browser. */
import type { CustomFieldType } from '@/lib/contacts/custom-field-types';
import type { TicketFilters } from './filters';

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
  /** When the overdue alert was made (due.ts); cleared when the due date changes. */
  overdue_at: Date | null;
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

/** How long before the due time the "due soon" alert is made; a whole-day due date alerts that morning instead (due-alert.ts). */
export const TICKET_DUE_ALERT_MINUTES = 60;
export const MAX_TICKET_FIELDS = 20;
export const MAX_TICKET_VIEWS = 20;
export const MAX_SOLVED_MESSAGE = 1000;
export const SOLVED_MESSAGE_PLACEHOLDER = '{{ticket_number}}';

/** An open or pending ticket past its due time, whether or not the alert has run yet. */
export function isTicketOverdue(ticket: { status: string; due_at: string | Date | null }, now: Date): boolean {
  return (ticket.status === 'open' || ticket.status === 'pending') && ticket.due_at !== null && new Date(ticket.due_at) <= now;
}

/** One of the workspace's own ticket fields. */
export interface TicketFieldDto { id: string; name: string; type: CustomFieldType; choices: string[]; position: number }
/** A field with one ticket's value. */
export interface TicketFieldValueDto { id: string; name: string; type: CustomFieldType; choices: string[]; value: string | null }
export interface TicketViewDto { id: string; name: string; filters: TicketFilters }
export interface TicketSettingsDto { solved_message_enabled: boolean; solved_message_text: string | null }

/** Backlog 179: the settings of the flow action "Create ticket". */
export interface FlowTicketAction { subject: string; priority: TicketPriority; team_id?: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether the action can run and be published. The subject is the author's own text: a variable would copy customer text into the ticket. */
export function flowTicketProblem(raw: { subject?: unknown; priority?: unknown; team_id?: unknown }): 'subject' | 'invalid' | null {
  if (typeof raw.subject !== 'string' || !raw.subject.trim() || raw.subject.length > MAX_TICKET_SUBJECT || raw.subject.includes('{{')) return 'subject';
  return (TICKET_PRIORITIES as readonly unknown[]).includes(raw.priority) && (raw.team_id === undefined || (typeof raw.team_id === 'string' && UUID.test(raw.team_id))) ? null : 'invalid';
}

/** Backlog 179, only for a ticket opened for a sent form: the answers as its chat message shows them; null once that message is gone, cleared or hidden from this member. */
export interface TicketFormAnswers { text: string | null }

/** The "your ticket is solved" message to the customer. 'unknown': it may have been sent; a person checks, nothing re-sends. */
export const TICKET_NOTICE_STATUSES = ['pending', 'sending', 'sent', 'skipped', 'failed', 'unknown'] as const;
export type TicketNoticeStatus = (typeof TICKET_NOTICE_STATUSES)[number];
export const TICKET_NOTICE_REASONS = ['switch_off', 'setting_off', 'reopened', 'no_chat', 'channel', 'contact', 'blocked', 'workspace', 'window_closed',
  'provider_rejected', 'not_sent'] as const;
export type TicketNoticeReason = (typeof TICKET_NOTICE_REASONS)[number];
export interface TicketNoticeRow { status: TicketNoticeStatus; reason: TicketNoticeReason | null; created_at: Date }
export type TicketNoticeDto = Wire<TicketNoticeRow>;
