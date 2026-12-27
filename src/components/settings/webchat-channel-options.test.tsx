// v1.2-w2: Settings offer 'Website chat' as a routing-rule channel and a webhook channel only while the
// workspace channel state carries webchat (WEBCHAT_ENABLED on), or the rule/endpoint already has it.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';
import { showMessengerChannel, showWebchatChannel } from './inbox/rule-conditions';
import { webhookChannelOptions } from './webhooks-settings';

const on = { webchat: { available: true, unavailableReason: null } };

describe('website chat options in Settings', () => {
  it('routing rules show Website chat only when the workspace state carries it or the rule has it', () => {
    expect(showWebchatChannel(null, undefined)).toBe(false);
    expect(showWebchatChannel({}, 'whatsapp')).toBe(false);
    expect(showWebchatChannel(on, undefined)).toBe(true);
    expect(showWebchatChannel({}, 'webchat')).toBe(true);
  });

  it('routing rules show Messenger only while a Page is or was connected, or the rule has it (v2.3-f)', () => {
    const messenger = { available: true, unavailableReason: null, inUse: false };
    for (const state of [null, {}, { messenger }]) expect(showMessengerChannel(state, 'whatsapp')).toBe(false);
    expect(showMessengerChannel({ messenger: { ...messenger, inUse: true } }, undefined)).toBe(true);
    expect(showMessengerChannel({}, 'messenger')).toBe(true);
  });

  it('webhooks show the webchat box under the same condition', () => {
    expect(webhookChannelOptions(false, ['whatsapp'])).toEqual(['whatsapp', 'instagram']);
    expect(webhookChannelOptions(true, ['whatsapp'])).toEqual(['whatsapp', 'instagram', 'webchat']);
    expect(webhookChannelOptions(false, ['webchat'])).toEqual(['whatsapp', 'instagram', 'webchat']);
  });

  it('webhooks show the Messenger box under the same condition, and never drop it (v2.3-f)', () => {
    expect(webhookChannelOptions(false, ['whatsapp'], true)).toEqual(['whatsapp', 'instagram', 'messenger']);
    // Switch off again: an endpoint that has it keeps it when another box changes (options are what a change is made of).
    expect(webhookChannelOptions(false, ['whatsapp', 'messenger'])).toEqual(['whatsapp', 'instagram', 'messenger']);
    expect(webhookChannelOptions(true, ['webchat', 'messenger'])).toEqual(['whatsapp', 'instagram', 'webchat', 'messenger']);
    expect(en.Settings.webhooks.channels.messenger).toBeTruthy();
    expect(en.Settings.webhooks.channels.messengerNote).toBeTruthy();
  });

  it('has the new strings in en, es, ko and pt', () => {
    for (const messages of [en, es, ko, pt]) {
      expect(messages.Settings.routingRules.channelWebchat).toBeTruthy();
      expect(messages.Settings.webhooks.channels.webchat).toBeTruthy();
      expect(messages.Settings.webhooks.channels.webchatNote).toBeTruthy();
    }
  });
});
