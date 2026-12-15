import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseIceServers, resetIceWarningForTests } from './ice';

const env = (value?: unknown) => ({ WHATSAPP_CALL_ICE_SERVERS: value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value) });

afterEach(() => { vi.restoreAllMocks(); resetIceWarningForTests(); });

describe('parseIceServers', () => {
  it('is empty when unset or blank', () => {
    expect(parseIceServers(env())).toEqual([]);
    expect(parseIceServers(env('  '))).toEqual([]);
  });

  it('is empty for invalid JSON or a non-array, with one fixed warning that never carries the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseIceServers(env('{not json secret-cred'))).toEqual([]);
    expect(parseIceServers(env({ urls: 'stun:x' }))).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual(['[calls] ice servers invalid']);
  });

  it('drops entries that are not stun and keeps the rest', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseIceServers(env([{ urls: 'http://evil' }, { urls: ['stun:a.example', 'stuns:b.example:443'] }, { urls: 'javascript:x' }])))
      .toEqual([{ urls: ['stun:a.example', 'stuns:b.example:443'] }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('evil');
  });

  it('caps the list at five entries', () => {
    const list = Array.from({ length: 8 }, (_, i) => ({ urls: `stun:s${i}.example` }));
    expect(parseIceServers(env(list))).toHaveLength(5);
  });

  it('drops TURN entries with one fixed warning and never passes a username or credential through', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseIceServers(env([
      { urls: 'turn:t.example:3478', username: 'u', credential: 'secret-cred' },
      { urls: ['stun:t.example:3478', 'turns:t.example:443'], username: 'u', credential: 'secret-cred' },
      { urls: 'stun:a.example', username: 'u', credential: 'secret-cred', extra: 1 },
    ]))).toEqual([{ urls: 'stun:a.example' }]);
    expect(warn.mock.calls).toEqual([['[calls] ice servers invalid']]);
  });
});
