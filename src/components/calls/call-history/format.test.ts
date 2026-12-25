import { describe, expect, it } from 'vitest';

import type { CallListItem } from '@/lib/calls/call-list';
import { callLineKind, callSentence, formatCallDuration } from './format';

const t = (key: string, values?: Record<string, string | number>) => `${key}${values ? `(${Object.values(values).join(',')})` : ''}`;
const call = (over: Partial<CallListItem>): CallListItem => ({
  id: 'x', direction: 'inbound', status: 'completed', started_at: '2027-01-01T10:00:00Z', accepted_at: '2027-01-01T10:00:05Z', ended_at: null,
  duration_seconds: 125, ring_seconds: 5, returned: null, conversation_id: null, contact: null, number: { id: 'n', label: 'Sales' },
  answered_by: { id: 'u', name: 'Asha' }, ...over,
});

describe('formatCallDuration', () => {
  it('uses seconds, minutes and hours', () => {
    expect([0, 59, 60, 125, 3600, 3840].map((s) => formatCallDuration(s, t)))
      .toEqual(['durationSeconds(0)', 'durationSeconds(59)', 'durationMinutes(1,0)', 'durationMinutes(2,5)', 'durationHours(1,0)', 'durationHours(1,4)']);
    expect([null, undefined, -1, Number.NaN].map((s) => formatCallDuration(s, t))).toEqual(['', '', '', '']);
  });
});

describe('callLineKind', () => {
  it('reads each state', () => {
    const kind = (over: Partial<CallListItem>) => callLineKind(call(over));
    expect(kind({})).toBe('incoming');
    expect(kind({ direction: 'outbound' })).toBe('outgoing');
    expect(kind({ status: 'missed', accepted_at: null })).toBe('missed');
    expect(kind({ status: 'missed', accepted_at: null, direction: 'outbound' })).toBe('notConnected');
    expect(kind({ status: 'rejected', accepted_at: null })).toBe('declined');
    expect(kind({ status: 'failed', accepted_at: null })).toBe('notConnected');
    expect(kind({ status: 'unknown', accepted_at: null })).toBe('notConnected');
    expect(kind({ status: 'failed', accepted_at: null, direction: 'outbound' })).toBe('noAnswer');
    expect(kind({ status: 'failed', direction: 'outbound' })).toBe('outgoing');
    expect(kind({ status: 'unknown', accepted_at: null, direction: 'outbound' })).toBe('notConnected');
    // Answered, then failed or never seen to end: still an answered call.
    expect(kind({ status: 'failed' })).toBe('incoming');
    expect(kind({ status: 'unknown', direction: 'outbound' })).toBe('outgoing');
    expect(kind({ status: 'ringing', accepted_at: null })).toBe('ringing');
    expect(kind({ status: 'dialing', accepted_at: null, direction: 'outbound' })).toBe('ringing');
    expect(kind({ status: 'accepted' })).toBe('inCall');
  });

  it('builds the sentence', () => {
    expect(callSentence(call({}), t)).toBe('incoming · durationMinutes(2,5) · answeredBy(Asha)');
    expect(callSentence(call({ answered_by: null, duration_seconds: null }), t)).toBe('incoming');
    expect(callSentence(call({ direction: 'outbound' }), t)).toBe('outgoing · durationMinutes(2,5)');
    expect(callSentence(call({ status: 'missed', accepted_at: null, duration_seconds: null }), t)).toBe('missed');
  });
});
