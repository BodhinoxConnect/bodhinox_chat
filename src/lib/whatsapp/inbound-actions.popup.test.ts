// v2.2-f: "... CODE <8 characters>" in processInboundActions: what the claim silences, what still runs, and that nothing is
// parsed while the switch is off. The claim itself: src/lib/webchat/popups.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  flow: vi.fn(), automations: vi.fn(), ai: vi.fn(), away: vi.fn(), lifecycle: vi.fn(), webhook: vi.fn(), popup: vi.fn(), cart: vi.fn(), alert: vi.fn(), review: vi.fn(),
  stages: [] as string[], contact: { blocked_at: null as string | null },
}));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b = { select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: [], error: null }),
    update: () => b, maybeSingle: async () => ({ data: table === 'messages' ? null : h.contact, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }) };
  return b;
} }) }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('./quick-reply-actions', () => ({ dispatchQuickReplyAction: async () => ({ handled: false }) }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: h.automations }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flow }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: vi.fn() }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('./ingest', () => ({ runInboundStage: async (_a: string, _m: string, stage: string, action: () => Promise<unknown>) => {
  h.stages.push(stage);
  return action();
} }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, op: (tx: unknown) => unknown) => op({ $queryRaw: async () => [] }) }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.lifecycle }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.away }));
vi.mock('@/lib/webchat/popup-claim', () => ({ handlePopupCode: h.popup }));
vi.mock('@/lib/commerce/public-shop', async (original) => ({ ...(await original<object>()), handleShopCartCode: h.cart }));
vi.mock('@/lib/commerce/stock-alert-jobs', async (original) => ({ ...(await original<object>()), handleStockAlertCode: h.alert }));
vi.mock('@/lib/commerce/review-jobs', async (original) => ({ ...(await original<object>()), handleReviewText: h.review }));

import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';

const id = '00000000-0000-4000-8000-000000000001';
const NUMBER = '00000000-0000-4000-8000-000000000002';
const message = (contentText: string, over: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({ kind: 'message', accountId: id, conversationId: id,
  contactId: id, userId: id, messageId: id, metaMessageId: 'wamid.popup', interactiveReplyId: null, contentType: 'text', contentText, whatsappConfigId: NUMBER,
  wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false, ...over });
const TEXT = 'Hi! I would like your offers. CODE ABCD2345';
const triggers = () => h.automations.mock.calls.map((call) => call[0].triggerType);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('WEBCHAT_POPUPS_ENABLED', 'true');
  h.stages = [];
  h.contact = { blocked_at: null };
  h.flow.mockResolvedValue({ consumed: false });
  h.automations.mockResolvedValue(false);
  h.away.mockResolvedValue('off');
  h.lifecycle.mockResolvedValue({ state: 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null });
  h.popup.mockResolvedValue({ handled: false, outcome: 'code_unknown' });
  h.cart.mockResolvedValue({ handled: true });
  h.alert.mockResolvedValue({ handled: true });
  h.review.mockResolvedValue({ handled: false });
});
afterEach(() => vi.unstubAllEnvs());

describe('a claimed code', () => {
  beforeEach(() => {
    h.popup.mockImplementation(async (_input, runSend) => { await runSend(async () => undefined); return { handled: true, outcome: 'claimed' }; });
  });

  it('is claimed for the sender, on the number it came in on, with the send in its own checkpoint', async () => {
    await processInboundActions(message(TEXT));
    expect(h.popup).toHaveBeenCalledWith({ accountId: id, contactId: id, conversationId: id, messageId: id, whatsappConfigId: NUMBER, code: 'ABCD2345' }, expect.any(Function));
    expect(h.stages.filter((stage) => stage === 'web_popup_reply')).toHaveLength(1);
  });

  it('keeps flows, keyword automations, the AI and the away message silent; the lifecycle and the webhook still run', async () => {
    await processInboundActions(message(TEXT));
    expect(h.flow).not.toHaveBeenCalled();
    expect(h.review).not.toHaveBeenCalled();
    expect(triggers()).not.toContain('keyword_match');
    expect(h.ai).not.toHaveBeenCalled();
    expect(h.away).not.toHaveBeenCalled();
    expect(h.lifecycle).toHaveBeenCalledTimes(1);
    expect(h.webhook.mock.calls.map((call) => call[2])).toContain('message.received');
  });
});

it('an unknown or second code is ordinary text: the bots run as before', async () => {
  await processInboundActions(message(TEXT));
  expect(h.popup).toHaveBeenCalledTimes(1);
  expect(h.review).toHaveBeenCalledTimes(1);
  expect(h.flow).toHaveBeenCalledTimes(1);
  expect(triggers()).toContain('keyword_match');
  expect(h.stages).not.toContain('web_popup_reply');
});

it("a code already used is never taken for the words of a product review", async () => {
  h.popup.mockResolvedValue({ handled: false, outcome: 'duplicate' });
  await processInboundActions(message(TEXT));
  expect(h.review).not.toHaveBeenCalled();
  expect(h.flow).toHaveBeenCalledTimes(1);
});

it.each(['WEBCHAT_ENABLED', 'WEBCHAT_POPUPS_ENABLED'])('never looks for a code while %s is off', async (name) => {
  vi.stubEnv(name, '');
  await processInboundActions(message(TEXT));
  expect(h.popup).not.toHaveBeenCalled();
  expect(h.flow).toHaveBeenCalledTimes(1);
});

it.each([
  ['a message without a code', message('Hello')], ['a button tap', message(TEXT, { contentType: 'interactive', interactiveReplyId: 'x' })],
  ['a picture caption', message(TEXT, { contentType: 'image' })], ['STOP', message('STOP')], ['START', message('START')],
])('never reaches the claim for %s', async (_name, input) => {
  await processInboundActions(input);
  expect(h.popup).not.toHaveBeenCalled();
});

it('never reaches the claim for a blocked contact', async () => {
  h.contact = { blocked_at: '2026-11-01T00:00:00Z' };
  await processInboundActions(message(TEXT));
  expect(h.popup).not.toHaveBeenCalled();
});

it.each([['ORDER', h.cart], ['NOTIFY', h.alert]] as const)('a shop %s code wins', async (word, handler) => {
  await processInboundActions(message(`CODE ABCD2345 ${word} ABC234`));
  expect(handler).toHaveBeenCalledTimes(1);
  expect(h.popup).not.toHaveBeenCalled();
});
