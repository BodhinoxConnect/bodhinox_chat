import type { TenantTransaction } from '@/lib/db/tenant';
import {
  isCallEventType, isDomainEventType,
  type CALL_SUBJECT_KINDS, type CallEventType, type DomainEventData, type DomainEventType, type DomainSubjectKind,
} from './types';

/** Reads of the event feed. The only module that selects from domain_events. */

export interface DomainEventRow {
  id: string;
  account_id: string;
  type: DomainEventType;
  subject_kind: DomainSubjectKind;
  subject_id: string;
  contact_id: string | null;
  data: DomainEventData;
  occurred_at: Date;
}

/** A WhatsApp call event (types.ts, CALL_EVENT_TYPES): webhook-only, never on the timeline. */
export interface CallEventRow extends Omit<DomainEventRow, 'type' | 'subject_kind'> {
  type: CallEventType;
  subject_kind: (typeof CALL_SUBJECT_KINDS)[number];
}

/** The event, ordinary or of a call; null when it is gone or its type is not known here. */
export async function getFeedEvent(tx: TenantTransaction, accountId: string, id: string): Promise<DomainEventRow | CallEventRow | null> {
  const [row] = await tx.$queryRaw<(DomainEventRow | CallEventRow)[]>`
    SELECT id::text AS id, account_id::text AS account_id, type, subject_kind, subject_id::text AS subject_id,
      contact_id::text AS contact_id, data, occurred_at
    FROM domain_events WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  return row && (isDomainEventType(row.type) || isCallEventType(row.type)) ? row : null;
}

/** When this order's order.created was recorded, and whether its dispatch job is still waiting or running; null when there is none. */
export async function orderCreatedEvent(tx: TenantTransaction, accountId: string, orderId: string): Promise<{ occurred_at: Date; busy: boolean } | null> {
  const [row] = await tx.$queryRaw<{ occurred_at: Date; busy: boolean }[]>`
    SELECT e.occurred_at, EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key='domain-event:' || e.id::text AND j.status IN ('pending','running')) AS busy
    FROM domain_events e WHERE e.account_id=${accountId}::uuid AND e.dedupe_key=${`order:${orderId}:created`}`;
  return row ?? null;
}

export interface DealStageMove { deal_id: string; from_stage_id: string | null; to_stage_id: string | null; at: Date }

/** Every recorded stage move of these deals, oldest first per deal (index domain_events_subject_idx); at most `limit` rows. */
export async function dealStageMoves(tx: TenantTransaction, accountId: string, dealIds: string[], limit: number): Promise<DealStageMove[]> {
  if (!dealIds.length) return [];
  return tx.$queryRaw<DealStageMove[]>`
    SELECT e.subject_id::text AS deal_id, e.data->>'from_stage_id' AS from_stage_id, e.data->>'to_stage_id' AS to_stage_id, e.occurred_at AS at
    FROM domain_events e
    WHERE e.account_id=${accountId}::uuid AND e.subject_kind='deal' AND e.subject_id = ANY(${dealIds}::uuid[]) AND e.type='deal.stage_changed'
    ORDER BY e.subject_id, e.occurred_at, e.id LIMIT ${limit}`;
}

export function isCallEvent(event: DomainEventRow | CallEventRow): event is CallEventRow {
  return isCallEventType(event.type);
}

export const TIMELINE_PAGE_SIZE = 30;

export interface TimelineCursor { at: string; id: string }

export function encodeTimelineCursor(row: Pick<DomainEventRow, 'occurred_at' | 'id'>): string {
  return Buffer.from(JSON.stringify({ at: row.occurred_at.toISOString(), id: row.id })).toString('base64url');
}

export function decodeTimelineCursor(value: string | null): TimelineCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<TimelineCursor>;
    if (typeof parsed.at !== 'string' || Number.isNaN(Date.parse(parsed.at))) return null;
    if (typeof parsed.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(parsed.id)) return null;
    return { at: parsed.at, id: parsed.id };
  } catch {
    return null;
  }
}

/**
 * One page of a contact's events, newest first (index domain_events_contact_idx). `excludeKinds`
 * leaves out subjects the member may not read (a viewer's orders and payments).
 */
export async function listContactEvents(
  tx: TenantTransaction, accountId: string, contactId: string, cursor: TimelineCursor | null, limit = TIMELINE_PAGE_SIZE,
  options: { excludeKinds?: readonly string[] } = {},
): Promise<{ events: DomainEventRow[]; nextCursor: string | null }> {
  const size = Math.min(Math.max(1, limit), 100);
  const exclude = [...(options.excludeKinds ?? [])];
  const rows = cursor
    ? await tx.$queryRaw<DomainEventRow[]>`
      SELECT id::text AS id, account_id::text AS account_id, type, subject_kind, subject_id::text AS subject_id,
        contact_id::text AS contact_id, data, occurred_at
      FROM domain_events
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
        AND (occurred_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)
        AND NOT (subject_kind = ANY(${exclude}::text[]))
      ORDER BY occurred_at DESC, id DESC LIMIT ${size + 1}`
    : await tx.$queryRaw<DomainEventRow[]>`
      SELECT id::text AS id, account_id::text AS account_id, type, subject_kind, subject_id::text AS subject_id,
        contact_id::text AS contact_id, data, occurred_at
      FROM domain_events
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
        AND NOT (subject_kind = ANY(${exclude}::text[]))
      ORDER BY occurred_at DESC, id DESC LIMIT ${size + 1}`;
  const events = rows.slice(0, size).filter((row) => isDomainEventType(row.type));
  return { events, nextCursor: rows.length > size ? encodeTimelineCursor(rows[size - 1]) : null };
}
