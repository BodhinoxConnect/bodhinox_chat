import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  voiceActionsEnabled, voiceAgentEnabled, voiceAgentPublicEnabled, voiceDialingPaused, voiceLinesEnabled, voiceOutboundEnabled, voiceWalletEnabled,
} from './flag';

describe('voiceAgentEnabled', () => {
  it('is on for exactly "true" and off for everything else', () => {
    expect(voiceAgentEnabled({ VOICE_AGENT_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']) {
      expect(voiceAgentEnabled({ VOICE_AGENT_ENABLED: value }), String(value)).toBe(false);
    }
  });
});

describe('voiceAgentPublicEnabled', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('follows its own variable, for exactly "true"', () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    for (const value of [undefined, '', 'false', 'TRUE', ' true', '1']) {
      vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', value);
      expect(voiceAgentPublicEnabled(), String(value)).toBe(false);
    }
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
    expect(voiceAgentPublicEnabled()).toBe(true);
  });
});

describe.each([['voiceActionsEnabled', voiceActionsEnabled, 'VOICE_ACTIONS_ENABLED'], ['voiceWalletEnabled', voiceWalletEnabled, 'VOICE_WALLET_ENABLED']] as const)('%s', (_name, enabled, own) => {
  it('needs both switches, for exactly "true"', () => {
    const on = { VOICE_AGENT_ENABLED: 'true', [own]: 'true' };
    expect(enabled(on)).toBe(true);
    for (const value of [undefined, '', 'false', 'TRUE', '1']) for (const name of ['VOICE_AGENT_ENABLED', own])
      expect(enabled({ ...on, [name]: value }), `${name}=${value}`).toBe(false);
  });
});

describe('voiceOutboundEnabled', () => {
  it('is off by default, and needs all three switches, for exactly "true"', () => {
    const on = { VOICE_AGENT_ENABLED: 'true', VOICE_LINES_ENABLED: 'true', VOICE_OUTBOUND_ENABLED: 'true' };
    expect(voiceOutboundEnabled({})).toBe(false);
    expect(voiceOutboundEnabled(on)).toBe(true);
    for (const value of [undefined, '', 'false', 'TRUE', ' true', '1']) for (const name of Object.keys(on))
      expect(voiceOutboundEnabled({ ...on, [name]: value }), `${name}=${value}`).toBe(false);
  });
});

describe('voiceDialingPaused', () => {
  it('pauses for every value but unset, empty and "false": a mistyped stop switch stops', () => {
    for (const value of [undefined, '', 'false']) expect(voiceDialingPaused({ VOICE_DIALING_PAUSED: value }), String(value)).toBe(false);
    for (const value of ['true', 'yes', 'TRUE', 'treu', '1', '0', 'off', 'no', 'False', ' false', ' ']) expect(voiceDialingPaused({ VOICE_DIALING_PAUSED: value }), value).toBe(true);
  });
});

describe('voiceLinesEnabled', () => {
  it('is on for exactly "true", also while AI calling is off', () => {
    expect(voiceLinesEnabled({ VOICE_LINES_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', 'TRUE', '1']) expect(voiceLinesEnabled({ VOICE_AGENT_ENABLED: 'true', VOICE_LINES_ENABLED: value }), String(value)).toBe(false);
  });
});
