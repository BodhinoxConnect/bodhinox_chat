import { afterEach, describe, expect, it, vi } from 'vitest';
import { voiceAgentEnabled, voiceAgentPublicEnabled } from './flag';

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
