// Instagram Phase 2 (G5): story replies. A typed reply to a story reaches the
// AI like text (and the staff-routing and labelling steps after it); an
// emoji-only reaction to a story and a share are recorded as unreadable and
// never answered. Same harness as inbound-actions.instagram.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  flow: vi.fn(), resume: vi.fn(), automations: vi.fn(), ai: vi.fn(), mediaSkip: vi.fn(), lifecycle: vi.fn(), away: vi.fn(), webhook: vi.fn(),
  routeStaff: vi.fn(), autoLabel: vi.fn(),
  stages: new Map<string, unknown>(),
  contact: { blocked_at: null as string | null, instagram_opted_out_at: null as string | null },
  consent: [] as Record<string, unknown>[],
  igConsent: vi.fn(),
  flowSend: vi.fn(),
  startFlow: vi.fn(),
  settings: null as null | Record<string, unknown>,
  instagramPlan: true,
}));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b: Record<string, unknown> = {};
  Object.assign(b, {
    select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: [], error: null }),
    update: (row: Record<string, unknown>) => { h.consent.push(row); return b; },
    maybeSingle: async () => ({ data: table === 'conversations' ? { channel: 'instagram', contact_id: ID } : table === 'messages' ? null : h.contact, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }),
  });
  return b;
} }) }));
// Stage 5: Instagram consent is per channel (src/lib/contacts/channel-consent.ts; SQL in
// channel-consent.integration.test.ts). The workspace has no own keywords here.
vi.mock('@/lib/contacts/channel-consent', async (original) => {
  const actual = await original<typeof import('@/lib/contacts/channel-consent')>();
  return { ...actual, applyInstagramConsent: h.igConsent,
    workerConsentSettings: async () => ({ ...actual.DEFAULT_CONSENT_SETTINGS, ...(h.settings ?? {}) }) };
});
vi.mock('@/lib/flows/channel-send', () => ({ flowSend: h.flowSend }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('./quick-reply-actions', () => ({ dispatchQuickReplyAction: vi.fn() }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: h.resume, runAutomationsForTrigger: h.automations }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flow, startFlowById: h.startFlow }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: h.mediaSkip }));
vi.mock('@/lib/ai/route-to-staff', () => ({ routeSensitiveInbound: h.routeStaff }));
vi.mock('@/lib/ai/auto-label', () => ({ enqueueAutoLabelForInbound: h.autoLabel }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.lifecycle }));
vi.mock('@/lib/billing/feature-gate', () => ({ planIncludes: async (_account: string, feature: string) => feature !== 'instagram' || h.instagramPlan }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.away }));
vi.mock('@/lib/appointments/inbound', () => ({ handleBookingCode: vi.fn() }));
vi.mock('./ingest', () => ({ runInboundStage: async (_account: string, _message: string, stage: string, action: () => Promise<unknown>) => {
  h.calls.push(stage);
  if (h.stages.has(stage)) return h.stages.get(stage);
  const result = await action(); h.stages.set(stage, result); return result;
} }));

import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';

const ID = '00000000-0000-4000-8000-000000000001';
const SECRET_TEXT = 'my card is 4111 1111';
const message = (overrides: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({
  kind: 'message', accountId: ID, conversationId: ID, contactId: ID, userId: ID, messageId: ID, metaMessageId: 'mid.in-1',
  interactiveReplyId: null, contentType: 'text', contentText: SECRET_TEXT,
  wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.calls = [];
  h.stages.clear();
  h.contact = { blocked_at: null, instagram_opted_out_at: null };
  h.settings = null;
  h.instagramPlan = true;
  h.flowSend.mockResolvedValue({ whatsapp_message_id: 'mid.out' });
  h.startFlow.mockResolvedValue({ outcome: 'started' });
  h.consent = [];
  h.flow.mockResolvedValue({ consumed: false });
  h.resume.mockResolvedValue(false);
  h.automations.mockResolvedValue(false);
  h.lifecycle.mockResolvedValue({ state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null });
  h.away.mockResolvedValue('off');
});

describe('Instagram story replies and the AI', () => {
  it('answers a typed reply to a story like text', async () => {
    await processInboundActions(message({ contentType: 'story_reply', contentText: 'Is this still in stock?' }));
    expect(h.ai).toHaveBeenCalledTimes(1);
    expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ inboundMessageId: 'mid.in-1', inboundRowId: ID, routingChecked: true }));
    expect(h.mediaSkip).not.toHaveBeenCalled();
    expect(h.routeStaff).toHaveBeenCalledTimes(1);
  });

  it('records an emoji reaction to a story as unreadable and never answers it', async () => {
    await processInboundActions(message({ contentType: 'story_reply', contentText: '\u{1F60D}' }));
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.mediaSkip).toHaveBeenCalledTimes(1);
    expect(h.routeStaff).not.toHaveBeenCalled();
  });

  it('records a share or story mention as unreadable and never answers it, even with a caption', async () => {
    await processInboundActions(message({ contentType: 'share', contentText: 'look at this' }));
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.mediaSkip).toHaveBeenCalledTimes(1);
  });

  it('keeps the AI quiet on a story reply an automation answered', async () => {
    h.automations.mockResolvedValue(true);
    await processInboundActions(message({ contentType: 'story_reply', contentText: 'price?' }));
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.mediaSkip).not.toHaveBeenCalled();
  });

  it('replays a story reply job without a second AI reply', async () => {
    await processInboundActions(message({ contentType: 'story_reply', contentText: 'price?' }));
    await processInboundActions(message({ contentType: 'story_reply', contentText: 'price?' }));
    expect(h.ai).toHaveBeenCalledTimes(1);
  });
});
