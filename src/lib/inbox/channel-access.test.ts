import { describe, expect, it } from 'vitest';
import {
  allowsConversation,
  allowsNumber,
  ChannelAccessError,
  parseChannelAccessInput,
  resolveChannelAccess,
} from './channel-access';
import { channelAccessSql, conversationVisibleSql, memberChannelAllowsSql } from './inbox-scope';

const WA = '11111111-1111-4111-8111-111111111111';
const WA2 = '22222222-2222-4222-8222-222222222222';
const IG = '33333333-3333-4333-8333-333333333333';

describe('resolveChannelAccess', () => {
  it('gives owners, admins, the worker and unscoped members every channel', () => {
    for (const role of ['owner', 'admin', null, undefined])
      expect(resolveChannelAccess(role, true, [{ whatsapp_config_id: WA, instagram_account_id: null }])).toEqual({ restricted: false });
    expect(resolveChannelAccess('agent', false, [])).toEqual({ restricted: false });
  });

  it('limits a scoped agent or viewer to their grants', () => {
    const access = resolveChannelAccess('viewer', true, [
      { whatsapp_config_id: WA.toUpperCase(), instagram_account_id: null },
      { whatsapp_config_id: null, instagram_account_id: IG },
    ]);
    expect(access.restricted).toBe(true);
    expect(allowsNumber(access, WA)).toBe(true);
    expect(allowsNumber(access, WA2)).toBe(false);
  });

  it('gives a scoped member whose grants are all gone no channels, never every channel', () => {
    const access = resolveChannelAccess('agent', true, []);
    expect(access).toEqual({ restricted: true, whatsapp: new Set(), instagram: new Set(), messenger: new Set(), webchat: false });
    expect(allowsConversation(access, { channel: 'whatsapp', whatsapp_config_id: WA })).toBe(false);
  });
  it('opens a Messenger chat only through its own Facebook Page, never through a number (v2.3-f)', () => {
    const page = '44444444-4444-4444-8444-444444444444';
    const chat = { channel: 'messenger', messenger_page_id: page.toUpperCase(), whatsapp_config_id: null };
    const none = { whatsapp_config_id: null, instagram_account_id: null };
    expect(allowsConversation(resolveChannelAccess('agent', true, [{ ...none, messenger_page_id: page }]), chat)).toBe(true);
    expect(allowsConversation(resolveChannelAccess('agent', true, [{ ...none, whatsapp_config_id: page }], true), chat)).toBe(false);
    expect(allowsConversation(resolveChannelAccess('agent', true, [{ ...none, messenger_page_id: page }]), { ...chat, messenger_page_id: null })).toBe(false);
    expect(allowsConversation(resolveChannelAccess('admin', true, []), chat)).toBe(true);
  });
});

describe('allowsConversation', () => {
  const access = resolveChannelAccess('agent', true, [
    { whatsapp_config_id: WA, instagram_account_id: null },
    { whatsapp_config_id: null, instagram_account_id: IG },
  ]);

  it('matches the conversation channel id of its own channel only', () => {
    expect(allowsConversation(access, { channel: 'whatsapp', whatsapp_config_id: WA })).toBe(true);
    expect(allowsConversation(access, { channel: 'whatsapp', whatsapp_config_id: WA2 })).toBe(false);
    expect(allowsConversation(access, { channel: 'instagram', instagram_account_id: IG })).toBe(true);
    // An Instagram row is never matched by a WhatsApp grant (and the other way round).
    expect(allowsConversation(access, { channel: 'instagram', whatsapp_config_id: WA, instagram_account_id: null })).toBe(false);
    expect(allowsConversation(access, { channel: 'whatsapp', whatsapp_config_id: null, instagram_account_id: IG })).toBe(false);
  });

  it('hides legacy conversations without a channel id from a limited member only', () => {
    expect(allowsConversation(access, { channel: null, whatsapp_config_id: null })).toBe(false);
    expect(allowsConversation({ restricted: false }, { channel: null, whatsapp_config_id: null })).toBe(true);
  });
});

