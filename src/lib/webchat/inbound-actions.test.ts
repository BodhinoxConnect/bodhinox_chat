// v1.2-w2: a website chat inbound runs only the conversation.created webhook, lifecycle and routing
// (unless the contact is blocked) and the message.received webhook, both webhooks for 'webchat'
// endpoints only. Flows, automations, AI, the away message and campaign reply credit never run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  flow: vi.fn(), resume: vi.fn(), automations: vi.fn(), ai: vi.fn(), mediaSkip: vi.fn(), lifecycle: vi.fn(), alerts: vi.fn(), away: vi.fn(), webhook: vi.fn(),
  routeStaff: vi.fn(), autoLabel: vi.fn(), assess: vi.fn(), startFlow: vi.fn(), flowSend: vi.fn(), updates: [] as unknown[],
  contact: { blocked_at: null as string | null },
  conversation: { channel: 'webchat' } as Record<string, unknown> | null,
  /** left-e: the newest team or bot message before the visitor's. */
  last: [] as unknown[],
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()),
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => h.last, $executeRaw: async () => 0 }) }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b: Record<string, unknown> = {};
  Object.assign(b, {
    select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: [], error: null }),
    update: (row: unknown) => { h.updates.push([table, row]); return b; },
    maybeSingle: async () => ({ data: table === 'conversations' ? (h.conversation && { ...h.conversation, contact_id: CONTACT }) : table === 'contacts' ? h.contact : null, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }),
  });
  return b;
} }) }));
vi.mock('@/lib/flows/channel-send', () => ({ flowSend: h.flowSend }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('@/lib/whatsapp/quick-reply-actions', () => ({ dispatchQuickReplyAction: vi.fn() }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: h.resume, runAutomationsForTrigger: h.automations }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flow, startFlowById: h.startFlow }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: h.mediaSkip }));
vi.mock('@/lib/ai/route-to-staff', () => ({ routeSensitiveInbound: h.routeStaff }));
vi.mock('@/lib/ai/auto-label', () => ({ enqueueAutoLabelForInbound: h.autoLabel }));
vi.mock('@/lib/ai/assess/enqueue', () => ({ enqueueAssessmentForInbound: h.assess }));
vi.mock('@/lib/ai/gate', () => ({ aiDeploymentEnabled: () => true }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.lifecycle }));
vi.mock('@/lib/notifications/emit', () => ({ notifyInboundAlerts: h.alerts }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.away }));
vi.mock('@/lib/billing/feature-gate', () => ({ planIncludes: async () => true }));
vi.mock('@/lib/whatsapp/ingest', () => ({ runInboundStage: async (_a: string, _m: string, stage: string, action: () => Promise<unknown>) => {
  h.calls.push(stage);
  return action();
} }));

import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';

