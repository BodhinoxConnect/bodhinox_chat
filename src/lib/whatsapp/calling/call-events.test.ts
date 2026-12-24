// v2.0-g: what a call webhook carries, and when it is sent at all.
import { describe, expect, it } from 'vitest';
import { CALL_EVENT_TYPES, type CallEventType, type DomainEventData } from '@/lib/events/types';
import { callEventAllowed, callWebhookData } from './call-events';

const id = '11111111-1111-4111-8111-111111111111';
const event = (type: CallEventType, data: DomainEventData) => ({ type, contact_id: id, data, occurred_at: new Date('2026-12-16T10:00:00Z') });
const secrets = { phone: '919000000001', name: 'Asha', sdp_offer: 'v=0', meta_call_id: 'wacid.x', url: 'https://x.invalid/a' };

describe('callWebhookData', () => {
  it('sends exactly the listed fields of a call, with ISO times', () => {
    for (const type of ['call.ringing', 'call.answered', 'call.ended', 'call.missed'] as const) {
      expect(callWebhookData(event(type, {
        ...secrets, call_id: 'c', direction: 'inbound', status: 'completed', number_id: 'n', conversation_id: 'v', answered_by_user_id: 'u',
        started_at: '2026-12-16T15:29:00.5+05:30', answered_at: null, ended_at: '2026-12-16T10:00:00+00:00', duration_seconds: 42,
      }))).toEqual({
        call_id: 'c', direction: 'inbound', status: 'completed', number_id: 'n', contact_id: id, conversation_id: 'v', answered_by_user_id: 'u',
        started_at: '2026-12-16T09:59:00.500Z', answered_at: null, ended_at: '2026-12-16T10:00:00.000Z', duration_seconds: 42,
        occurred_at: '2026-12-16T10:00:00.000Z',
      });
    }
  });

  it('sends exactly the listed fields of a permission, of a recording and of a transcript', () => {
    expect(callWebhookData(event('call.permission_updated', {
      ...secrets, permission_id: 'p', number_id: 'n', status: 'granted', is_permanent: false, expires_at: '2026-12-23T10:00:00+00:00', source: 'user_action',
    }))).toEqual({
      permission_id: 'p', number_id: 'n', contact_id: id, status: 'granted', is_permanent: false, expires_at: '2026-12-23T10:00:00.000Z',
      source: 'user_action', occurred_at: '2026-12-16T10:00:00.000Z',
    });
    // Asked again after an earlier reply: the customer did not act, so there is no source.
    for (const status of ['pending', 'none'])
      expect(callWebhookData(event('call.permission_updated', { permission_id: 'p', status, source: 'user_action' }))).toMatchObject({ status, source: null });
    expect(callWebhookData(event('call.recording_ready', { ...secrets, call_id: 'c', recording_id: 'r', duration_seconds: 9, partial: true })))
      .toEqual({ call_id: 'c', recording_id: 'r', contact_id: id, duration_seconds: 9, partial: true, occurred_at: '2026-12-16T10:00:00.000Z' });
    expect(callWebhookData(event('call.transcript_ready', { ...secrets, text: 'what was said', call_id: 'c', recording_id: 'r', duration_seconds: 9, language: 'en' })))
      .toEqual({ call_id: 'c', recording_id: 'r', contact_id: id, duration_seconds: 9, language: 'en', occurred_at: '2026-12-16T10:00:00.000Z' });
  });

  it('is nothing when the event does not name its call or permission', () => {
    for (const type of CALL_EVENT_TYPES) expect(callWebhookData(event(type, secrets))).toBeNull();
  });
});

describe('callEventAllowed', () => {
  it('follows the calling switch, and for a recording or its transcript the recording switch too', () => {
    const calling = { WHATSAPP_CALLING_ENABLED: 'true' }, recording = { WHATSAPP_CALL_RECORDING_ENABLED: 'true' };
    for (const type of CALL_EVENT_TYPES) {
      expect(callEventAllowed(type, recording)).toBe(false);
      expect(callEventAllowed(type, calling)).toBe(type !== 'call.recording_ready' && type !== 'call.transcript_ready');
      expect(callEventAllowed(type, { ...calling, ...recording })).toBe(true);
    }
  });
});
