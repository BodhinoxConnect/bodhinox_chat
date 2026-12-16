// v2.0-e the call recording switches: exactly "true", and never without calling.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callRecordingEnabled, callRecordingPublicEnabled } from './recording-flag';

afterEach(() => vi.unstubAllEnvs());

describe('call recording switches', () => {
  it('the server switch is on only for exactly "true" with calling on', () => {
    const on = { WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_RECORDING_ENABLED: 'true' } as unknown as NodeJS.ProcessEnv;
    expect(callRecordingEnabled(on)).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', 'yes', ' true ']) {
      expect(callRecordingEnabled({ ...on, WHATSAPP_CALL_RECORDING_ENABLED: value })).toBe(false);
    }
    expect(callRecordingEnabled({ ...on, WHATSAPP_CALLING_ENABLED: undefined })).toBe(false);
  });
  it('the build switch follows the same rule', () => {
    const set = (calling: string, recording: string) => {
      vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', calling);
      vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED', recording);
      return callRecordingPublicEnabled();
    };
    expect(set('true', 'true')).toBe(true);
    for (const [calling, recording] of [['', 'true'], ['true', ''], ['true', '1'], ['true', 'false']]) expect(set(calling, recording)).toBe(false);
  });
});