const ID = '00000000-0000-4000-8000-000000000001';
const CONTACT = '00000000-0000-4000-8000-000000000002';
const message = (overrides: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({
  kind: 'message', accountId: ID, conversationId: ID, contactId: ID, userId: ID, messageId: ID,
  metaMessageId: 'wc_0f0f0f0f-0000-4000-8000-000000000001', interactiveReplyId: null, contentType: 'text', contentText: 'STOP',
  wasContactCreated: true, wasConversationCreated: true, isFirstInboundMessage: true, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.calls = [];
  h.updates = [];
  h.contact = { blocked_at: null };
  h.conversation = { channel: 'webchat' };
  h.last = [];
  h.lifecycle.mockResolvedValue({ state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null });
});

describe('[SEC-01] website chat inbound pipeline', () => {
  it('a wc_ message whose conversation was deleted runs nothing (never the WhatsApp path)', async () => {
    h.conversation = null;
    await processInboundActions(message());
    expect(h.calls).toEqual([]);
    for (const fn of [h.webhook, h.lifecycle, h.flow, h.automations, h.resume, h.ai, h.mediaSkip, h.away, h.assess, h.routeStaff, h.autoLabel, h.startFlow, h.flowSend])
      expect(fn).not.toHaveBeenCalled();
  });

  it('runs lifecycle and the two webchat webhooks only, for the conversation\'s current contact', async () => {
    await processInboundActions(message());
    expect(h.calls).toEqual(['conversation_webhook', 'message_webhook']);
    expect(h.lifecycle).toHaveBeenCalledWith({ accountId: ID, conversationId: ID, contactId: CONTACT, messageId: ID, text: 'STOP' });
    // v1.1-l: the opted-in team hears once (STOP is just text here).
    expect(h.alerts.mock.calls).toEqual([[{ accountId: ID, conversationId: ID, contactId: CONTACT, messageId: ID, isFirstInboundMessage: true }]]);
    expect(h.webhook.mock.calls.map((call) => [call[2], call[3], call[4]])).toEqual([
      ['conversation.created', { conversation_id: ID, contact_id: CONTACT, channel: 'webchat' }, { channel: 'webchat' }],
      ['message.received', { conversation_id: ID, contact_id: CONTACT, channel: 'webchat', webchat_message_id: ID,
        content_type: 'text', content_text: 'STOP' }, { channel: 'webchat' }],
    ]);
    for (const fn of [h.flow, h.automations, h.resume, h.ai, h.mediaSkip, h.away, h.assess, h.routeStaff, h.autoLabel, h.startFlow, h.flowSend])
      expect(fn).not.toHaveBeenCalled();
    // No campaign reply credit and no consent keyword handling (STOP is just text here).
    expect(h.updates).toEqual([]);
  });

  it('skips lifecycle for a blocked contact but still sends message.received', async () => {
    h.contact = { blocked_at: '2027-01-01T00:00:00Z' };
    await processInboundActions(message({ wasConversationCreated: false }));
    expect(h.lifecycle).not.toHaveBeenCalled();
    expect(h.alerts).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['message_webhook']);
  });
});

