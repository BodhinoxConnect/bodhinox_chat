/**
 * WhatsApp call events as outbound webhook payloads (v2.0-g). Pure.
 *
 * The events are recorded by database triggers (20270211300000_call_events). Each payload is built from its own list of
 * fields, so nothing else an event may ever hold (a phone number, SDP, Meta's call id, a recording link, what was said) can leave.
 */
import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import type { CallEventRow } from '@/lib/events/store';
import type { CallEventType } from '@/lib/events/types';
import { callingEnabled } from './flag';

/** Whether this event is sent at all: nothing while calling is off, and no recording or transcript event while recording is off. */
export function callEventAllowed(type: CallEventType, env: Record<string, string | undefined> = process.env): boolean {
  return type === 'call.recording_ready' || type === 'call.transcript_ready' ? callRecordingEnabled(env) : callingEnabled(env);
}

const iso = (value: unknown): string | null =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;

/** The `data` object of the webhook, or null when the event does not name its call or permission. */
export function callWebhookData(event: Pick<CallEventRow, 'type' | 'contact_id' | 'data' | 'occurred_at'>): Record<string, unknown> | null {
  const { data } = event;
  const common = { contact_id: event.contact_id, occurred_at: new Date(event.occurred_at).toISOString() };
  if (event.type === 'call.permission_updated') {
    if (!data.permission_id) return null;
    // The row keeps who decided last; only a decision has a source, not a new request or one that failed.
    const decided = data.status === 'granted' || data.status === 'declined';
    return {
      permission_id: data.permission_id, number_id: data.number_id ?? null, status: data.status ?? null,
      is_permanent: data.is_permanent ?? false, expires_at: iso(data.expires_at), source: decided ? data.source ?? null : null, ...common,
    };
  }
  if (!data.call_id) return null;
  if (event.type === 'call.recording_ready') {
    return {
      call_id: data.call_id, recording_id: data.recording_id ?? null, duration_seconds: data.duration_seconds ?? null,
      partial: data.partial ?? false, ...common,
    };
  }
  if (event.type === 'call.transcript_ready') {
    return {
      call_id: data.call_id, recording_id: data.recording_id ?? null, duration_seconds: data.duration_seconds ?? null,
      language: data.language ?? null, ...common,
    };
  }
  return {
    call_id: data.call_id, direction: data.direction ?? null, status: data.status ?? null, number_id: data.number_id ?? null,
    conversation_id: data.conversation_id ?? null, answered_by_user_id: data.answered_by_user_id ?? null,
    started_at: iso(data.started_at), answered_at: iso(data.answered_at), ended_at: iso(data.ended_at),
    duration_seconds: data.duration_seconds ?? null, ...common,
  };
}
