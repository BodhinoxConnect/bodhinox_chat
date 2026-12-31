import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBHOOK_SAMPLE_DATA } from '@/lib/webhooks/samples';
const h = vi.hoisted(() => ({ waSettings: vi.fn(), resolveConsent: vi.fn(), recordConsent: vi.fn(async () => true), replyConsent: vi.fn(), noteStop: vi.fn(), start: vi.fn(async () => true), lifecycle: vi.fn(), alerts: vi.fn(), away: vi.fn(), explicit: vi.fn(), flow: vi.fn(), resume: vi.fn(), automations: vi.fn(), ai: vi.fn(), mediaSkip: vi.fn(), webhook: vi.fn(), stages: new Map<string, unknown>(),
  contact: { blocked_at: null as string | null }, consentUpdates: [] as Record<string, unknown>[], runUpdates: [] as Record<string, unknown>[], message: null as Record<string, unknown> | null, conversation: null as Record<string, unknown> | null, recipients: [] as unknown[], messageError: false }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b = { select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: table === 'broadcast_recipients' ? h.recipients : [], error: null }),
    update: (row: Record<string, unknown>) => { (table === 'flow_runs' ? h.runUpdates : h.consentUpdates).push(row); return b; },
    maybeSingle: async () => (table === 'messages' && h.messageError ? { data: null, error: { message: 'connection reset' } }
      : { data: table === 'messages' ? h.message : table === 'conversations' && h.conversation ? h.conversation : h.contact, error: null }), then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }) }; return b;
} }) }));
// Stage 5: Instagram consent reads the workspace's own keywords (none here) and records STOP per channel.
vi.mock('@/lib/contacts/channel-consent', async (original) => {
  const actual = await original<typeof import('@/lib/contacts/channel-consent')>();
  return { ...actual, applyInstagramConsent: vi.fn(), workerConsentSettings: async () => ({ ...actual.DEFAULT_CONSENT_SETTINGS }) };
});
vi.mock('@/lib/contacts/consent-settings', async (original) => ({
  ...(await original<typeof import('@/lib/contacts/consent-settings')>()), workerWhatsAppConsentSettings: h.waSettings }));
vi.mock('@/lib/contacts/whatsapp-consent-inbound', () => ({ resolveWhatsAppInboundConsent: h.resolveConsent, recordWhatsAppConsent: h.recordConsent, replyToWhatsAppConsent: h.replyConsent }));
// When the customer sent a STOP and whether a START still counts: SQL in consent-order.integration.test.ts.
vi.mock('@/lib/contacts/consent-order', () => ({ noteStop: h.noteStop, recordStart: h.start, stopOvertaken: async () => false }));
vi.mock('@/lib/commerce/review-jobs', () => ({ handleReviewRating: async () => ({ handled: false }), handleReviewText: async () => ({ handled: false }) }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('@/lib/broadcasts/ab-variants', () => ({ recipientTemplateName: async (_account: string, recipient: string) => `version_of_${recipient}` }));
vi.mock('./quick-reply-actions', () => ({ dispatchQuickReplyAction: h.explicit }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: h.resume, runAutomationsForTrigger: h.automations }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flow }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: h.mediaSkip }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.lifecycle }));
vi.mock('@/lib/notifications/emit', () => ({ notifyInboundAlerts: h.alerts }));
vi.mock('@/lib/billing/feature-gate', () => ({ planIncludes: async () => true }));
const link = vi.hoisted(() => ({ attribute: vi.fn(), tag: vi.fn() }));
vi.mock('@/lib/chat-links/attribute', () => ({ attributeChatLink: link.attribute }));
vi.mock('@/lib/contacts/tag-events', () => ({ addContactTagAndDispatch: link.tag }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.away }));
vi.mock('./ingest', () => ({ runInboundStage: async (_account: string, _message: string, stage: string, action: () => Promise<unknown>) => {
  if (h.stages.has(stage)) return h.stages.get(stage);
  const result = await action(); h.stages.set(stage, result); return result;
} }));
import { ContactTagWriteError } from '@/lib/contacts/tag-write';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';
const id = '00000000-0000-4000-8000-000000000001';
const input: MessageActionsPayload = { kind: 'message', accountId: id, conversationId: id, contactId: id, userId: id, messageId: id, metaMessageId: 'wamid.tap', interactiveReplyId: 'qr_token', contentType: 'interactive', contentText: 'Start', wasContactCreated: true, wasConversationCreated: true, isFirstInboundMessage: true };
beforeEach(() => { vi.clearAllMocks(); h.stages.clear(); h.contact = { blocked_at: null }; h.consentUpdates = []; h.runUpdates = []; h.message = null; h.conversation = null; h.recipients = []; h.messageError = false; h.explicit.mockResolvedValue({ handled: true, outcome: 'started' }); h.lifecycle.mockResolvedValue({ state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null }); h.away.mockResolvedValue('sent'); h.flow.mockResolvedValue({ consumed: false }); h.resume.mockResolvedValue(false); });

