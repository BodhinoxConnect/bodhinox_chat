// v1.5-a: a customer's voice note queues its transcript in its own stage, and nothing else does. Instagram: inbound-actions.instagram.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ assess: vi.fn(), webhook: vi.fn(), ai: vi.fn(), route: vi.fn(), label: vi.fn(), transcribe: vi.fn(), followUp: vi.fn(), flow: vi.fn(), automations: vi.fn(), unreadable: vi.fn(), lifecycle: vi.fn(), away: vi.fn(), stages: [] as string[], completed: new Map<string, unknown>(),
  contact: { blocked_at: null as string | null } }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b = { select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, limit: async () => ({ data: [], error: null }),
    update: () => b, maybeSingle: async () => ({ data: table === 'contacts' ? h.contact : null, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }) }; return b;
} }) }));
vi.mock('@/lib/commerce/review-jobs', () => ({ handleReviewRating: async () => ({ handled: false }), handleReviewText: async () => ({ handled: false }) }));
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('./quick-reply-actions', () => ({ dispatchQuickReplyAction: async () => ({ handled: false }) }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: h.automations }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flow }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai, recordUnreadableInbound: h.unreadable }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: h.lifecycle }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: h.away }));
vi.mock('@/lib/contacts/consent', async (original) => ({ ...(await original<typeof import('@/lib/contacts/consent')>()), applyConsentKeyword: async () => {} }));
vi.mock('@/lib/ai/transcribe/enqueue', () => ({ enqueueTranscriptionForInbound: h.transcribe, enqueueVoiceFollowUp: h.followUp }));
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
  interactiveReplyId: null, whatsappConfigId: id, contentType: 'text', contentText, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false, ...over,
} as MessageActionsPayload);

beforeEach(() => { delete process.env.AI_ENABLED; h.stages = []; h.transcribe.mockReset().mockResolvedValue(true); h.completed.clear(); h.contact = { blocked_at: null }; h.assess.mockReset().mockResolvedValue(true);
  h.route.mockReset().mockResolvedValue(false); h.label.mockReset().mockResolvedValue(true);
  h.followUp.mockReset().mockResolvedValue(true); h.flow.mockReset().mockResolvedValue({ consumed: false }); h.automations.mockReset().mockResolvedValue(false);
  h.lifecycle.mockReset().mockResolvedValue({ botOwned: false, botReplied: false }); h.away.mockReset().mockResolvedValue('skipped'); });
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

describe('bots answer voice notes (v1.5-b)', () => {
  beforeEach(() => { vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true'); });

  it('hands an unanswered voice note to its follow-up once, which also routes it and sends the away message', async () => {
    await processInboundActions(voice());
    await processInboundActions(voice());
    expect(h.followUp).toHaveBeenCalledExactlyOnceWith({ accountId: id, conversationId: conv, messageId: id, inboundMessageId: 'wamid.1', configOwnerUserId: id, requireHandoffOnUnavailable: false });
    expect(h.lifecycle).toHaveBeenLastCalledWith(expect.objectContaining({ aiTurn: 'transcribing' }));
    expect(h.stages).not.toContain('ai_media_skip');
    expect(h.away).not.toHaveBeenCalled();
  });

  it('queues nothing when a flow or an any-message automation took the audio', async () => {
    h.flow.mockResolvedValueOnce({ consumed: true });
    await processInboundActions(voice());
    h.completed.clear();
    h.automations.mockImplementation(async ({ triggerType }: { triggerType: string }) => triggerType === 'new_message_received');
    await processInboundActions(voice());
    expect(h.followUp).not.toHaveBeenCalled();
  });

  it('is an unreadable message as before when nothing was queued', async () => {
    h.followUp.mockResolvedValue(false);
    await processInboundActions(voice());
    expect(h.unreadable).toHaveBeenCalledOnce();
    expect(h.lifecycle.mock.calls[0][0]).not.toHaveProperty('aiTurn');
    expect(h.away).toHaveBeenCalledOnce();
  });

  it.each([['text', text('hello')], ['an image', text('', { contentType: 'image' })]])('leaves %s alone', async (_name, payload) => {
    await processInboundActions(payload);
    expect(h.stages).not.toContain('voice_followup');
  });

  it('has exactly the stages of before while the switch is off', async () => {
    vi.stubEnv('AI_VOICE_REPLIES_ENABLED', '');
    await processInboundActions(voice());
    expect(h.stages).not.toContain('voice_followup');
    expect(h.stages.filter((s) => ['ai_media_skip', 'away_message', 'ai_transcribe'].includes(s))).toEqual(['ai_media_skip', 'away_message', 'ai_transcribe']);
    expect(h.lifecycle).toHaveBeenCalledWith({ accountId: id, conversationId: conv, contactId: id, messageId: id, text: '' });
  });
});
