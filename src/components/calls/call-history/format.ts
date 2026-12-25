// How a WhatsApp call reads in the chat, the contact timeline and the call history (v2.0-d). Pure.
import type { CallListItem } from '@/lib/calls/call-list';

export type CallLineKind = 'missed' | 'incoming' | 'outgoing' | 'declined' | 'notConnected' | 'noAnswer' | 'ringing' | 'inCall';

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** "45 s", "2 min 5 s", "1 h 4 min"; '' when there is no duration. `t` is Calls.line. */
export function formatCallDuration(seconds: number | null | undefined, t: Translate): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return t('durationSeconds', { s });
  if (s < 3600) return t('durationMinutes', { m: Math.floor(s / 60), s: s % 60 });
  return t('durationHours', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) });
}

/** What happened in a call. One that was answered counts as answered even when it then failed or its end is unknown. */
export function callLineKind(call: Pick<CallListItem, 'direction' | 'status' | 'accepted_at'>): CallLineKind {
  switch (call.status) {
    case 'ringing':
    case 'dialing':
      return 'ringing';
    case 'accepted':
      return 'inCall';
    case 'missed':
      return call.direction === 'inbound' ? 'missed' : 'notConnected';
    case 'rejected':
      return 'declined';
    case 'failed':
      // A call we placed that nobody picked up (v2.0-c).
      if (call.direction === 'outbound' && !call.accepted_at) return 'noAnswer';
    // falls through
    case 'unknown':
      if (!call.accepted_at) return 'notConnected';
  }
  return call.direction === 'inbound' ? 'incoming' : 'outgoing';
}

/** The one-line sentence for a call, e.g. "Incoming call · 2 min 5 s · answered by Asha". `t` is Calls.line. */
export function callSentence(call: CallListItem, t: Translate): string {
  const kind = callLineKind(call);
  const parts = [t(kind)];
  if (kind === 'incoming' || kind === 'outgoing') {
    const duration = formatCallDuration(call.duration_seconds, t);
    if (duration) parts.push(duration);
    if (kind === 'incoming' && call.answered_by?.name) parts.push(t('answeredBy', { name: call.answered_by.name }));
  }
  return parts.join(' · ');
}
