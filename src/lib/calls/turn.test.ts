import { afterEach, describe, expect, it, vi } from 'vitest';
import { callBridgeEnabled } from './bridge-flag';
import { callBridgePublicEnabled } from './bridge-public-flag';
import { mintTurnServers, turnConfigured } from './turn';

const SECRET = 'test-only-turn-secret';
const env = { WHATSAPP_CALL_TURN_URLS: 'turn:turn.example.com:3478', WHATSAPP_CALL_TURN_SECRET: SECRET };
const now = new Date('2027-01-01T00:00:00Z');
const mint = (extra: Record<string, string | undefined> = {}) => mintTurnServers({ bridgeId: 'x1', now, env: { ...env, ...extra } });
const ttl = (value: string) => Number(mint({ WHATSAPP_CALL_TURN_TTL_SECONDS: value })[0].username.split(':')[0]) - now.getTime() / 1000;

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('TURN credentials (v2.0-h)', () => {
  it('match a fixed vector of the coturn shared-secret scheme', () => {
    expect(mint({ WHATSAPP_CALL_TURN_TTL_SECONDS: '3600' })).toEqual([{ urls: ['turn:turn.example.com:3478'], username: '1798765200:bx1', credential: 'Dx8f79HMYw63vGzJwocfHOctc8M=' }]);
  });
  it('keeps the lifetime between 10 minutes and 4 hours', () => {
    expect([ttl('60'), ttl('900'), ttl('999999'), ttl('soon'), ttl('')]).toEqual([600, 900, 14_400, 14_400, 14_400]);
  });
  it('drops invalid URLs, keeps four, and is off without a URL or a long enough secret', () => {
    expect(mint({ WHATSAPP_CALL_TURN_URLS: 'stun:a, https://b, turn:c d ,turns:ok:443?transport=tcp' })[0].urls).toEqual(['turns:ok:443?transport=tcp']);
    expect(mint({ WHATSAPP_CALL_TURN_URLS: 'turn:1,turn:2,turn:3,turn:4,turn:5' })[0].urls).toHaveLength(4);
    for (const extra of [{ WHATSAPP_CALL_TURN_URLS: '' }, { WHATSAPP_CALL_TURN_URLS: 'stun:a' }, { WHATSAPP_CALL_TURN_SECRET: 'short' }, { WHATSAPP_CALL_TURN_SECRET: undefined }]) {
      expect(mint(extra)).toEqual([]);
      expect(turnConfigured({ ...env, ...extra })).toBe(false);
    }
  });
});

describe('the bridge switch', () => {
  const on = { ...env, WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_BRIDGE_ENABLED: 'true' };
  it('is on only for exactly "true", with calling on and TURN configured', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(callBridgeEnabled(on)).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'TRUE', ' true ']) expect(callBridgeEnabled({ ...on, WHATSAPP_CALL_BRIDGE_ENABLED: value })).toBe(false);
    expect(callBridgeEnabled({ ...on, WHATSAPP_CALLING_ENABLED: undefined })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    // One fixed line, never a value.
    expect(callBridgeEnabled({ ...on, WHATSAPP_CALL_TURN_URLS: 'nope' })).toBe(false);
    expect(callBridgeEnabled({ ...on, WHATSAPP_CALL_TURN_URLS: 'nope' })).toBe(false);
    expect(warn.mock.calls).toEqual([['[calls] bridge needs TURN']]);
  });
  it('the build switch needs the calling one too', () => {
    const set = (calling: string, bridge: string) => {
      vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', calling);
      vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALL_BRIDGE_ENABLED', bridge);
      return callBridgePublicEnabled();
    };
    expect(set('true', 'true')).toBe(true);
    for (const [calling, bridge] of [['', 'true'], ['true', ''], ['true', '1']]) expect(set(calling, bridge)).toBe(false);
  });
});
