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

  it('drops entries that are not stun/turn/turns and keeps the rest', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseIceServers(env([{ urls: 'http://evil' }, { urls: ['stun:a.example', 'turns:b.example:443'] }, { urls: 'javascript:x' }])))
      .toEqual([{ urls: ['stun:a.example', 'turns:b.example:443'] }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('evil');
  });

  it('caps the list at five entries', () => {
    const list = Array.from({ length: 8 }, (_, i) => ({ urls: `stun:s${i}.example` }));
    expect(parseIceServers(env(list))).toHaveLength(5);
  });

  it('passes TURN credentials through and strips unknown keys', () => {
    expect(parseIceServers(env([{ urls: 'turn:t.example:3478', username: 'u', credential: 'c', extra: 1 }])))
      .toEqual([{ urls: 'turn:t.example:3478', username: 'u', credential: 'c' }]);
  });
});