const text = (contentText: string) => ({ ...input, interactiveReplyId: null, contentType: 'text', contentText, wasContactCreated: false, isFirstInboundMessage: false });
it.each([['STOP', 'opt_out'], ['start', 'opt_in']])('records a %s keyword without any automated response', async (word, kind) => {
  await processInboundActions(text(word));
  // START goes through recordStart, which knows the order; STOP keeps the last opt-in as history.
  expect(h.consentUpdates).toEqual(kind === 'opt_out' ? [{ opted_out_at: expect.any(String), opt_out_source: 'keyword' }] : []);
  expect(h.noteStop.mock.calls).toEqual(kind === 'opt_out' ? [[id, id]] : []);
  expect(h.start.mock.calls).toEqual(kind === 'opt_out' ? [] : [[expect.objectContaining({ contactId: id, messageId: id }), 'whatsapp', false]]);
  expect(h.explicit).not.toHaveBeenCalled(); expect(h.flow).not.toHaveBeenCalled(); expect(h.automations).not.toHaveBeenCalled(); expect(h.ai).not.toHaveBeenCalled();
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
  // STOP also cancels the contact's running flows (A15); START leaves them alone.
  expect(h.runUpdates).toEqual(kind === 'opt_out' ? [expect.objectContaining({ status: 'cancelled', end_reason: 'contact_opted_out' })] : []);
});
it.each([['Stop promotions', 'STOP_PROMO'], ['No more offers', 'UNSUBSCRIBE']])('opts out on a template quick-reply tap %j / %j, like typed STOP', async (label, payload) => {
  await processInboundActions({ ...input, templateQuickReply: true, contentText: label, interactiveReplyId: payload });
  expect(h.consentUpdates).toEqual([{ opted_out_at: expect.any(String), opt_out_source: 'keyword' }]);
  expect(h.runUpdates).toEqual([expect.objectContaining({ status: 'cancelled', end_reason: 'contact_opted_out' })]);
  expect(h.explicit).not.toHaveBeenCalled(); expect(h.flow).not.toHaveBeenCalled(); expect(h.automations).not.toHaveBeenCalled();
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
});
it('leaves consent alone for a Start template tap and for a Stop tap on a non-template button', async () => {
  await processInboundActions({ ...input, templateQuickReply: true });
  h.stages.clear();
  await processInboundActions({ ...input, contentText: 'Stop', interactiveReplyId: 'stop' });
  expect(h.consentUpdates).toEqual([]);
  expect(h.explicit).toHaveBeenCalledTimes(2);
});
it('rejects a malformed template tap flag in a queued job', async () => {
  await expect(processInboundActions({ ...input, templateQuickReply: 'yes' as never })).rejects.toThrow('Invalid message actions contract');
});
it('gives a blocked contact no automated response but still emits message.received', async () => {
  h.contact = { blocked_at: '2026-11-01T00:00:00Z' };
  await processInboundActions(text('Hello'));
  expect(h.explicit).not.toHaveBeenCalled(); expect(h.flow).not.toHaveBeenCalled(); expect(h.automations).not.toHaveBeenCalled(); expect(h.ai).not.toHaveBeenCalled();
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
});
it('tells the opted-in team once, after routing, and never for STOP/START, a blocked contact or a status (v1.1-l)', async () => {
  await processInboundActions(input);
  expect(h.alerts.mock.calls).toEqual([[{ accountId: id, conversationId: id, contactId: id, messageId: id, isFirstInboundMessage: true }]]);
  expect(h.lifecycle.mock.invocationCallOrder[0]).toBeLessThan(h.alerts.mock.invocationCallOrder[0]);
  h.alerts.mockClear();
  await processInboundActions(text('STOP'));
  await processInboundActions(text('START'));
  await processInboundActions({ kind: 'status', accountId: id, conversationId: id, messageId: id, metaMessageId: 'wamid.x', status: 'read' });
  h.contact = { blocked_at: '2026-11-01T00:00:00Z' };
  await processInboundActions(text('Hello'));
  expect(h.alerts).not.toHaveBeenCalled();
});
it.each(['started', 'unavailable', 'conflict'])('consumes an explicit CTA with outcome %s and preserves external message events', async outcome => {
  h.explicit.mockResolvedValue({ handled: true, outcome });
  await processInboundActions(input);
  expect(h.flow).not.toHaveBeenCalled(); expect(h.resume).not.toHaveBeenCalled(); expect(h.automations).not.toHaveBeenCalled(); expect(h.ai).not.toHaveBeenCalled();
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'conversation.created', expect.anything());
});
it('sends the fields the API samples show (v1.2-e)', async () => {
  await processInboundActions(input);
  await processInboundActions({ kind: 'status', accountId: id, conversationId: id, messageId: id, metaMessageId: 'wamid.x', status: 'read' });
  for (const event of ['message.received', 'conversation.created', 'message.status_updated'] as const) {
    const sent = h.webhook.mock.calls.find((call) => call[2] === event)?.[3] as Record<string, unknown>;
    expect(Object.keys(sent).sort(), event).toEqual(Object.keys(WEBHOOK_SAMPLE_DATA[event]).sort());
  }
});
it('retains default automations for an unbound interactive reply', async () => {
  h.explicit.mockResolvedValue({ handled: false });
  await processInboundActions(input);
  expect(h.flow).toHaveBeenCalledOnce(); expect(h.resume).toHaveBeenCalledOnce();
  expect(h.automations.mock.calls.map(call => call[0].triggerType)).toEqual(['first_inbound_message', 'new_contact_created', 'new_message_received', 'keyword_match', 'interactive_reply']);
});
it('replays the completed action stage without dispatching the workflow again', async () => {
  await processInboundActions(input); await processInboundActions(input);
  expect(h.explicit).toHaveBeenCalledOnce(); expect(h.automations).not.toHaveBeenCalled();
});

