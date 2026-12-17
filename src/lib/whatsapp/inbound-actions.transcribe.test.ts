// v1.5-a: a customer's voice note queues its transcript in its own stage, and nothing else does. Instagram: inbound-actions.instagram.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ assess: vi.fn(), webhook: vi.fn(), ai: vi.fn(), route: vi.fn(), label: vi.fn(), transcribe: vi.fn(), stages: [] as string[], completed: new Map<string, unknown>(),
  contact: { blocked_at: null as string | null } }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b = { select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: [], error: null }),
    update: () => b, maybeSingle: async () => ({ data: table === 'contacts' ? h.contact : null, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }) }; return b;
} }) }));
vi.mock('@/lib/commerce/review-jobs', () => ({ handleReviewRating: async () => ({ handled: false }), handleReviewText: async () => ({ handled: false }) }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('./quick-reply-actions', () => ({ dispatchQuickReplyAction: async () => ({ handled: false }) }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: async () => false }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: async () => ({ consumed: false }) }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: async () => ({ botOwned: false, botReplied: true }) }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: async () => 'skipped' }));
vi.mock('@/lib/contacts/consent', async (original) => ({ ...(await original<typeof import('@/lib/contacts/consent')>()), applyConsentKeyword: async () => {} }));
vi.mock('@/lib/ai/transcribe/enqueue', () => ({ enqueueTranscriptionForInbound: h.transcribe }));
vi.mock('@/lib/ai/assess/enqueue', () => ({ enqueueAssessmentForInbound: h.assess }));
vi.mock('@/lib/ai/route-to-staff', () => ({ routeSensitiveInbound: h.route }));
vi.mock('@/lib/ai/auto-label', () => ({ enqueueAutoLabelForInbound: h.label }));
vi.mock('./ingest', () => ({ runInboundStage: async (_account: string, _message: string, stage: string, action: () => Promise<unknown>) => {
  h.stages.push(stage);
  if (h.completed.has(stage)) return h.completed.get(stage);
  const result = await action(); h.completed.set(stage, result); return result;
} }));
import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';

const id = '00000000-0000-4000-8000-000000000001';
const conv = '00000000-0000-4000-8000-000000000002';
const text = (contentText: string, over: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({
  kind: 'message', accountId: id, conversationId: conv, contactId: id, userId: id, messageId: id, metaMessageId: 'wamid.1',
  interactiveReplyId: null, contentType: 'text', contentText, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false, ...over,
} as MessageActionsPayload);

beforeEach(() => { delete process.env.AI_ENABLED; h.stages = []; h.transcribe.mockReset().mockResolvedValue(true); h.completed.clear(); h.contact = { blocked_at: null }; h.assess.mockReset().mockResolvedValue(true);
  h.route.mockReset().mockResolvedValue(false); h.label.mockReset().mockResolvedValue(true); });
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

const voice = (over: Partial<MessageActionsPayload> = {}) => text('', { contentType: 'audio', contentText: null, ...over });
beforeEach(() => { vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', 'true'); });

it('queues a voice note once, after the message webhook, on a replay too', async () => {
  await processInboundActions(voice());
  await processInboundActions(voice());
  expect(h.transcribe).toHaveBeenCalledExactlyOnceWith(id, id);
  expect(h.stages.indexOf('ai_transcribe')).toBeGreaterThan(h.stages.indexOf('message_webhook'));
});

it.each([['', ''], ['1', ''], ['true', 'false']])('has no stage with VOICE_TRANSCRIPTS_ENABLED=%j and AI_ENABLED=%j', async (transcripts, ai) => {
  vi.stubEnv('VOICE_TRANSCRIPTS_ENABLED', transcripts);
  vi.stubEnv('AI_ENABLED', ai);
  await processInboundActions(voice());
  expect(h.stages).not.toContain('ai_transcribe');
});

it.each([['text', text('hello')], ['an image', text('look', { contentType: 'image' })], ['a STOP keyword', text('STOP')]])('skips %s', async (_name, payload) => {
  await processInboundActions(payload);
  expect(h.stages).not.toContain('ai_transcribe');
});

it('skips a blocked contact and a chat in Spam', async () => {
  vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
  await processInboundActions(voice({ spam: true }));
  h.contact = { blocked_at: '2026-01-01T00:00:00Z' };
  await processInboundActions(voice({ messageId: conv }));
  expect(h.stages).not.toContain('ai_transcribe');
});
