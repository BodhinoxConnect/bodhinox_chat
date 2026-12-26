// v2.0-g: Settings offers the call events and scopes only while calling is on. Both lists are chosen once, when an
// endpoint or key is created, so a stored value is never rewritten by a save.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { API_SCOPES, CALL_SCOPES } from '@/lib/api-keys/scopes';
import { CALL_WEBHOOK_EVENTS, isCrmWebhookEvent, isSourceWebhookEvent, isTicketWebhookEvent, CRM_WEBHOOK_EVENTS, SOURCE_WEBHOOK_EVENTS, TICKET_WEBHOOK_EVENTS, VOICE_WEBHOOK_EVENTS, WEBHOOK_EVENTS } from '@/lib/webhooks/events';
import { apiScopeOptions } from './api-keys-settings';
import { webhookEventOptions } from './webhooks-settings';

afterEach(() => vi.unstubAllEnvs());

describe('call events and scopes in Settings', () => {
  it('are left out while calling is off', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    expect(webhookEventOptions()).toEqual(WEBHOOK_EVENTS.filter((event) => event !== 'whatsapp_pay.paid' && !event.startsWith('call.') && !VOICE_WEBHOOK_EVENTS.includes(event)
      && !isCrmWebhookEvent(event) && !isTicketWebhookEvent(event) && !isSourceWebhookEvent(event)));
    expect(apiScopeOptions()).toEqual(API_SCOPES.filter((scope) => !scope.startsWith('calls:')));
  });

  it('the CRM events (v1.2-c) are offered only when the server says they are on', () => {
    expect(webhookEventOptions().filter(isCrmWebhookEvent)).toEqual([]);
    expect(webhookEventOptions(true).filter(isCrmWebhookEvent)).toEqual(CRM_WEBHOOK_EVENTS);
  });

  it('the ticket events (v2.2-e) are offered only while the workspace has tickets', () => {
    expect(webhookEventOptions(true).filter(isTicketWebhookEvent)).toEqual([]);
    expect(webhookEventOptions(false, true).filter(isTicketWebhookEvent)).toEqual(TICKET_WEBHOOK_EVENTS);
  });

  it('the Instagram comment event (v3.2-d) is offered only when the server says it is on', () => {
    expect(webhookEventOptions(true, true).filter(isSourceWebhookEvent)).toEqual([]);
    expect(webhookEventOptions(false, false, true).filter(isSourceWebhookEvent)).toEqual(SOURCE_WEBHOOK_EVENTS);
  });

  it('the events of AI phone calls (ca2-e) are offered only in a workspace with AI calls', () => {
    const voice = (events: readonly string[]) => events.filter((event) => event.startsWith('voice_'));
    expect(voice(webhookEventOptions(true, true, true))).toEqual([]);
    // The captured field event has its own switch on the server, which would refuse the whole save.
    expect(voice(webhookEventOptions(false, false, false, true))).toEqual(['voice_call.completed', 'voice_call.missed']);
    expect(voice(webhookEventOptions(false, false, false, false, true))).toEqual([]);
    expect(voice(webhookEventOptions(false, false, false, true, true))).toEqual([...VOICE_WEBHOOK_EVENTS]);
    expect(VOICE_WEBHOOK_EVENTS).toHaveLength(3);
  });

  it('are offered while it is on', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(webhookEventOptions()).toEqual(expect.arrayContaining([...CALL_WEBHOOK_EVENTS]));
    expect(apiScopeOptions()).toEqual(expect.arrayContaining([...CALL_SCOPES]));
  });
});
