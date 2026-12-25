import { afterEach, describe, expect, it, vi } from 'vitest';

import { incomingHooksEnabled, incomingHooksUiEnabled, TOKEN_RE } from './config';
import { generateHookToken, hashHookToken, hookUrl } from './token';

afterEach(() => vi.unstubAllEnvs());

describe('incoming webhook link tokens', () => {
  it('are 256 random bits, stored as a hash and an 8-character hint', () => {
    const a = generateHookToken(), b = generateHookToken();
    expect(a.plaintext).toMatch(TOKEN_RE);
    expect(Buffer.from(a.plaintext.slice(4), 'base64url')).toHaveLength(32);
    expect(a.plaintext).not.toBe(b.plaintext);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(hashHookToken(a.plaintext));
    expect(a.prefix).toBe(a.plaintext.slice(0, 12));
  });
  it('are put on the app address', () => {
    vi.stubEnv('APP_URL', 'https://crm.test/some/path');
    expect(hookUrl('bhk_x')).toBe('https://crm.test/api/hooks/in/bhk_x');
  });
});

describe('the switch', () => {
  it('is on only for exactly "true"', () => {
    for (const value of [undefined, '', 'TRUE', '1', 'true ']) expect(incomingHooksEnabled({ INCOMING_HOOKS_ENABLED: value })).toBe(false);
    expect(incomingHooksEnabled({ INCOMING_HOOKS_ENABLED: 'true' })).toBe(true);
    expect(incomingHooksUiEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_INCOMING_HOOKS_ENABLED', 'true');
    expect(incomingHooksUiEnabled()).toBe(true);
  });
});
