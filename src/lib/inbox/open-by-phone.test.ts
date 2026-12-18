import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ mask: false, row: null as null | { id: string; channel: string }, conversationQueries: 0 }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: (_tenant: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRawUnsafe: async () => [{ role: 'agent', mask_phone_numbers: db.mask }],
    $queryRaw: async () => { db.conversationQueries++; return db.row ? [db.row] : []; },
  }),
}));
vi.mock('@/lib/channels/workspace', () => ({ getWorkspaceChannels: async () => ({ enabled: ['whatsapp'] }) }));

import { conversationInboxPath } from './inbox-scope';
import { openByPhonePath, openByPhoneUrl, openPhoneDigits } from './open-by-phone';

afterEach(() => vi.unstubAllEnvs());

describe('openPhoneDigits (v2.1-k)', () => {
  it('keeps the digits of an E.164-like number', () => {
    expect(openPhoneDigits('+91 98765-43210')).toBe('919876543210');
    expect(openPhoneDigits('12345678')).toBe('12345678');
    expect(openPhoneDigits('1'.repeat(15))).toBe('1'.repeat(15));
  });
  it('refuses anything else', () => {
    for (const raw of ['1234567', '1'.repeat(16), '0919876543210', '', '+', 'abc', ` ${'9'.repeat(70)}`])
      expect(openPhoneDigits(raw), raw).toBeNull();
    for (const raw of [undefined, null, 919876543210, ['919876543210'], { phone: '919876543210' }]) expect(openPhoneDigits(raw)).toBeNull();
  });
});

describe('openByPhoneUrl', () => {
  it("uses APP_URL's origin", () => {
    vi.stubEnv('APP_URL', 'https://app.example.test/some/path?x=1');
    expect(openByPhoneUrl('919876543210')).toBe('https://app.example.test/inbox/open?phone=919876543210');
  });
});

describe('openByPhonePath for a masked member', () => {
  const agent = { accountId: '00000000-0000-0000-0000-000000000001', userId: '00000000-0000-0000-0000-000000000002', role: 'agent' as const };
  afterEach(() => { db.mask = false; db.row = null; db.conversationQueries = 0; });

  it('answers a hit exactly like a miss, without looking the number up', async () => {
    db.mask = true;
    db.row = { id: 'c1', channel: 'whatsapp' };
    expect(await openByPhonePath(agent, '919876543210')).toBe('/inbox?compose=1');
    db.row = null;
    expect(await openByPhonePath(agent, '919876543210')).toBe('/inbox?compose=1');
    expect(db.conversationQueries).toBe(0);
  });

  it('still opens the chat for a member who is not masked', async () => {
    db.row = { id: 'c1', channel: 'whatsapp' };
    expect(await openByPhonePath(agent, '919876543210')).toBe(conversationInboxPath('whatsapp', ['whatsapp'], 'c1'));
    db.row = null;
    expect(await openByPhonePath(agent, '919876543210')).toBe('/inbox?compose=1');
  });
});
