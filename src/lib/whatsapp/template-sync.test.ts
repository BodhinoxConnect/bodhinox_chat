import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseButtons } from './template-sync';

describe('call button in template sync (left-a)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const quick = { type: 'QUICK_REPLY', text: 'Yes' };

  it('is kept while the switch is on, however Meta spells the type', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', 'true');
    for (const type of ['voice_call', 'VOICE_CALL']) {
      expect(parseButtons([quick, { type, text: 'Call now' }])).toEqual([quick, { type: 'VOICE_CALL', text: 'Call now' }]);
    }
  });

  it('is dropped as before while the switch is off', () => {
    vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', '');
    expect(parseButtons([quick, { type: 'voice_call', text: 'Call now' }])).toEqual([quick]);
  });
});
