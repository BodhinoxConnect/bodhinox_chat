// The webhook data of AI phone call events: the fields an endpoint was promised (samples.ts, docs/public-api.md) and no other. What the
// statements choose and store runs in call-ended.integration.test.ts.
import { describe, expect, it } from 'vitest';
import { VOICE_EVENT_TYPES } from '@/lib/events/types';
import { WEBHOOK_SAMPLE_DATA } from '@/lib/webhooks/samples';
import { voiceWebhookData } from './call-ended';

const at = new Date('2026-12-26T10:05:00Z');

describe('voiceWebhookData', () => {
  it.each(VOICE_EVENT_TYPES)('%s: the same fields as the sample, in the same order, and nothing else the event holds', (type) => {
    const real = voiceWebhookData({ type, contact_id: null, occurred_at: at, data: { call_id: 'c', phone: '919000000001', summary: 'private', value: 'Pune', end_reason: 'silence' } });
    expect(Object.keys(real)).toEqual(Object.keys(WEBHOOK_SAMPLE_DATA[type]));
    expect(JSON.stringify(real)).not.toMatch(/919000000001|private|Pune|silence/);
  });
  it('writes the database\'s times as an endpoint reads them, and a missing one as null', () => {
    expect(voiceWebhookData({ type: 'voice_call.missed', contact_id: 'p', occurred_at: at, data: { call_id: 'c', started_at: '2026-12-26T15:30:00.123456+05:30', answered_at: null } }))
      .toMatchObject({ started_at: '2026-12-26T10:00:00.123Z', answered_at: null, ended_at: null, duration_seconds: null, contact_id: 'p', occurred_at: '2026-12-26T10:05:00.000Z' });
  });
});