it('routes an opted-in menu question only to AI and replays its durable decision', async () => {
  h.explicit.mockResolvedValue({ handled: false }); h.flow.mockResolvedValue({ consumed: true, outcome: 'ai_fallback' });
  const message = { ...input, interactiveReplyId: null, contentType: 'text', contentText: 'Opening hours?', wasContactCreated: false, isFirstInboundMessage: false };
  await processInboundActions(message); await processInboundActions(message);
  expect(h.resume).not.toHaveBeenCalled(); expect(h.automations).not.toHaveBeenCalled();
  expect(h.ai).toHaveBeenCalledOnce();
  expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ routingChecked: true, requireHandoffOnUnavailable: true }));
});

it.each([true, false])('suppresses AI only when an automation matches: %s', async matched => {
  h.explicit.mockResolvedValue({ handled: false }); h.automations.mockResolvedValue(matched);
  await processInboundActions({ ...input, interactiveReplyId: null, contentType: 'text', contentText: 'Opening hours?', wasContactCreated: false, isFirstInboundMessage: false });
  expect(h.ai).toHaveBeenCalledTimes(matched ? 0 : 1);
  if (!matched) expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ routingChecked: true }));
});

it('passes the inbound row id so a rate-limited AI reply can be retried under its stage checkpoint', async () => {
  h.explicit.mockResolvedValue({ handled: false });
  await processInboundActions({ ...input, interactiveReplyId: null, contentType: 'text', contentText: 'Opening hours?', wasContactCreated: false, isFirstInboundMessage: false });
  expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ inboundMessageId: 'wamid.tap', inboundRowId: id }));
  expect(h.mediaSkip).not.toHaveBeenCalled();
});

it.each(['image', 'audio', 'video', 'document', 'location'])('logs an unanswered %s for the AI activity log once, and never dispatches the AI (audit 27)', async contentType => {
  h.explicit.mockResolvedValue({ handled: false });
  const media = { ...input, interactiveReplyId: null, contentType, contentText: null, wasContactCreated: false, isFirstInboundMessage: false };
  await processInboundActions(media); await processInboundActions(media);
  expect(h.ai).not.toHaveBeenCalled();
  expect(h.mediaSkip).toHaveBeenCalledOnce();
  expect(h.mediaSkip).toHaveBeenCalledWith({ accountId: id, conversationId: id, contactId: id, configOwnerUserId: id, inboundMessageId: 'wamid.tap' });
});

it('logs nothing for a photo a flow or automation already handled', async () => {
  h.explicit.mockResolvedValue({ handled: false }); h.flow.mockResolvedValue({ consumed: true });
  await processInboundActions({ ...input, interactiveReplyId: null, contentType: 'image', contentText: null, wasContactCreated: false, isFirstInboundMessage: false });
  expect(h.mediaSkip).not.toHaveBeenCalled();
});

it('reserves a legacy menu text question for AI without content triggers', async () => {
  h.explicit.mockResolvedValue({ handled: false }); h.resume.mockResolvedValue('ai_fallback');
  await processInboundActions({ ...input, interactiveReplyId: null, contentType: 'text', contentText: 'Opening hours?', wasContactCreated: false, isFirstInboundMessage: false });
  expect(h.automations).not.toHaveBeenCalled();
  expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ routingChecked: true, requireHandoffOnUnavailable: true }));
});