describe('parseChannelAccessInput', () => {
  it('accepts all and a selected list (deduplicated, lower case)', () => {
    expect(parseChannelAccessInput({ mode: 'all' })).toEqual({ mode: 'all' });
    expect(parseChannelAccessInput({ mode: 'selected', whatsapp: [WA, WA.toUpperCase()], instagram: [] }))
      .toEqual({ mode: 'selected', whatsapp: [WA], instagram: [] });
    expect(parseChannelAccessInput({ mode: 'selected' })).toEqual({ mode: 'selected', whatsapp: [], instagram: [] });
  });

  it('refuses anything else', () => {
    for (const body of [null, [], 'all', { mode: 'some' }, { mode: 'selected', whatsapp: ['x'] }, { mode: 'selected', instagram: WA },
      { mode: 'selected', whatsapp: Array.from({ length: 201 }, (_, i) => `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`) }])
      expect(() => parseChannelAccessInput(body)).toThrow(ChannelAccessError);
  });
});

describe('channel access SQL', () => {
  it('limits only agents and viewers with a scope row, by the conversation channel id', () => {
    const sql = channelAccessSql('c');
    expect(sql).toContain("NOT IN ('agent','viewer')");
    expect(sql).toContain('FROM member_channel_scopes mcs WHERE mcs.account_id = c.account_id AND mcs.user_id = app_user_id()');
    expect(sql).toContain("CASE WHEN c.channel = 'instagram' THEN mcg.instagram_account_id = c.instagram_account_id");
    expect(sql).toContain('ELSE mcg.whatsapp_config_id = c.whatsapp_config_id END');
  });

  it('is part of every conversation visibility check, beside agent visibility', () => {
    const sql = conversationVisibleSql('v');
    expect(sql).toContain(channelAccessSql('v'));
    expect(sql).toContain('workspace_inbox_settings');
  });

  it('takes a member and role expression for other members', () => {
    const sql = memberChannelAllowsSql('c', 'm.user_id', 'm.role');
    expect(sql).toContain('m.role NOT IN');
    expect(sql).toContain('mcg.user_id = m.user_id');
  });

  it('checks the whole rule, agent visibility included, for another member', () => {
    const sql = conversationVisibleSql('v', 'm.user_id', 'm.role');
    expect(sql).toContain(memberChannelAllowsSql('v', 'm.user_id', 'm.role'));
    expect(sql).not.toMatch(/app_user_id|app\.account_role/);
  });

  it('refuses untrusted identifiers', () => {
    expect(() => channelAccessSql('c; DROP TABLE x')).toThrow();
    expect(() => memberChannelAllowsSql('c', "x' OR 1=1", 'm.role')).toThrow();
  });
});

describe('website chat access (v1.2-w3)', () => {
  it('limits a scoped member to website chat only when ticked; owners and unscoped members see it', () => {
    expect(allowsConversation(resolveChannelAccess('agent', true, []), { channel: 'webchat' })).toBe(false);
    expect(allowsConversation(resolveChannelAccess('agent', true, [], true), { channel: 'webchat' })).toBe(true);
    expect(allowsConversation(resolveChannelAccess('admin', true, []), { channel: 'webchat' })).toBe(true);
    expect(allowsConversation(resolveChannelAccess('viewer', false, []), { channel: 'webchat' })).toBe(true);
    // A webchat tick never opens a WhatsApp or Instagram conversation.
    expect(allowsConversation(resolveChannelAccess('agent', true, [], true), { channel: 'whatsapp', whatsapp_config_id: WA })).toBe(false);
  });

  it('reads webchat from a selected body only as a boolean, and ignores anything else', () => {
    expect(parseChannelAccessInput({ mode: 'selected', webchat: true })).toEqual({ mode: 'selected', whatsapp: [], instagram: [], webchat: true });
    expect(parseChannelAccessInput({ mode: 'selected', webchat: false })).toEqual({ mode: 'selected', whatsapp: [], instagram: [], webchat: false });
    expect(parseChannelAccessInput({ mode: 'selected', webchat: 'yes' })).toEqual({ mode: 'selected', whatsapp: [], instagram: [] });
  });

  it('the SQL checks the webchat column for a web chat row and the grants otherwise', () => {
    const sql = channelAccessSql('c');
    expect(sql).toContain("CASE WHEN c.channel = 'webchat'");
    expect(sql).toContain('mcw.webchat');
  });
});
