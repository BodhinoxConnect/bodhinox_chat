import { internalFields } from '@/lib/data/contracts';

/**
 * Note events tell the browser which conversation's notes changed; the panel
 * re-reads them through GET /api/conversations/[id]/notes, so the note text
 * and mentions never travel on the event stream (soft-deleted text included).
 */
const NOTE_EVENT_FIELDS = new Set([
  'id',
  'account_id',
  'conversation_id',
  'author_id',
  'created_at',
  'edited_at',
  'deleted_at',
]);

/**
 * v2.4-j: once a message is hidden from the team, its events carry only these
 * fields on both sides, so its content never travels on the stream again
 * (every member's stream gets the event; agents drop the row, admins keep
 * their local copy).
 */
const HIDDEN_EVENT_FIELDS = new Set([
  'id',
  'account_id',
  'conversation_id',
  'created_at',
  'arrival_sequence',
  'sender_type',
  'status',
  'hidden_at',
  'hidden_by',
  'updated_at',
]);

/**
 * Outbox snapshots remain complete in PostgreSQL; browser events omit
 * internals. The outbox stores `old` as null for an INSERT and `new` as null
 * for a DELETE; the browser contract (src/lib/realtime/client.ts) expects an
 * object on both sides, so a missing side becomes {}.
 */
export function projectRealtimePayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return payload;
  const event = payload as Record<string, unknown>;
  // Hidden on either side: a DELETE of a hidden message has no new row, and its old row must not carry the content.
  const hiddenRow = (row: unknown) => !!row && typeof row === 'object' && !!(row as Record<string, unknown>).hidden_at;
  // An unhide (UPDATE, new row not hidden) still carries the content again, as before.
  const hidden = event.table === 'messages' && (hiddenRow(event.new) || (event.new == null && hiddenRow(event.old)));
  const keep = (key: string) =>
    !internalFields.has(key) &&
    // Backlog 341: a discount code works for whoever enters it (every member's stream gets this event).
    !(event.table === 'broadcast_recipients' && key === 'coupon_code') &&
    (event.table !== 'conversation_notes' || NOTE_EVENT_FIELDS.has(key)) &&
    (!hidden || HIDDEN_EVENT_FIELDS.has(key));
  const project = (value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([key]) => keep(key)))
      : value == null
        ? {}
        : value;
  return { ...event, new: project(event.new), old: project(event.old) };
}