it.each([
  ['location', { interactive_payload: { location: { latitude: 12.9, longitude: 77.5, name: 'Office' } } }, { kind: 'location', latitude: 12.9, longitude: 77.5, name: 'Office' }],
  ['image', { media_url: 'https://cdn/x.jpg', media_type: 'image/jpeg' }, { kind: 'media', media_type: 'image', url: 'https://cdn/x.jpg', caption: 'Look' }],
  ['interactive', { interactive_payload: { address: { city: 'Pune' } } }, { kind: 'address', values: { city: 'Pune' } }],
  ['image', { media_url: null }, { kind: 'text', text: 'Look' }],
])('hands flows the stored %s message in its structured shape', async (contentType, row, expected) => {
  h.explicit.mockResolvedValue({ handled: false }); h.message = row;
  await processInboundActions({ ...input, interactiveReplyId: null, contentType, contentText: 'Look', wasContactCreated: false, isFirstInboundMessage: false });
  expect(h.flow.mock.calls[0][0].message).toEqual({ ...expected, meta_message_id: 'wamid.tap' });
});

it('tells flows which template a button tap answers: a saved template message, or a broadcast send', async () => {
  h.explicit.mockResolvedValue({ handled: false });
  const tap = { ...input, interactiveReplyId: 'Track', contentType: 'interactive', contentText: 'Track', wasContactCreated: false, isFirstInboundMessage: false };
  h.message = { reply_to_message_id: '00000000-0000-4000-8000-000000000002', content_type: 'template', template_name: 'order_update' };
  await processInboundActions(tap);
  expect(h.flow.mock.calls[0][0].message).toMatchObject({ kind: 'interactive_reply', context_template: 'order_update' });

  h.flow.mockClear(); h.stages.clear();
  h.message = { reply_to_message_id: null };
  h.recipients = [{ id: 'r1', broadcasts: { template_name: 'spring_sale' } }];
  await processInboundActions({ ...tap, contextMetaId: 'wamid.broadcast' });
  expect(h.flow.mock.calls[0][0].message).toMatchObject({ context_template: 'spring_sale' });

  // An A/B campaign (v1.4-l): the template of this person's own version.
  h.flow.mockClear(); h.stages.clear();
  h.recipients = [{ id: 'r2', variant_id: 'vb', broadcasts: { template_name: 'spring_sale' } }];
  await processInboundActions({ ...tap, contextMetaId: 'wamid.broadcast' });
  expect(h.flow.mock.calls[0][0].message).toMatchObject({ context_template: 'version_of_r2' });

  h.flow.mockClear(); h.stages.clear();
  await processInboundActions(tap);
  expect(h.flow.mock.calls[0][0].message.context_template).toBeUndefined();
});

it('[audit-57] reads the replied message before the flow stage claims its checkpoint, so a DB blip retries', async () => {
  h.explicit.mockResolvedValue({ handled: false });
  const tap = { ...input, interactiveReplyId: 'Track', contentType: 'interactive', contentText: 'Track', wasContactCreated: false, isFirstInboundMessage: false };
  h.messageError = true;
  await expect(processInboundActions(tap)).rejects.toThrow('Inbound message lookup failed');
  // The flow stage was never entered, so no checkpoint can turn the failure into an uncertain dispatch.
  expect(h.stages.has('flow')).toBe(false);
  expect(h.flow).not.toHaveBeenCalled(); expect(h.automations).not.toHaveBeenCalled();
  // The job's retry runs the flow and every later stage.
  h.messageError = false; h.message = { reply_to_message_id: null };
  await processInboundActions(tap);
  expect(h.flow).toHaveBeenCalledOnce();
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
});

it('rejects a malformed context id in a queued job', async () => {
  await expect(processInboundActions({ ...input, contextMetaId: 42 as never })).rejects.toThrow('Invalid message actions contract');
});

it('applies the lifecycle after the bots and sends the away message once through its stage', async () => {
  h.explicit.mockResolvedValue({ handled: false }); h.automations.mockResolvedValue(false);
  const message = text('Are you open?');
  await processInboundActions(message); await processInboundActions(message);
  expect(h.lifecycle).toHaveBeenCalledWith({ accountId: id, conversationId: id, contactId: id, messageId: id, text: 'Are you open?' });
  expect(h.lifecycle.mock.invocationCallOrder[0]).toBeGreaterThan(h.ai.mock.invocationCallOrder[0]);
  expect(h.away).toHaveBeenCalledOnce();
  expect(h.away).toHaveBeenCalledWith({ accountId: id, userId: id, conversationId: id, contactId: id, messageId: id });
});
it.each([[{ botOwned: true, botReplied: false }], [{ botOwned: false, botReplied: true }]])('sends no away message when a bot answered: %o', async flags => {
  h.explicit.mockResolvedValue({ handled: false });
  h.lifecycle.mockResolvedValue({ state: 'bot', routedTo: null, ruleId: null, ...flags });
  await processInboundActions(text('Hello'));
  expect(h.away).not.toHaveBeenCalled();
});
it('leaves the away message to the AI burst job when the AI reply waits for more messages', async () => {
  h.explicit.mockResolvedValue({ handled: false });
  h.ai.mockResolvedValueOnce('deferred');
  h.lifecycle.mockResolvedValue({ state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null });
  await processInboundActions(text('Hello'));
  expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ waitForBurst: true }));
  expect(h.lifecycle).toHaveBeenCalledWith(expect.objectContaining({ messageId: id, aiTurn: 'deferred' }));
  expect(h.away).not.toHaveBeenCalled();
});
it('neither routes nor sends an away message to a blocked contact or a STOP keyword', async () => {
  await processInboundActions(text('STOP'));
  h.contact = { blocked_at: '2026-11-01T00:00:00Z' };
  await processInboundActions(text('Hello'));
  expect(h.lifecycle).not.toHaveBeenCalled(); expect(h.away).not.toHaveBeenCalled();
});

