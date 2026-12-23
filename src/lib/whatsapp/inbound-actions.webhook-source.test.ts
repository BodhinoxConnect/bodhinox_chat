// v3.2-d: the exact webhook payloads of an inbound message. Switch off: byte for byte what receivers get today, and nothing
// is looked up. Switch on: the same bytes with `source` appended, looked up only when an endpoint will receive the webhook.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ channel: 'whatsapp', endpoints: [] as object[], enqueue: vi.fn(), load: vi.fn(), stages: new Map<string, unknown>() }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => ({ from: (table: string) => {
  const b: Record<string, unknown> = {};
  Object.assign(b, {
    select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, order: () => b, update: () => b, limit: async () => ({ data: [], error: null }),
    contains: async () => ({ data: h.endpoints, error: null }),
    maybeSingle: async () => ({ data: table === 'conversations' ? { channel: h.channel, contact_id: ID } : table === 'messages' ? null : { blocked_at: null }, error: null }),
    then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }),
  });
  return b;
} }) }));
vi.mock('@/lib/contacts/channel-consent', async (original) => {
  const actual = await original<typeof import('@/lib/contacts/channel-consent')>();
  return { ...actual, workerConsentSettings: async () => ({ ...actual.DEFAULT_CONSENT_SETTINGS }) };
});
vi.mock('@/lib/jobs/scope', () => ({ withJobScope: (_scope: unknown, action: () => unknown) => action() }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: async () => false }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: async () => ({ consumed: false }), startFlowById: vi.fn() }));
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: vi.fn(), recordUnreadableInbound: vi.fn() }));
vi.mock('@/lib/ai/route-to-staff', () => ({ routeSensitiveInbound: vi.fn() }));
vi.mock('@/lib/ai/auto-label', () => ({ enqueueAutoLabelForInbound: vi.fn() }));
vi.mock('@/lib/inbox/lifecycle', () => ({ applyInboundLifecycle: async () => ({ botOwned: false, botReplied: false }) }));
vi.mock('@/lib/notifications/emit', () => ({ notifyInboundAlerts: vi.fn() }));
vi.mock('@/lib/billing/feature-gate', () => ({ planIncludes: async () => true }));
vi.mock('@/lib/commerce/review-jobs', () => ({ handleReviewRating: async () => ({ handled: false }), handleReviewText: async () => ({ handled: false }) }));
vi.mock('@/lib/chat-links/attribute', () => ({ attributeChatLink: async () => null }));
vi.mock('@/lib/inbox/away-message', () => ({ sendAwayMessage: async () => 'off' }));
vi.mock('@/lib/jobs/queue', async (original) => ({ ...(await original<object>()), enqueueJob: h.enqueue }));
vi.mock('@/lib/webhooks/source', async (original) => ({ ...(await original<object>()), messageWebhookSource: h.load }));
vi.mock('./ingest', () => ({ runInboundStage: async (_account: string, _message: string, stage: string, action: () => Promise<unknown>) => {
  if (h.stages.has(stage)) return h.stages.get(stage);
  const result = await action(); h.stages.set(stage, result); return result;
} }));

import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';

const ID = '00000000-0000-4000-8000-000000000001';
const text = 'Hello (ref ABCDEFG)';
const message = (over: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({
  kind: 'message', accountId: ID, conversationId: ID, contactId: ID, userId: ID, messageId: ID, metaMessageId: 'mid.1', interactiveReplyId: null,
  contentType: 'text', contentText: text, wasContactCreated: false, wasConversationCreated: true, isFirstInboundMessage: false, ...over,
});
/** The event and the exact bytes of `data` in every queued delivery. */
const sent = () => h.enqueue.mock.calls.filter((call) => call[0] === 'webhook.delivery')
  .map(([, job]) => [job.event, job.payload.slice(job.payload.indexOf('"data":') + 7, -1)]);
const NONE = '{"ad_id":null,"ad_name":null,"product_id":null,"chat_link_id":null}';
const FOUND = '{"ad_id":"12","ad_name":"Diwali","product_id":"SKU-1","chat_link_id":"l1"}';
/** Today's payloads, written out: a receiver may compare or store the raw body. */
const TODAY: Record<string, [string, string]> = {
  whatsapp: [`{"conversation_id":"${ID}","contact_id":"${ID}"}`,
    `{"conversation_id":"${ID}","contact_id":"${ID}","whatsapp_message_id":"mid.1","content_type":"text","content_text":"${text}"}`],
  instagram: [`{"conversation_id":"${ID}","contact_id":"${ID}","channel":"instagram"}`,
    `{"conversation_id":"${ID}","contact_id":"${ID}","channel":"instagram","instagram_message_id":"mid.1","content_type":"text","content_text":"${text}"}`],
  webchat: [`{"conversation_id":"${ID}","contact_id":"${ID}","channel":"webchat"}`,
    `{"conversation_id":"${ID}","contact_id":"${ID}","channel":"webchat","webchat_message_id":"${ID}","content_type":"text","content_text":"${text}"}`],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.stages.clear();
  h.endpoints = [{ id: 'w1', url: 'https://a.test', secret: 's', channels: ['whatsapp', 'instagram', 'webchat'] }];
  h.load.mockResolvedValue(JSON.parse(FOUND));
});
afterEach(() => vi.unstubAllEnvs());

describe.each(['whatsapp', 'instagram', 'webchat'])('webhook payloads on %s', (channel) => {
  beforeEach(() => { h.channel = channel; });
  it('switch off: exactly today\'s bytes, nothing looked up', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    await processInboundActions(message());
    expect(sent()).toEqual([['conversation.created', TODAY[channel][0]], ['message.received', TODAY[channel][1]]]);
    expect(h.load).not.toHaveBeenCalled();
  });
  it('switch on: the same bytes with the source at the end', async () => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    await processInboundActions(message());
    const source = channel === 'whatsapp' ? FOUND : NONE;
    expect(sent()).toEqual(['conversation.created', 'message.received'].map((event, i) => [event, `${TODAY[channel][i].slice(0, -1)},"source":${source}}`]));
    expect(h.load).toHaveBeenCalledTimes(channel === 'whatsapp' ? 2 : 0);
  });
});

describe('the WhatsApp lookup', () => {
  beforeEach(() => { h.channel = 'whatsapp'; vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true'); });
  it('gets the text only when it can name a tracked link', async () => {
    const linkText = async (over: Partial<MessageActionsPayload> = {}) => {
      h.stages.clear(); h.load.mockClear();
      await processInboundActions(message(over));
      return h.load.mock.calls[0][0].linkText;
    };
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    expect(await linkText()).toBeNull();
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
    expect(await linkText()).toBe(text);
    expect(await linkText({ contentType: 'image' })).toBeNull();
  });
  it('a failed lookup fails the stage: no webhook goes out without its source', async () => {
    h.load.mockRejectedValue(new Error('lookup failed'));
    await expect(processInboundActions(message())).rejects.toThrow('lookup failed');
    expect(sent()).toEqual([]);
    expect(h.stages.has('conversation_webhook')).toBe(false);
  });
  it.each([['no subscribed endpoint', []], ['only an endpoint of another channel', [{ id: 'w1', url: 'https://a.test', secret: 's', channels: ['instagram'] }]]])(
    '%s: nothing is looked up, so a failing lookup cannot stop the message', async (_name, endpoints) => {
      h.endpoints = endpoints;
      h.load.mockRejectedValue(new Error('lookup failed'));
      await processInboundActions(message());
      expect(h.load).not.toHaveBeenCalled();
      expect(sent()).toEqual([]);
      expect(h.stages.has('message_webhook')).toBe(true);
    });
});