describe('[v1.5-i] website chat AI', () => {
  const on = () => { vi.stubEnv('WEBCHAT_ENABLED', 'true'); vi.stubEnv('WEBCHAT_AI_ENABLED', 'true'); };
  beforeEach(() => { vi.unstubAllEnvs(); });

  it('runs the AI reply once for a visitor text, with the conversation\'s contact and the stored message id', async () => {
    on();
    await processInboundActions(message({ contentText: 'Do you ship to Pune?' }));
    expect(h.calls).toContain('ai_reply');
    expect(h.ai).toHaveBeenCalledTimes(1);
    expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({
      accountId: ID, conversationId: ID, contactId: CONTACT, inboundMessageId: 'wc_0f0f0f0f-0000-4000-8000-000000000001', inboundRowId: ID,
    }));
    for (const fn of [h.flow, h.automations, h.resume, h.away, h.assess, h.routeStaff, h.autoLabel, h.startFlow, h.flowSend])
      expect(fn).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('tells the lifecycle when the AI answers later, so the contact\'s owner does not take the chat before it (A03 233)', async () => {
    on();
    h.ai.mockResolvedValueOnce('deferred');
    await processInboundActions(message({ contentText: 'Do you ship to Pune?' }));
    expect(h.lifecycle).toHaveBeenLastCalledWith(expect.objectContaining({ aiTurn: 'deferred' }));
    vi.unstubAllEnvs();
  });

  it('records a photo or PDF as unreadable instead of asking the AI', async () => {
    on();
    await processInboundActions(message({ contentType: 'image', contentText: null }));
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.mediaSkip).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it('never asks the AI for a blocked visitor, an empty text, or with the switch off', async () => {
    on();
    h.contact = { blocked_at: '2027-01-01T00:00:00Z' };
    await processInboundActions(message());
    h.contact = { blocked_at: null };
    await processInboundActions(message({ contentText: '   ' }));
    vi.unstubAllEnvs();
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    await processInboundActions(message());
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.mediaSkip).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('ai_reply');
    vi.unstubAllEnvs();
  });
});

describe('[left-e] website chat flows', () => {
  const on = (ai = true) => { vi.stubEnv('WEBCHAT_ENABLED', 'true'); vi.stubEnv('WEBCHAT_FLOWS_ENABLED', 'true'); if (ai) vi.stubEnv('WEBCHAT_AI_ENABLED', 'true'); };
  beforeEach(() => { vi.unstubAllEnvs(); h.flow.mockResolvedValue({ consumed: false, outcome: 'no_match' }); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const seen = () => h.flow.mock.calls[0][0].message;

  it('off: no flow is asked and the AI answers as before', async () => {
    on(); vi.stubEnv('WEBCHAT_FLOWS_ENABLED', '');
    await processInboundActions(message({ contentText: 'Hi' }));
    expect(h.flow).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('flow');
    expect(h.ai).toHaveBeenCalledTimes(1);
  });

  it('a flow that took the message is the only answer; one that did not leaves it to the AI', async () => {
    on();
    h.flow.mockResolvedValue({ consumed: true, outcome: 'started' });
    await processInboundActions(message({ contentText: 'Hi' }));
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('ai_reply');
    h.flow.mockResolvedValue({ consumed: false, outcome: 'no_match' });
    await processInboundActions(message({ contentText: 'Hi' }));
    expect(h.ai).toHaveBeenCalledTimes(1);
    expect(h.calls.indexOf('flow')).toBeLessThan(h.calls.indexOf('ai_reply'));
    // Still no WhatsApp-only stage.
    for (const fn of [h.automations, h.resume, h.away, h.routeStaff, h.startFlow]) expect(fn).not.toHaveBeenCalled();
  });

  it('a menu that hands the question to the AI gets one AI turn, which must hand over when it cannot answer', async () => {
    h.flow.mockResolvedValue({ consumed: true, outcome: 'ai_fallback' });
    // With the AI switched off too: that turn passes the chat to a person.
    for (const ai of [true, false]) {
      vi.unstubAllEnvs(); on(ai); h.ai.mockClear();
      await processInboundActions(message({ contentText: 'Do you ship?' }));
      expect(h.ai).toHaveBeenCalledTimes(1);
      expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ requireHandoffOnUnavailable: true }));
    }
  });

  it('a replay without a stored flow decision never adds an AI answer', async () => {
    on();
    h.flow.mockResolvedValue(null);
    await processInboundActions(message({ contentText: 'Hi' }));
    expect(h.ai).not.toHaveBeenCalled();
  });

  it('a blocked visitor starts no flow', async () => {
    on();
    h.contact = { blocked_at: '2027-01-01T00:00:00Z' };
    await processInboundActions(message());
    expect(h.flow).not.toHaveBeenCalled();
  });

  it('reads a tapped chip as the button our own row stored; anything else stays text', async () => {
    on(false);
    const row = { sender_type: 'bot', interactive_payload: { wc: { chips: true, flow: true }, buttons: [{ id: 'b_sales', title: 'Sales' }, { id: 'b_help', title: 'Help' }] } };
    const said = async (text: string, last: unknown[]) => { h.flow.mockClear(); h.last = last; await processInboundActions(message({ contentText: text })); return seen(); };
    expect(await said(' help ', [row])).toMatchObject({ kind: 'interactive_reply', reply_id: 'b_help' });
    expect(await said('b_help', [row])).toMatchObject({ kind: 'text', text: 'b_help' });
    // A team reply came after the buttons, or the chips are the AI's suggestions, not a flow's.
    expect(await said('Help', [{ sender_type: 'agent', interactive_payload: null }])).toMatchObject({ kind: 'text' });
    expect(await said('Help', [{ ...row, interactive_payload: { ...row.interactive_payload, wc: { chips: true } } }])).toMatchObject({ kind: 'text' });
    expect(await said('Help', [])).toMatchObject({ kind: 'text' });
  });
});