describe('click-to-WhatsApp ad referrals', () => {
  const adReferral = { id: '00000000-0000-4000-8000-0000000000ad', sourceId: '120211234567890', sourceType: 'ad' as 'ad' | 'post' | 'unknown', headline: 'Summer sale', sourceUrl: 'https://fb.me/x' };
  const fromAd = (patch: Partial<typeof adReferral> = {}) => ({ ...text('Hi'), isFirstInboundMessage: true, adReferral: { ...adReferral, ...patch } });

  it('still accepts jobs queued before the referral existed, and refuses a malformed one', async () => {
    await expect(processInboundActions(text('Hi'))).resolves.toBeUndefined();
    for (const bad of [{ id: 'not-a-uuid' }, { sourceId: 'act_1' }, { sourceType: 'story' }, { headline: 'x'.repeat(257) }, { sourceUrl: 7 }]) {
      await expect(processInboundActions(fromAd(bad as never))).rejects.toThrow('Invalid message actions contract');
    }
    await expect(processInboundActions({ ...text('Hi'), adReferral: null as never })).rejects.toThrow('Invalid message actions contract');
  });

  it('gives flows the referral (never the click id) and runs ad_click ahead of the first-message automations', async () => {
    h.explicit.mockResolvedValue({ handled: false });
    await processInboundActions(fromAd());
    expect(h.flow.mock.calls[0][0].message.referral).toEqual({ source_id: '120211234567890', source_type: 'ad', headline: 'Summer sale', source_url: 'https://fb.me/x' });
    expect(h.automations.mock.calls.map(call => call[0].triggerType)).toEqual(['ad_click', 'first_inbound_message', 'new_message_received', 'keyword_match']);
    expect(h.automations.mock.calls[0][0].context).toMatchObject({ ad_id: '120211234567890' });
    expect(h.automations.mock.calls[1][0].context).not.toHaveProperty('ad_id');
  });

  it('skips ad_click for a boosted post, and keeps it with the first-message triggers when a flow took the message', async () => {
    h.explicit.mockResolvedValue({ handled: false });
    await processInboundActions(fromAd({ sourceType: 'post' }));
    expect(h.automations.mock.calls.map(call => call[0].triggerType)).not.toContain('ad_click');
    vi.clearAllMocks(); h.stages.clear(); h.explicit.mockResolvedValue({ handled: false }); h.flow.mockResolvedValue({ consumed: true, outcome: 'started' }); h.lifecycle.mockResolvedValue({ state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null });
    await processInboundActions(fromAd({ id: '00000000-0000-4000-8000-0000000000ae' }));
    expect(h.automations.mock.calls.map(call => call[0].triggerType)).toEqual(['ad_click', 'first_inbound_message']);
  });
});

it('acts on an Instagram message for the contact that owns the conversation now, not the queued one', async () => {
  const moved = '00000000-0000-4000-8000-0000000000b2';
  h.conversation = { channel: 'instagram', contact_id: moved };
  await processInboundActions(text('Hello'));
  expect(h.flow).toHaveBeenCalledOnce();
  expect(h.flow.mock.calls[0][0]).toMatchObject({ contactId: moved, conversationId: id });
  expect(h.lifecycle).toHaveBeenCalledWith(expect.objectContaining({ contactId: moved }));
  // Instagram automations (Stage 1) run for the same current contact, on Instagram only.
  expect(h.automations).toHaveBeenCalled();
  for (const [call] of h.automations.mock.calls) expect(call).toMatchObject({ channel: 'instagram', contactId: moved, context: { conversation_id: id } });
});

it('lets a run parked at an Instagram menu take the reply instead of the Instagram triggers', async () => {
  h.conversation = { channel: 'instagram', contact_id: text('x').contactId };
  h.resume.mockResolvedValueOnce(true);
  await processInboundActions(text('Option A'));
  expect(h.resume).toHaveBeenCalledWith(expect.objectContaining({ channel: 'instagram', context: expect.objectContaining({ message_text: 'Option A' }) }));
  expect(h.automations).not.toHaveBeenCalled();
});

