import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: null }) }));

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
  it('follows its own switch, and shows nothing when the server did not send it', () => {
    expect(autoReplyOnFor(aiAccountStatus(config({ auto_reply_enabled: true, instagram_auto_reply_enabled: true })), 'messenger')).toBe(false);
    const on = aiAccountStatus(config({ messenger_auto_reply_enabled: true }));
    expect(autoReplyOnFor(on, 'messenger')).toBe(true);
    expect(autoReplyOnFor(on, 'whatsapp')).toBe(false);
    expect(autoReplyOnFor(aiAccountStatus(config({ messenger_auto_reply_enabled: true, is_active: false })), 'messenger')).toBe(false);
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
