// v2.3-f piece F: every place that once read "not Instagram" as WhatsApp gives a Messenger chat its own key, or leaves it out.
// The SQL and the send routes are in src/lib/messenger/channel-fallback.integration.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));

import { aiAccountStatus, autoReplyOnFor } from '@/components/inbox/ai-thread-banner';
import { countUnread, NO_UNREAD, rowChannel } from '@/hooks/use-total-unread';
import { KEY_FORMS } from '@/lib/analytics/explore/keys';
import { serializeConversation } from '@/lib/api/v1/conversations';
import { scopeIncludes } from '@/lib/channels/capabilities';
import { FEATURES, planFeatureCount, SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { chatTranscript } from '@/lib/integrations/crm/chat-log';
import type { Conversation, ConversationChannel } from '@/types';
import { parseChannelAccessInput } from './channel-access';
import { parseListQuery } from './inbox-filters';
import { conversationChannelOf } from './inbox-scope';
import { parseInboxFilters } from './saved-filters';

const ID = '11111111-1111-4111-8111-111111111111';

describe('a Messenger chat is never a WhatsApp chat', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('has its own channel; a row without one is still WhatsApp, and `any` stays WhatsApp and Instagram', () => {
    expect(conversationChannelOf({ channel: 'messenger' })).toBe('messenger');
    expect(conversationChannelOf({ channel: null })).toBe('whatsapp');
    expect(['whatsapp', 'instagram', 'messenger'].map((c) => scopeIncludes('any', c as ConversationChannel))).toEqual([true, true, false]);
  });

  it('counts its unread in All only', () => {
    expect([rowChannel('messenger'), rowChannel('instagram'), rowChannel(null)]).toEqual(['messenger', 'instagram', 'whatsapp']);
    expect(countUnread([{ unread: 2, channel: 'messenger' }, { unread: 1, channel: 'whatsapp' }])).toEqual({ all: 2, whatsapp: 1, instagram: 0 });
    expect(countUnread([])).toEqual(NO_UNREAD);
  });

  it('is a list filter only with the switch on, and never an inbox of its own', () => {
    const channel = new URLSearchParams({ channel: 'messenger' });
    expect(parseListQuery(channel).channel).toBeNull();
    expect(parseListQuery(channel, { messenger: true }).channel).toBe('messenger');
    expect(parseListQuery(new URLSearchParams({ scope: 'messenger' }), { messenger: true }).scope).toBe('all');
  });

  it('keeps its saved view, without a number or an Instagram account', () => {
    const view = parseInboxFilters({ filter: 'open', channel: 'messenger', numberId: ID, instagramAccountId: ID });
    expect(view).toMatchObject({ channel: 'messenger', numberId: null });
    expect(view).not.toHaveProperty('instagramAccountId');
  });

  it('is a valid channel key in Explore', () => {
    expect(['messenger', 'whatsapp', 'sms'].map((key) => KEY_FORMS.channel.test(key))).toEqual([true, true, false]);
  });

  it('shows no AI chip, whichever switch is on', () => {
    const on = aiAccountStatus({ configured: true, is_active: true, auto_reply_enabled: true, instagram_auto_reply_enabled: true, webchat_auto_reply_enabled: true });
    expect(['messenger', 'whatsapp', 'instagram', 'webchat'].map((c) => autoReplyOnFor(on, c))).toEqual([false, true, true, true]);
  });

  it('is named in the CRM chat note', () => {
    const message = { sender_type: 'customer', content_type: 'text', content_text: 'hi', interactive_payload: null, ai_generated: false, created_at: new Date('2027-01-01T10:00:00Z') };
    const header = (channel: string | null) => chatTranscript([message], { channel, chatUrl: null })?.text.split(',')[0];
    expect(['messenger', 'webchat', 'instagram', 'whatsapp', null].map(header))
      .toEqual(['Messenger chat', 'Website chat', 'Instagram chat', 'WhatsApp chat', 'WhatsApp chat']);
  });

  it('is named in the public API', () => {
    const conv = (channel?: string) => ({ id: 'c', contact_id: 'p', status: 'open', channel, created_at: '', updated_at: '' }) as unknown as Conversation;
    expect(['messenger', 'webchat', 'instagram', undefined].map((c) => serializeConversation(conv(c)).channel)).toEqual(['messenger', 'webchat', 'instagram', 'whatsapp']);
  });

  it('ignores Pages in a member channel list while the switch is off, whatever they hold', () => {
    const body = { mode: 'selected', whatsapp: [], instagram: [], messenger: [ID] };
    vi.stubEnv('MESSENGER_ENABLED', '');
    expect(parseChannelAccessInput(body)).toEqual({ mode: 'selected', whatsapp: [], instagram: [] });
    expect(parseChannelAccessInput({ ...body, messenger: 'x' })).toEqual({ mode: 'selected', whatsapp: [], instagram: [] });
    vi.stubEnv('MESSENGER_ENABLED', 'true');
    expect(parseChannelAccessInput(body)).toEqual({ mode: 'selected', whatsapp: [], instagram: [], messenger: [ID] });
    expect(() => parseChannelAccessInput({ ...body, messenger: 'x' })).toThrow();
  });
});

describe('the "N of T features" line of the plan card', () => {
  const every = Object.fromEntries(FEATURES.map((key) => [key, true]));
  const withoutMessenger = Object.fromEntries(Object.entries(every).filter(([key]) => key !== 'messenger'));

  it('stays what it was before Messenger while the server does not name it', () => {
    expect(planFeatureCount(withoutMessenger)).toEqual({ included: FEATURES.length - 1, total: FEATURES.length - 1 });
    // The other hidden keys count in the total as they always did.
    const allHidden = Object.fromEntries(Object.entries(every).filter(([key]) => !(SWITCHED_PLAN_KEYS.features as readonly string[]).includes(key)));
    expect(planFeatureCount(allHidden).total).toBe(FEATURES.length - 1);
  });

  it('counts Messenger once the server names it', () => {
    expect(planFeatureCount(every)).toEqual({ included: FEATURES.length, total: FEATURES.length });
    expect(planFeatureCount({ ...every, messenger: false })).toEqual({ included: FEATURES.length - 1, total: FEATURES.length });
  });
});
