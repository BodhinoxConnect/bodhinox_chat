import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accountFilterKey,
  parseAccountFilter,
  readAccountFilter,
  withoutStaleIds,
  writeAccountFilter,
} from './account-filter-storage';

const NUMBER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('remembered inbox account filter', () => {
  it('stores per inbox and reads back', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);
    writeAccountFilter('all', { numberId: NUMBER, instagramAccountId: 'none' });
    expect(storage.map.has(accountFilterKey('all'))).toBe(true);
    expect(accountFilterKey('all')).toBe('wacrm:inbox:account-filter:all');
    expect(readAccountFilter('all')).toEqual({ numberId: NUMBER, instagramAccountId: 'none' });
    expect(readAccountFilter('whatsapp')).toEqual({ numberId: null, instagramAccountId: null });
    // Clearing both removes the key.
    writeAccountFilter('all', { numberId: null, instagramAccountId: null });
    expect(storage.map.size).toBe(0);
  });

  it('reads junk as all, and a channel inbox keeps only its own filter', () => {
    expect(parseAccountFilter('{not json', 'all')).toEqual({ numberId: null, instagramAccountId: null });
    expect(parseAccountFilter('[1]', 'all')).toEqual({ numberId: null, instagramAccountId: null });
    expect(parseAccountFilter(JSON.stringify({ numberId: 'drop table', instagramAccountId: 7 }), 'all'))
      .toEqual({ numberId: null, instagramAccountId: null });
    const both = JSON.stringify({ numberId: NUMBER, instagramAccountId: ACCOUNT });
    expect(parseAccountFilter(both, 'instagram')).toEqual({ numberId: null, instagramAccountId: ACCOUNT });
    expect(parseAccountFilter(both, 'whatsapp')).toEqual({ numberId: NUMBER, instagramAccountId: null });
  });

  it('drops a stale id once the lists load, keeps it while they are loading', () => {
    const stored = { numberId: GONE, instagramAccountId: GONE };
    expect(withoutStaleIds(stored, [], [])).toEqual(stored);
    expect(withoutStaleIds(stored, [NUMBER], [ACCOUNT])).toEqual({ numberId: null, instagramAccountId: null });
    expect(withoutStaleIds({ numberId: NUMBER, instagramAccountId: 'none' }, [NUMBER], [ACCOUNT]))
      .toEqual({ numberId: NUMBER, instagramAccountId: 'none' });
  });

  it('survives a storage that throws', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    expect(readAccountFilter('all')).toEqual({ numberId: null, instagramAccountId: null });
    expect(() => writeAccountFilter('all', { numberId: NUMBER, instagramAccountId: null })).not.toThrow();
  });
});
