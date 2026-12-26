import { afterEach, describe, it, expect, vi } from 'vitest';
import { CALL_EVENT_TYPES, VOICE_EVENT_TYPES } from '@/lib/events/types';
import {
  CALL_WEBHOOK_EVENTS,
  CRM_WEBHOOK_EVENTS,
  SOURCE_WEBHOOK_EVENTS,
  VOICE_WEBHOOK_EVENTS,
  WEBHOOK_CHANNELS,
  TICKET_WEBHOOK_EVENTS,
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_DESCRIPTIONS,
  WEBHOOK_EVENT_SCOPE,
  endpointChannels,
  isSourceWebhookEvent,
  isTicketWebhookEvent,
  isWebhookEvent,
  normalizeEvents,
  normalizeWebhookChannels,
  voiceWebhookEventOn,
  webhookCrmEventsEnabled,
} from './events';

describe('isWebhookEvent', () => {
  it('accepts every declared event and rejects others', () => {
    for (const e of WEBHOOK_EVENTS) expect(isWebhookEvent(e)).toBe(true);
    expect(isWebhookEvent('message.deleted')).toBe(false);
    expect(isWebhookEvent(42)).toBe(false);
  });
});

describe('whatsapp_pay.paid', () => {
  it('is a known event about the workspace, not a channel', () => {
    expect(isWebhookEvent('whatsapp_pay.paid')).toBe(true);
    expect(WEBHOOK_EVENT_SCOPE['whatsapp_pay.paid']).toBe('workspace');
  });
});

describe('call events (v2.0-g)', () => {
  it('are WhatsApp events an endpoint can subscribe to', () => {
    expect(CALL_WEBHOOK_EVENTS).toEqual([
      'call.ringing', 'call.answered', 'call.ended', 'call.missed', 'call.permission_updated', 'call.recording_ready', 'call.transcript_ready',
    ]);
    expect(normalizeEvents([...CALL_EVENT_TYPES])).toEqual(CALL_WEBHOOK_EVENTS);
    for (const event of CALL_WEBHOOK_EVENTS) expect(WEBHOOK_EVENT_SCOPE[event]).toBe('whatsapp');
  });
});

describe('events of AI phone calls (ca2-e)', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('are about the workspace and count as known only while their switch is on, or when asked for', () => {
    expect(VOICE_WEBHOOK_EVENTS).toEqual(['voice_call.completed', 'voice_call.missed', 'voice_field.proposed']);
    for (const event of VOICE_WEBHOOK_EVENTS) {
      expect(isWebhookEvent(event)).toBe(true);
      expect(WEBHOOK_EVENT_SCOPE[event]).toBe('workspace');
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect(normalizeEvents(['message.received', event])).toBeNull();
      expect(normalizeEvents([event], { voiceEvents: true })).toEqual([event]);
      vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
      vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true');
      expect(normalizeEvents([event])).toEqual([event]);
    }
  });
  it('the field event also needs the reading of ended calls', () => {
    const on = (env: Record<string, string>) => VOICE_EVENT_TYPES.map((event) => voiceWebhookEventOn(event, env));
    expect(on({})).toEqual([false, false, false]);
    expect(on({ VOICE_CAPTURE_ENABLED: 'true' })).toEqual([false, false, false]);
    expect(on({ VOICE_AGENT_ENABLED: 'true' })).toEqual([true, true, false]);
    expect(on({ VOICE_AGENT_ENABLED: 'true', VOICE_CAPTURE_ENABLED: 'true' })).toEqual([true, true, true]);
  });
});

describe('ticket events (v2.2-e)', () => {
  it('are known events about the workspace', () => {
    expect(TICKET_WEBHOOK_EVENTS).toEqual(['ticket.created', 'ticket.status_changed']);
    expect(normalizeEvents([...TICKET_WEBHOOK_EVENTS])).toEqual(TICKET_WEBHOOK_EVENTS);
    for (const event of TICKET_WEBHOOK_EVENTS) expect(WEBHOOK_EVENT_SCOPE[event]).toBe('workspace');
    expect(WEBHOOK_EVENTS.filter(isTicketWebhookEvent)).toEqual(TICKET_WEBHOOK_EVENTS);
  });
});

describe('the Instagram comment event (v3.2-d)', () => {
  it('is known, comes last and belongs to Instagram', () => {
    expect(SOURCE_WEBHOOK_EVENTS).toEqual(['instagram.comment_received']);
    expect(WEBHOOK_EVENTS.filter(isSourceWebhookEvent)).toEqual(SOURCE_WEBHOOK_EVENTS);
    expect(WEBHOOK_EVENTS.at(-1)).toBe('instagram.comment_received');
    expect(WEBHOOK_EVENT_SCOPE['instagram.comment_received']).toBe('instagram');
  });
});

