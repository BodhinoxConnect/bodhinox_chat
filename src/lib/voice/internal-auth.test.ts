import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { namedKeyId, signVoiceRequest, verifyVoiceRequest, VOICE_CLOCK_SECONDS, voiceInternalSettings, voiceKeyId, voicePath } from './internal-auth';

// The voice service (Python) reads the same file, so both sides check every case.
interface Vectors {
  secret: string; next_secret: string; key_ids: { secret: string; next_secret: string }; clock_seconds: number;
  signing: { name: string; secret: 'secret' | 'next_secret'; t: number; nonce: string; path: string; body: string; token: string | null; signature: string }[];
  verification: { name: string; header: string | null; path: string; body: string; token: string | null; now: number; expect: string }[];
}
const vectors = JSON.parse(readFileSync(join(process.cwd(), 'docs/voice-internal/test-vectors.json'), 'utf8')) as Vectors;
const both = voiceInternalSettings({ VOICE_INTERNAL_SECRET: vectors.secret, VOICE_INTERNAL_SECRET_NEXT: vectors.next_secret }).keys;

describe('voice-internal/v1 shared vectors', () => {
  it('derives the key ids and the clock limit', () => {
    expect(voiceKeyId(vectors.secret)).toBe(vectors.key_ids.secret);
    expect(voiceKeyId(vectors.next_secret)).toBe(vectors.key_ids.next_secret);
    expect(VOICE_CLOCK_SECONDS).toBe(vectors.clock_seconds);
  });

  it.each(vectors.signing.map((c) => [c.name, c] as const))('signs: %s', (_name, c) => {
    expect(signVoiceRequest({ ...c, secret: vectors[c.secret] })).toBe(c.signature);
    expect(verifyVoiceRequest({ ...c, header: c.signature, keys: both, nowSeconds: c.t })).toEqual({ ok: true, kid: vectors.key_ids[c.secret], nonce: c.nonce });
    // The app hashes the bytes it received, not a string.
    expect(verifyVoiceRequest({ ...c, body: new TextEncoder().encode(c.body), header: c.signature, keys: both, nowSeconds: c.t }).ok).toBe(true);
  });

  it.each(vectors.verification.map((c) => [c.name, c] as const))('checks: %s', (_name, c) => {
    const result = verifyVoiceRequest({ ...c, keys: both, nowSeconds: c.now });
    expect(result.ok ? 'ok' : result.code).toBe(c.expect);
  });
});

it('reproduces the worked example of the design', () => {
  const token = `bvt_${'A'.repeat(43)}`;
  expect(signVoiceRequest({
    secret: 'test-voice-secret-000000000000000000000000000000', t: 1767225600, nonce: 'A'.repeat(22), path: voicePath('finish'),
    body: '{"ended_at_ms":1767225700000}', token,
  })).toBe(`t=1767225600,kid=v80190773e403,n=${'A'.repeat(22)},v1=407ce37be70074003b2f058609a4c00d8bad3978c3d2b6042de6ac75d66c3e74`);
});

it('names the key of a well-formed header before anything is proven, and nothing for a stranger', () => {
  const [{ signature }] = vectors.signing;
  expect(namedKeyId(signature.replace(/v1=.*/, `v1=${'0'.repeat(64)}`), both)).toBe(vectors.key_ids.secret);
  for (const header of [null, '', 'x', signature.replace('kid=v', 'kid=w'), signature.replace(/kid=v\w+/, 'kid=v000000000000'), `${signature} `, 'x'.repeat(301)])
    expect(namedKeyId(header, both)).toBeNull();
});

describe('voiceInternalSettings', () => {
  const [example] = vectors.signing;
  const check = (env: Record<string, string | undefined>) =>
    verifyVoiceRequest({ ...example, header: example.signature, keys: voiceInternalSettings(env).keys, nowSeconds: example.t });

  it('rotation: the current and the next secret pass, a removed one fails', () => {
    expect(check({ VOICE_INTERNAL_SECRET: vectors.secret }).ok).toBe(true);
    expect(check({ VOICE_INTERNAL_SECRET: vectors.next_secret, VOICE_INTERNAL_SECRET_NEXT: vectors.secret }).ok).toBe(true);
    expect(check({ VOICE_INTERNAL_SECRET: vectors.next_secret })).toEqual({ ok: false, code: 'bad_signature' });
  });

  it('counts a missing, blank or short secret as not set', () => {
    for (const value of [undefined, '', ' '.repeat(40), 'x'.repeat(31), ` ${'x'.repeat(31)} `]) {
      expect(voiceInternalSettings({ VOICE_INTERNAL_SECRET: value, VOICE_INTERNAL_SECRET_NEXT: value })).toEqual({ configured: false, keys: new Map() });
    }
    expect(voiceInternalSettings({ VOICE_INTERNAL_SECRET: 'x'.repeat(32) }).configured).toBe(true);
    expect(voiceInternalSettings({ VOICE_INTERNAL_SECRET_NEXT: 'x'.repeat(32) }).configured).toBe(true);
  });

  it('treats the same value in both variables as one key', () => {
    expect(voiceInternalSettings({ VOICE_INTERNAL_SECRET: vectors.secret, VOICE_INTERNAL_SECRET_NEXT: ` ${vectors.secret}\n` }).keys.size).toBe(1);
  });
});
