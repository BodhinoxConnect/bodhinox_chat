// v3.4-c: on every channel with incoming messages a customer's message queues its translation in its own stage, last, and a tap, a
// STOP word, a blocked contact, a chat in Spam and the switch off do not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ translate: vi.fn(), stages: [] as string[], channel: 'whatsapp', contact: {} as Record<string, unknown> }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b = { select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: [], error: null }), update: () => b,
    maybeSingle: async () => ({ data: table === 'contacts' ? h.contact : table === 'conversations' ? { channel: h.channel, contact_id: id, bot_paused: false } : null, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }) }; return b;
} }) }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('@/lib/commerce/review-jobs', () => ({ handleReviewRating: async () => ({ handled: false }), handleReviewText: async () => ({ handled: false }) }));
vi.mock('./quick-reply-actions', () => ({ dispatchQuickReplyAction: async () => ({ handled: false }) }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: async () => false }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: async () => ({ consumed: true }), startFlowById: vi.fn() }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: vi.fn(), recordUnreadableInbound: vi.fn() }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: async () => ({ botOwned: true, botReplied: true }) }));
vi.mock('@/lib/inbox/inbox-rules', () => ({ applyLabelRules: vi.fn() }));
vi.mock('@/lib/inbox/wait-reply-queue', () => ({ queueWaitReply: vi.fn() }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: vi.fn() }));
vi.mock('@/lib/notifications/emit', () => ({ notifyInboundAlerts: vi.fn() }));
vi.mock('@/lib/billing/feature-gate', () => ({ planIncludes: async () => true }));
vi.mock('@/lib/messenger/automation', () => ({ messengerAutomationRefusal: async () => null }));
vi.mock('@/lib/contacts/consent', async (original) => ({ ...(await original<typeof import('@/lib/contacts/consent')>()), applyConsentKeyword: async () => {} }));
vi.mock('@/lib/contacts/channel-consent', () => ({ applyConsentAllChannels: vi.fn(), applyInstagramConsent: vi.fn(), customKeywords: () => undefined, workerConsentSettings: async () => ({}) }));
vi.mock('@/lib/contacts/consent-order', () => ({ noteStop: vi.fn(), recordMessengerConsent: vi.fn(), recordStart: async () => true, stopOvertaken: async () => false }));
vi.mock('@/lib/ai/assess/enqueue', () => ({ enqueueAssessmentForInbound: async () => true }));
vi.mock('@/lib/ai/route-to-staff', () => ({ routeSensitiveInbound: async () => false }));
vi.mock('@/lib/ai/auto-label', () => ({ enqueueAutoLabelForInbound: async () => true }));
vi.mock('@/lib/ai/auto-translate', () => ({ enqueueAutoTranslateForInbound: h.translate }));
vi.mock('./ingest', () => ({ runInboundStage: async (_a: string, _m: string, stage: string, action: () => Promise<unknown>) => { h.stages.push(stage); return action(); } }));
import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';

const id = '00000000-0000-4000-8000-000000000001';
const message = (over: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({
  kind: 'message', accountId: id, conversationId: id, contactId: id, userId: id, messageId: '00000000-0000-4000-8000-000000000002', metaMessageId: 'm.1',
  interactiveReplyId: null, whatsappConfigId: null, contentType: 'text', contentText: 'Donde esta mi pedido', wasContactCreated: false,
  wasConversationCreated: false, isFirstInboundMessage: false, ...over,
} as MessageActionsPayload);

beforeEach(() => { vi.stubEnv('AI_AUTO_TRANSLATE_ENABLED', 'true'); vi.stubEnv('AI_ENABLED', ''); h.stages = []; h.channel = 'whatsapp'; h.contact = {}; h.translate.mockReset().mockResolvedValue(true); });
afterEach(() => { vi.unstubAllEnvs(); });

describe.each(['whatsapp', 'instagram', 'messenger', 'webchat'])('%s', (channel) => {
  beforeEach(() => { h.channel = channel; });

  it('queues the message once, as the last stage', async () => {
    await processInboundActions(message());
    expect(h.translate).toHaveBeenCalledExactlyOnceWith(id, message().messageId);
    expect(h.stages.at(-1)).toBe('ai_auto_translate');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a tap on a button', () => processInboundActions(message({ interactiveReplyId: 'btn_1' }))],
    ['a message without text', () => processInboundActions(message({ contentType: 'image', contentText: null }))],
    ['a blocked contact', () => { h.contact = { blocked_at: '2026-01-01T00:00:00Z' }; return processInboundActions(message()); }],
    ['the switch off', () => { vi.stubEnv('AI_AUTO_TRANSLATE_ENABLED', '1'); return processInboundActions(message()); }],
    ['AI off', () => { vi.stubEnv('AI_ENABLED', 'false'); return processInboundActions(message()); }],
  ])('skips %s', async (_name, run) => {
    await run();
    expect(h.stages).not.toContain('ai_auto_translate');
  });
});

it.each(['whatsapp', 'instagram', 'messenger'])('skips a STOP word on %s', async (channel) => {
  h.channel = channel;
  await processInboundActions(message({ contentText: 'STOP' }));
  expect(h.stages).not.toContain('ai_auto_translate');
});

it('skips a WhatsApp chat in Spam, and still translates for a contact who unsubscribed on Instagram', async () => {
  vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
  await processInboundActions(message({ spam: true }));
  expect(h.stages).not.toContain('ai_auto_translate');
  h.channel = 'instagram';
  h.contact = { instagram_opted_out_at: '2026-01-01T00:00:00Z' };
  await processInboundActions(message());
  expect(h.stages).toContain('ai_auto_translate');
});