it('runs no Instagram automation when a flow took the message', async () => {
  h.conversation = { channel: 'instagram', contact_id: text('x').contactId };
  h.flow.mockResolvedValueOnce({ consumed: true, outcome: 'started' });
  await processInboundActions(text('Hi'));
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.automations).not.toHaveBeenCalled();
});

describe('WhatsApp consent settings (v1.1-h)', () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([undefined, '', 'TRUE'])('switch %j: never reads the settings, records STOP as today and sends nothing', async (value) => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', value);
    await processInboundActions(text('STOP'));
    expect(h.consentUpdates).toEqual([{ opted_out_at: expect.any(String), opt_out_source: 'keyword' }]);
    await processInboundActions({ ...input, interactiveReplyId: `bnx_resub:${id}` });
    expect(h.explicit).toHaveBeenCalledOnce();
    for (const fn of [h.waSettings, h.resolveConsent, h.recordConsent, h.replyConsent]) expect(fn).not.toHaveBeenCalled();
  });
  it('switch on: hands a STOP to the consent step, still ends the flows, and nothing automatic answers', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    const resolved = { keyword: 'opt_out', via: 'keyword', settings: {} };
    h.resolveConsent.mockResolvedValue(resolved);
    await processInboundActions(text('basta'));
    expect(h.recordConsent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ messageId: id }), resolved);
    expect(h.replyConsent).toHaveBeenCalledWith(expect.objectContaining({ messageId: id }), resolved, expect.any(Function));
    expect(h.consentUpdates).toEqual([]);
    expect(h.runUpdates).toEqual([expect.objectContaining({ status: 'cancelled', end_reason: 'contact_opted_out' })]);
    for (const fn of [h.explicit, h.flow, h.automations, h.ai, h.away]) expect(fn).not.toHaveBeenCalled();
    expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
  });
  it('switch on: an unclear confirmation holds back neither the ended flows nor the webhook', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    h.resolveConsent.mockResolvedValue({ keyword: 'opt_out', via: 'keyword', settings: {} });
    h.replyConsent.mockRejectedValueOnce(new Error('unclear'));
    await expect(processInboundActions(text('STOP'))).rejects.toThrow('unclear');
    expect(h.recordConsent).toHaveBeenCalledOnce();
    expect(h.runUpdates).toEqual([expect.objectContaining({ status: 'cancelled', end_reason: 'contact_opted_out' })]);
    expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
  });
  it('switch on: a START that a later STOP overtook gets no confirmation and no bot, only its webhook', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    h.resolveConsent.mockResolvedValue({ keyword: 'opt_in', via: 'keyword', settings: {} });
    h.recordConsent.mockResolvedValueOnce(false);
    await processInboundActions(text('START'));
    for (const fn of [h.replyConsent, h.explicit, h.flow, h.automations, h.ai, h.away]) expect(fn).not.toHaveBeenCalled();
    expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
  });
  it('switch on: an ordinary message takes the normal path', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    h.resolveConsent.mockResolvedValue({ keyword: null, via: null, settings: {} });
    h.explicit.mockResolvedValue({ handled: false });
    await processInboundActions(text('Hello'));
    expect(h.recordConsent).not.toHaveBeenCalled();
    expect(h.replyConsent).not.toHaveBeenCalled();
    expect(h.flow).toHaveBeenCalledOnce();
  });
});