describe('CRM events (v1.2-c)', () => {
  it('are known events with a scope: chats follow their channel, the rest is about the workspace', () => {
    expect(CRM_WEBHOOK_EVENTS).toEqual(['contact.created', 'contact.updated', 'contact.tag_added', 'contact.tag_removed',
      'conversation.assigned', 'conversation.closed', 'deal.created']);
    for (const event of CRM_WEBHOOK_EVENTS) {
      expect(isWebhookEvent(event)).toBe(true);
      expect(WEBHOOK_EVENT_SCOPE[event]).toBe(event.startsWith('conversation.') ? 'conversation' : 'workspace');
    }
  });
  it('can be subscribed to only when allowed; older events are unaffected', () => {
    for (const event of CRM_WEBHOOK_EVENTS) {
      expect(normalizeEvents([event])).toBeNull();
      expect(normalizeEvents(['message.received', event], { crmEvents: false })).toBeNull();
      expect(normalizeEvents(['message.received', event], { crmEvents: true })).toEqual(['message.received', event]);
    }
    expect(normalizeEvents(['deal.stage_changed', 'conversation.created'])).toEqual(['deal.stage_changed', 'conversation.created']);
  });
  it('are on for exactly "true"', () => {
    const on = (value?: string) => webhookCrmEventsEnabled({ WEBHOOK_CRM_EVENTS_ENABLED: value } as unknown as NodeJS.ProcessEnv);
    expect([on('true'), on(' true ')]).toEqual([true, true]);
    for (const value of [undefined, '', 'TRUE', '1', 'false']) expect(on(value)).toBe(false);
  });
});

describe('every event has a description', () => {
  it('covers the vocabulary', () => {
    for (const e of WEBHOOK_EVENTS) {
      expect(WEBHOOK_EVENT_DESCRIPTIONS[e]).toBeTruthy();
    }
  });
});

describe('normalizeEvents', () => {
  it('de-duplicates a valid list', () => {
    expect(
      normalizeEvents(['message.received', 'message.received', 'conversation.created'])
    ).toEqual(['message.received', 'conversation.created']);
  });

  it('rejects an unknown event', () => {
    expect(normalizeEvents(['message.received', 'nope'])).toBeNull();
  });

  it('rejects a non-array and an empty array', () => {
    expect(normalizeEvents('message.received')).toBeNull();
    expect(normalizeEvents([])).toBeNull();
  });
});

describe('webhook channels (Stage 2)', () => {
  it('normalizes a channel list to canonical order without duplicates', () => {
    expect(normalizeWebhookChannels(['instagram', 'whatsapp', 'instagram'])).toEqual(['whatsapp', 'instagram']);
    expect(normalizeWebhookChannels(['instagram'])).toEqual(['instagram']);
  });
  it('rejects an empty list, unknown channels and non-arrays', () => {
    expect(normalizeWebhookChannels([])).toBeNull();
    expect(normalizeWebhookChannels(['sms'])).toBeNull();
    expect(normalizeWebhookChannels(['whatsapp', 7])).toBeNull();
    expect(normalizeWebhookChannels('instagram')).toBeNull();
  });
  it('reads a stored row, defaulting to WhatsApp only', () => {
    expect(endpointChannels(undefined)).toEqual(['whatsapp']);
    expect(endpointChannels(['instagram', 'x'])).toEqual(['instagram']);
  });
  it('scopes WhatsApp-only events to WhatsApp and leaves business events to every endpoint', () => {
    for (const e of WEBHOOK_EVENTS) expect(['conversation', 'whatsapp', 'instagram', 'workspace']).toContain(WEBHOOK_EVENT_SCOPE[e]);
    expect(WEBHOOK_EVENT_SCOPE['message.received']).toBe('conversation');
    expect(WEBHOOK_EVENT_SCOPE['broadcast.completed']).toBe('whatsapp');
    expect(WEBHOOK_EVENT_SCOPE['template.status_updated']).toBe('whatsapp');
    expect(WEBHOOK_EVENT_SCOPE['order.paid']).toBe('workspace');
  });
});

describe('website chat webhook channel (v1.2-w2)', () => {
  it('accepts webchat only when allowed, in canonical order', () => {
    expect(normalizeWebhookChannels(['webchat'])).toBeNull();
    expect(normalizeWebhookChannels(['whatsapp', 'webchat'])).toBeNull();
    expect(normalizeWebhookChannels(['webchat'], true)).toEqual(['webchat']);
    expect(normalizeWebhookChannels(['webchat', 'instagram', 'whatsapp'], true)).toEqual(['whatsapp', 'instagram', 'webchat']);
    expect(normalizeWebhookChannels(['sms'], true)).toBeNull();
  });
  it('reads a stored webchat back and keeps the selectable list at two', () => {
    expect(endpointChannels(['whatsapp', 'webchat'])).toEqual(['whatsapp', 'webchat']);
    expect(WEBHOOK_CHANNELS).toEqual(['whatsapp', 'instagram']);
  });
});
