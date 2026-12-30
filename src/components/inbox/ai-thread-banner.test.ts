import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }));

import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';
import { aiAccountStatus, autoReplyOnFor, khagaMood } from './ai-thread-banner';

const config = (patch: Record<string, unknown> = {}) => ({
  configured: true, is_active: true, auto_reply_enabled: false, instagram_auto_reply_enabled: false, ...patch,
});

describe('the AI banner follows the conversation channel switch', () => {
  it('an Instagram thread uses the Instagram switch, never the WhatsApp one', () => {
    const whatsappOnly = aiAccountStatus(config({ auto_reply_enabled: true }));
    expect(autoReplyOnFor(whatsappOnly, 'instagram')).toBe(false);
    expect(autoReplyOnFor(whatsappOnly, 'whatsapp')).toBe(true);
    const instagramOnly = aiAccountStatus(config({ instagram_auto_reply_enabled: true }));
    expect(autoReplyOnFor(instagramOnly, 'instagram')).toBe(true);
    expect(autoReplyOnFor(instagramOnly, 'whatsapp')).toBe(false);
  });

  it('treats a legacy conversation without a channel as WhatsApp', () => {
    const status = aiAccountStatus(config({ auto_reply_enabled: true }));
    expect(autoReplyOnFor(status, null)).toBe(true);
    expect(autoReplyOnFor(status, undefined)).toBe(true);
  });

  it('is off on every channel without a configured, active assistant or an older response', () => {
    for (const json of [config({ configured: false, auto_reply_enabled: true, instagram_auto_reply_enabled: true }),
      config({ is_active: false, auto_reply_enabled: true, instagram_auto_reply_enabled: true }),
      { configured: true, is_active: true, auto_reply_enabled: true }, null]) {
      const status = aiAccountStatus(json);
      expect(autoReplyOnFor(status, 'instagram')).toBe(false);
    }
  });

  it('a website chat uses its own switch only when the server sent it (v1.5-i); otherwise it shows what it showed before', () => {
    const flagOff = aiAccountStatus(config({ auto_reply_enabled: true }));
    expect(autoReplyOnFor(flagOff, 'webchat')).toBe(true);
    const webchatOff = aiAccountStatus(config({ auto_reply_enabled: true, webchat_auto_reply_enabled: false }));
    expect(autoReplyOnFor(webchatOff, 'webchat')).toBe(false);
    const webchatOn = aiAccountStatus(config({ webchat_auto_reply_enabled: true }));
    expect(autoReplyOnFor(webchatOn, 'webchat')).toBe(true);
    expect(autoReplyOnFor(webchatOn, 'whatsapp')).toBe(false);
  });
});

describe('a Messenger thread (v2.3-g)', () => {
  const page = (id: string) => ({ id, channel: 'messenger' as const, name: id, detail: null, connection: 'connected' as const, needs_page: false });
  const view = (over: Partial<AiChannelsView> = {}): AiChannelsView => ({
    can_edit: false, ai_active: true, configured: true, plan_ai: true, instagram_available: true, channel_on: { whatsapp: true, instagram: true },
    messenger: { available: true, on: true }, agents: [{ id: 'a1', name: 'Asha', enabled: true, is_default: true, channels: ['messenger'] }],
    accounts: [page('p1'), page('p2')], bindings: [{ agent_id: 'a1', account_id: 'p1', enabled: true }], ...over,
  });

  it('follows its own switch, and shows nothing when the server did not send it', () => {
    expect(autoReplyOnFor(aiAccountStatus(config({ auto_reply_enabled: true, instagram_auto_reply_enabled: true }), view()), 'messenger', 'p1')).toBe(false);
    const on = aiAccountStatus(config({ messenger_auto_reply_enabled: true }), view());
    expect(autoReplyOnFor(on, 'messenger', 'p1')).toBe(true);
    expect(autoReplyOnFor(on, 'whatsapp')).toBe(false);
    expect(autoReplyOnFor(aiAccountStatus(config({ messenger_auto_reply_enabled: true, is_active: false }), view()), 'messenger', 'p1')).toBe(false);
  });

  it('shows nothing on a Page that no agent answers', () => {
    const on = config({ messenger_auto_reply_enabled: true });
    const status = aiAccountStatus(on, view());
    expect(autoReplyOnFor(status, 'messenger', 'p2')).toBe(false);
    expect(autoReplyOnFor(status, 'messenger', null)).toBe(false);
    // The agent is switched off, or the Pages could not be read.
    expect(autoReplyOnFor(aiAccountStatus(on, view({ agents: [{ ...view().agents[0], enabled: false }] })), 'messenger', 'p1')).toBe(false);
    expect(autoReplyOnFor(aiAccountStatus(on), 'messenger', 'p1')).toBe(false);
  });
});

describe("Khaga's state on a thread", () => {
  it('is paused whenever ai_autoreply_disabled is set (take over, handoff, or a reply from the Instagram app)', () => {
    expect(khagaMood(true, null)).toBe('paused');
    expect(khagaMood(true, 'agent-1')).toBe('paused');
  });
  it('is owned while a person is assigned, and replying otherwise', () => {
    expect(khagaMood(false, 'agent-1')).toBe('owned');
    expect(khagaMood(false, null)).toBe('on');
    expect(khagaMood(false, undefined)).toBe('on');
  });
});
