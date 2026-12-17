import { describe, expect, it } from 'vitest';
import { isStale, justSynced, parseCached } from './record-panel';

const NOW = new Date('2026-12-18T10:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const cached = (extra: Record<string, string | null> = {}) => parseCached({ v: 1, core: { name: 'Asha' }, extra, error: null, tried_at: NOW.toISOString() });

describe('the stored copy of a CRM record (v2.1-h)', () => {
  it('reads what we wrote and counts anything else as never read', () => {
    expect(cached()).toMatchObject({ core: { name: 'Asha', owner: null }, extra: {}, error: null });
    for (const bad of [null, 'x', [], { v: 2, core: {}, extra: {} }, { v: 1, core: null, extra: {} }, { v: 1, core: {}, extra: [] }])
      expect(parseCached(bad)).toBeNull();
    expect(parseCached({ v: 1, core: { name: { evil: 1 } }, extra: { a: 5 }, error: 'drop table', tried_at: 'soon' }))
      .toMatchObject({ core: { name: null }, extra: { a: '5' }, error: null, tried_at: null });
  });

  it('is stale when never read, over 15 minutes old, or a chosen field is missing', () => {
    const chosen = [{ name: 'size', label: 'Size' }];
    expect(isStale(cached(), null, [], NOW)).toBe(true);
    expect(isStale(cached(), ago(16 * 60_000), [], NOW)).toBe(true);
    expect(isStale(cached(), ago(14 * 60_000), [], NOW)).toBe(false);
    expect(isStale(cached(), ago(60_000), chosen, NOW)).toBe(true);
    expect(isStale(cached({ size: null }), ago(60_000), chosen, NOW)).toBe(false);
    expect(isStale(null, ago(60_000), [], NOW)).toBe(true);
  });

  it('a second job right after a good read calls nobody', () => {
    expect(justSynced(cached(), ago(10_000), [], NOW)).toBe(true);
    expect(justSynced(cached(), ago(30_000), [], NOW)).toBe(false);
    expect(justSynced(cached(), ago(10_000), [{ name: 'size', label: 'Size' }], NOW)).toBe(false);
  });
});
