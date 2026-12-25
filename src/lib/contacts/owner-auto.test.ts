import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TenantTransaction } from '@/lib/db/tenant';
import { contactOwnerAutoEnabled, ownerFromAssignment } from './owner-auto';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CHAT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

/** Records each statement; `fail` throws on the one that contains it. */
function fakeTx(fail?: string) {
  const seen: string[] = [];
  const run = async (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    seen.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
    if (fail && sql.includes(fail)) throw Object.assign(new Error('customer text'), { code: '42501' });
    return sql.includes('lock_timeout') ? [{ before: '0' }] : sql.includes('UPDATE contacts') ? [{ id: CHAT }] : 0;
  };
  return { seen, tx: { $executeRaw: run, $queryRaw: run } as unknown as TenantTransaction };
}

describe('ownerFromAssignment', () => {
  beforeEach(() => { vi.stubEnv('CONTACT_OWNER_AUTO_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('is on for exactly "true"', () => {
    expect(contactOwnerAutoEnabled({ CONTACT_OWNER_AUTO_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE']) expect(contactOwnerAutoEnabled({ CONTACT_OWNER_AUTO_ENABLED: value })).toBe(false);
  });
  it('runs no query with the switch off, no chats or a bad id', async () => {
    const { tx, seen } = fakeTx();
    expect(await ownerFromAssignment(tx, { accountId: ACCOUNT }, [], USER)).toEqual([]);
    expect(await ownerFromAssignment(tx, { accountId: ACCOUNT }, [CHAT], 'x')).toEqual([]);
    expect(await ownerFromAssignment(tx, { accountId: ACCOUNT }, ['x'], USER)).toEqual([]);
    vi.stubEnv('CONTACT_OWNER_AUTO_ENABLED', '');
    expect(await ownerFromAssignment(tx, { accountId: ACCOUNT }, [CHAT], USER)).toEqual([]);
    expect(seen).toEqual([]);
  });
  it.each(['UPDATE contacts', 'INSERT INTO contact_activity'])('undoes only its own work when "%s" fails, and logs no message', async (fail) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { tx, seen } = fakeTx(fail);
    expect(await ownerFromAssignment(tx, { accountId: ACCOUNT }, [CHAT], USER)).toEqual([]);
    expect(seen[0]).toBe('SAVEPOINT owner_auto');
    expect(seen.at(-1)).toBe('ROLLBACK TO SAVEPOINT');
    expect(JSON.stringify(log.mock.calls)).not.toContain('customer text');
  });
});
