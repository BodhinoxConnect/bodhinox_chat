// v2.0-g: Settings offers the call events and scopes only while calling is on. Both lists are chosen once, when an
// endpoint or key is created, so a stored value is never rewritten by a save.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { API_SCOPES, CALL_SCOPES, EXTRA_SCOPES, REPORT_SCOPES } from '@/lib/api-keys/scopes';
import { CALL_WEBHOOK_EVENTS, isCrmWebhookEvent, isSourceWebhookEvent, isTicketWebhookEvent, CRM_WEBHOOK_EVENTS, SOURCE_WEBHOOK_EVENTS, TICKET_WEBHOOK_EVENTS, WEBHOOK_EVENTS } from '@/lib/webhooks/events';
import { apiScopeOptions } from './api-keys-settings';
import { webhookEventOptions } from './webhooks-settings';

import { isPaymentSwitchEvent } from '@/lib/events/payment-events-flag';

afterEach(() => vi.unstubAllEnvs());

describe('call events and scopes in Settings', () => {
  it('are left out while calling is off', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    expect(webhookEventOptions()).toEqual(WEBHOOK_EVENTS.filter((event) => event !== 'whatsapp_pay.paid' && !event.startsWith('call.')
      && !isCrmWebhookEvent(event) && !isTicketWebhookEvent(event) && !isSourceWebhookEvent(event) && !isPaymentSwitchEvent(event)));
    expect(apiScopeOptions()).toEqual(API_SCOPES.filter((scope) => !scope.startsWith('calls:') && !EXTRA_SCOPES.includes(scope) && !REPORT_SCOPES.includes(scope)));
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

  it('the payment events (backlog 348) are offered only while the workspace has them', () => {
    expect(webhookEventOptions(true, true, true).filter(isPaymentSwitchEvent)).toEqual([]);
    expect(webhookEventOptions(false, false, false, true).filter(isPaymentSwitchEvent)).toEqual(['payment.failed', 'refund.completed']);
  });

  it('are offered while it is on', () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(webhookEventOptions()).toEqual(expect.arrayContaining([...CALL_WEBHOOK_EVENTS]));
    expect(apiScopeOptions()).toEqual(expect.arrayContaining([...CALL_SCOPES]));
  });
});