describe('tracked chat links (v1.3-j)', () => {
  const tagId = '00000000-0000-4000-8000-0000000000aa';
  const hello = text('Hi (ref ABC2345)');
  beforeEach(() => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
    link.attribute.mockResolvedValue({ linkId: id, tagId, contactId: id });
    link.tag.mockResolvedValue({ added: true, dispatched: true });
    h.explicit.mockResolvedValue({ handled: false });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('never looks for a code while the switch is off', async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    await processInboundActions(hello);
    expect(link.attribute).not.toHaveBeenCalled();
    expect(h.stages.has('chat_link_tag')).toBe(false);
  });

  it('attributes a typed message before routing, and adds the tag once, after it', async () => {
    await processInboundActions(hello);
    await processInboundActions(hello);
    expect(link.attribute).toHaveBeenCalledWith({ accountId: id, conversationId: id, messageId: id, text: 'Hi (ref ABC2345)' });
    expect(link.attribute.mock.invocationCallOrder[0]).toBeLessThan(h.lifecycle.mock.invocationCallOrder[0]);
    expect(link.tag).toHaveBeenCalledOnce();
    expect(link.tag).toHaveBeenCalledWith(expect.objectContaining({ accountId: id, contactId: id, tagId, context: { conversation_id: id }, channel: 'whatsapp' }));
    expect(h.lifecycle.mock.invocationCallOrder[0]).toBeLessThan(link.tag.mock.invocationCallOrder[0]);
  });

  it('adds no tag for STOP, a blocked contact or a link without one, and ignores taps and media', async () => {
    await processInboundActions(text('STOP'));
    h.contact = { blocked_at: '2026-11-01T00:00:00Z' };
    await processInboundActions(hello);
    h.contact = { blocked_at: null };
    link.attribute.mockResolvedValue({ linkId: id, tagId: null, contactId: id });
    await processInboundActions(hello);
    expect(link.tag).not.toHaveBeenCalled();
    link.attribute.mockClear();
    await processInboundActions(input);
    await processInboundActions({ ...hello, contentType: 'image' });
    expect(link.attribute).not.toHaveBeenCalled();
  });

  it('tags the contact that owns the conversation now, and nobody when it is gone', async () => {
    const survivor = '00000000-0000-4000-8000-0000000000bb';
    link.attribute.mockResolvedValue({ linkId: id, tagId, contactId: survivor });
    await processInboundActions(hello);
    expect(link.tag).toHaveBeenCalledWith(expect.objectContaining({ contactId: survivor, tagId }));
    h.stages.clear(); link.tag.mockClear();
    link.attribute.mockResolvedValue({ linkId: id, tagId, contactId: null });
    await processInboundActions(hello);
    expect(link.tag).not.toHaveBeenCalled();
  });

  it('retries the tag after a failed write instead of calling it done', async () => {
    link.tag.mockRejectedValueOnce(new ContactTagWriteError('Could not verify'));
    await expect(processInboundActions(hello)).rejects.toBeInstanceOf(NotDispatchedError);
    expect(h.stages.has('chat_link_tag')).toBe(false);
    await processInboundActions(hello);
    expect(link.tag).toHaveBeenCalledTimes(2);
    expect(h.stages.get('chat_link_tag')).toEqual({ added: true, dispatched: true });
  });

  it('matches bots and STOP without the code, and keeps it in the webhook', async () => {
    await processInboundActions(hello);
    expect(h.flow).toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ text: 'Hi' }) }));
    expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.objectContaining({ content_text: 'Hi (ref ABC2345)' }));
    h.stages.clear(); h.flow.mockClear(); link.tag.mockClear();
    await processInboundActions(text('STOP (ref ABC2345)'));
    expect(h.flow).not.toHaveBeenCalled();
    expect(link.tag).not.toHaveBeenCalled();
    // An unknown code is the customer's own text.
    h.stages.clear(); link.attribute.mockResolvedValue(null);
    await processInboundActions(hello);
    expect(h.flow).toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ text: 'Hi (ref ABC2345)' }) }));
    // START from an opt-in poster still gets the link's tag.
    h.stages.clear(); link.attribute.mockResolvedValue({ linkId: id, tagId, contactId: id });
    await processInboundActions(text('START (ref ABC2345)'));
    expect(link.tag).toHaveBeenCalledOnce();
  });

  it('a failing lookup never holds back STOP: logged by name only, the code still stripped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    link.attribute.mockRejectedValue(new TypeError('secret detail (ref ABC2345)'));
    await processInboundActions(text('STOP (ref ABC2345)'));
    expect(h.consentUpdates).toEqual([{ opted_out_at: expect.any(String), opt_out_source: 'keyword' }]);
    expect(h.runUpdates).toEqual([expect.objectContaining({ end_reason: 'contact_opted_out' })]);
    expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
    expect(h.flow).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['[inbound-actions] chat_link_failed', { category: 'TypeError' }]]);
    h.stages.clear();
    await processInboundActions(hello);
    expect(h.flow).toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ text: 'Hi' }) }));
    expect(link.tag).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('records STOP before it looks for the link', async () => {
    link.attribute.mockImplementation(async () => { expect(h.consentUpdates).toHaveLength(1); return null; });
    await processInboundActions(text('STOP (ref ABC2345)'));
    expect(link.attribute).toHaveBeenCalledOnce();
  });

  it('STOP with a code that is not one of this workspace\'s links is still STOP; with the switch off it is plain text', async () => {
    link.attribute.mockResolvedValue(null);
    await processInboundActions(text('stop (ref XYZ2345)'));
    expect(h.consentUpdates).toEqual([{ opted_out_at: expect.any(String), opt_out_source: 'keyword' }]);
    expect(h.flow).not.toHaveBeenCalled();
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    h.stages.clear(); h.consentUpdates = [];
    await processInboundActions(text('stop (ref XYZ2345)'));
    expect(h.consentUpdates).toEqual([]);
    expect(h.flow).toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ text: 'stop (ref XYZ2345)' }) }));
  });

  it('goes on when the tag was deleted meanwhile', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    link.tag.mockRejectedValue(new ContactTagWriteError('Tag not found', 404));
    await processInboundActions(hello);
    expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.anything());
    expect(warn).toHaveBeenCalledWith('[inbound-actions] chat_link_tag_skipped', { accountId: id, contactId: id, tagId });
    warn.mockRestore();
  });

  it.each(['instagram', 'webchat'])('never matches a code on %s', async (channel) => {
    h.conversation = { channel, contact_id: id };
    await processInboundActions({ ...hello, metaMessageId: 'other' }).catch(() => undefined);
    expect(link.attribute).not.toHaveBeenCalled();
  });
});

