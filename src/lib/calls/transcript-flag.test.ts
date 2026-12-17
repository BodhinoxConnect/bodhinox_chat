// v2.0-e2: when call transcripts can be made, and the state a call shows.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callTranscriptsConfigured } from './transcript-flag';
import { transcriptState, type TranscriptStateRow } from './transcript-limits';

const ON = { WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_RECORDING_ENABLED: 'true', AI_ENABLED: 'true', AI_TRANSCRIBE_PROVIDER: 'openai', AI_TRANSCRIBE_API_KEY: 'test-only-key', AI_TRANSCRIBE_MODEL: '' };
afterEach(() => vi.unstubAllEnvs());

it('needs calling, recording, AI and a speech provider, and not the voice note switch', () => {
  const on = (over: Record<string, string> = {}) => {
    for (const [name, value] of Object.entries({ ...ON, VOICE_TRANSCRIPTS_ENABLED: '', ...over })) vi.stubEnv(name, value);
    return callTranscriptsConfigured();
  };
  expect(on()).toBe(true);
  expect(on({ VOICE_TRANSCRIPTS_ENABLED: 'true' })).toBe(true);
  for (const off of [{ WHATSAPP_CALLING_ENABLED: '' }, { WHATSAPP_CALL_RECORDING_ENABLED: '' }, { AI_ENABLED: 'false' }, { AI_TRANSCRIBE_PROVIDER: '' }, { AI_TRANSCRIBE_API_KEY: '' }])
    expect(on({ ...off, VOICE_TRANSCRIPTS_ENABLED: 'true' } as unknown as Record<string, string>), JSON.stringify(off)).toBe(false);
});

describe('transcriptState', () => {
  const state = (row: Partial<TranscriptStateRow>, available = true) => transcriptState({ status: null, error_code: null, requests: null, stale: null, ...row }, available);
  it('can be asked for when there is none or a failure that may pass, up to five times', () => {
    expect(state({})).toEqual({ status: 'none', error: null, can_request: true });
    expect(state({ status: 'failed', error_code: 'quota', requests: 4 })).toEqual({ status: 'failed', error: 'quota', can_request: true });
    expect(state({ status: 'failed', error_code: 'quota', requests: 5 }).can_request).toBe(false);
    for (const error_code of ['too_long', 'too_large', 'unsupported', 'media_missing']) expect(state({ status: 'failed', error_code, requests: 1 }).can_request).toBe(false);
    for (const status of ['pending', 'ready', 'empty'] as const) expect(state({ status, requests: 1, stale: false })).toEqual({ status, error: null, can_request: false });
    expect(state({ status: 'pending', requests: 1, stale: true })).toEqual({ status: 'failed', error: 'timeout', can_request: true });
    expect(state({}, false).can_request).toBe(false);
  });
});