describe('a tap on an AI message (v1.5-d)', () => {
  const tap = (interactiveReplyId: string) => ({ ...input, interactiveReplyId, contentText: 'Large', wasContactCreated: false, isFirstInboundMessage: false });
  beforeEach(() => { vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true'); h.explicit.mockResolvedValue({ handled: false }); h.automations.mockResolvedValue(false); });
  afterEach(() => vi.unstubAllEnvs());
  it("gives the AI's own button to the flows as text, keeps a waiting menu for the AI, then lets the AI answer once", async () => {
    await processInboundActions(tap('ai:b2')); await processInboundActions(tap('ai:b2'));
    expect(h.flow).toHaveBeenCalledWith(expect.objectContaining({ message: { kind: 'text', text: 'Large', meta_message_id: 'wamid.tap', tap: true } }));
    expect(h.resume.mock.calls[0][0]).toMatchObject({ reserveMenuTextForAi: true });
    expect(h.resume.mock.calls[0][0].context.interactive_reply_id).toBeUndefined();
    expect(h.ai).toHaveBeenCalledOnce();
  });
  it('a button of an allowed message still starts its flow; only an untaken tap goes to the AI', async () => {
    h.message = { reply_to_message_id: id, sender_type: 'bot', ai_generated: true };
    await processInboundActions(tap('order'));
    expect(h.flow.mock.calls[0][0].message).toMatchObject({ kind: 'interactive_reply', reply_id: 'order' });
    expect(h.ai).toHaveBeenCalledOnce();
    h.stages.clear(); h.ai.mockClear(); h.flow.mockResolvedValue({ consumed: true });
    await processInboundActions(tap('order'));
    expect(h.ai).not.toHaveBeenCalled();
  });
  it("a flow's buttons, a workflow button and the switch off stay as they were", async () => {
    h.message = { reply_to_message_id: id, sender_type: 'bot', ai_generated: false };
    await processInboundActions(tap('order')); h.stages.clear();
    await processInboundActions(tap('qr_token')); h.stages.clear();
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', '');
    h.message = { reply_to_message_id: id, sender_type: 'bot', ai_generated: true };
    await processInboundActions(tap('ai:b1'));
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.resume.mock.calls.map((c) => [c[0].reserveMenuTextForAi, c[0].context.interactive_reply_id])).toEqual([[false, 'order'], [false, 'qr_token'], [false, 'ai:b1']]);
  });
});

it("runs only the new contact, first message and ad automations for a card that is a customer's first message (A02)", async () => {
  h.automations.mockResolvedValue(false);
  const adReferral = { id, sourceType: 'ad' as const, sourceId: '1201', headline: null, sourceUrl: null };
  const card = { ...input, interactiveReplyId: null, contentText: null, contactCard: true as const };
  await processInboundActions({ ...card, adReferral });
  expect(h.automations.mock.calls.map((call) => [call[0].triggerType, call[0].context.message_text])).toEqual([['ad_click', ''], ['first_inbound_message', ''], ['new_contact_created', '']]);
  expect(h.automations.mock.calls[0][0].context.ad_id).toBe('1201');
  for (const started of [h.explicit, h.flow, h.resume, h.ai, h.mediaSkip, h.away]) expect(started).not.toHaveBeenCalled();
  expect(h.consentUpdates).toEqual([]);
  // A retried job repeats none of them; a blocked contact starts none.
  await processInboundActions({ ...card, adReferral });
  expect(h.automations).toHaveBeenCalledTimes(3);
  h.stages.clear(); h.automations.mockClear();
  h.contact = { blocked_at: '2026-12-01T00:00:00Z' };
  await processInboundActions(card);
  expect(h.automations).not.toHaveBeenCalled();
});

it('gives a later contact card to the team only: no keyword, flow, automation, AI or away message (A02)', async () => {
  await processInboundActions({ ...input, interactiveReplyId: null, contentText: null, contactCard: true, adReferral: undefined, wasContactCreated: false, isFirstInboundMessage: false });
  for (const started of [h.explicit, h.flow, h.resume, h.automations, h.ai, h.mediaSkip, h.away]) expect(started).not.toHaveBeenCalled();
  expect(h.consentUpdates).toEqual([]);
  expect(h.lifecycle).toHaveBeenCalledTimes(1);
  expect(h.alerts).toHaveBeenCalledTimes(1);
  expect(h.webhook).toHaveBeenCalledWith(expect.anything(), id, 'message.received', expect.objectContaining({ content_type: 'interactive', content_text: null }));
  await expect(processInboundActions({ ...input, contactCard: 'yes' as never })).rejects.toThrow('Invalid message actions contract');
});
