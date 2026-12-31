import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { assertFilterReferences, AudienceFilterError, compileAudienceFilter, parseAudienceFilter } from './filter';

const account = '00000000-0000-4000-8000-0000000000aa';
const filterOf = (condition: unknown) => parseAudienceFilter({ conditions: [condition] });
const sqlOf = (op: string, groups: string[]) => compileAudienceFilter(account, filterOf({ field: 'shop_rfm', op, groups }));
const noQuery = {} as TenantTransaction;
const stateRows = (rows: unknown[]) => ({ $queryRaw: async () => rows }) as unknown as TenantTransaction;

describe('best-customer group condition (v1.4-i)', () => {
  beforeEach(() => { vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('accepts one to eight known groups', () => {
    expect(filterOf({ field: 'shop_rfm', op: 'in_any', groups: ['champions'] }).conditions).toHaveLength(1);
    expect(filterOf({ field: 'shop_rfm', op: 'in_none', groups: ['champions', 'loyal', 'new', 'promising', 'at_risk', 'cant_lose', 'lost', 'big_spenders'] }).conditions).toHaveLength(1);
  });
  it.each<[string, unknown]>([
    ['no group', { field: 'shop_rfm', op: 'in_any', groups: [] }],
    ['an unknown group', { field: 'shop_rfm', op: 'in_any', groups: ['vip'] }],
    ['an unknown operator', { field: 'shop_rfm', op: 'has_any', groups: ['lost'] }],
    ['an extra key', { field: 'shop_rfm', op: 'in_any', groups: ['lost'], table: 'orders' }],
  ])('refuses %s', (_label, condition) => {
    expect(() => filterOf(condition)).toThrow(AudienceFilterError);
  });

  it('stays inside the account and binds the group names', () => {
    const sql = sqlOf('in_any', ['champions', 'lost']);
    expect(sql.sql.startsWith('c.account_id=')).toBe(true);
    expect(sql.sql).toContain('s.account_id=');
    expect(sql.sql).not.toMatch(/champions|lost|big_spender/);
    expect(sql.values).toEqual([account, account, account, 'champions', 'lost']);
    expect(sqlOf('in_none', ['lost']).sql).toMatch(/^c\.account_id=\?::uuid AND c\.archived_at IS NULL AND \(EXISTS\(SELECT 1 FROM commerce_rfm_state x WHERE x\.account_id=\?::uuid\) AND NOT EXISTS/);
  });
  it('reads the big-spender mark beside the group', () => {
    expect(sqlOf('in_any', ['big_spenders']).sql).toContain('s.big_spender');
    expect(sqlOf('in_any', ['big_spenders']).sql).not.toContain(' IN (');
    expect(sqlOf('in_any', ['loyal', 'big_spenders']).sql).toMatch(/s\.segment IN \(\?\) OR s\.big_spender/);
  });

  it('is refused until the groups are calculated', async () => {
    for (const op of ['in_any', 'in_none']) {
      const filter = filterOf({ field: 'shop_rfm', op, groups: ['lost'] });
      await expect(assertFilterReferences(stateRows([{}]), account, filter)).resolves.toBeUndefined();
      await expect(assertFilterReferences(stateRows([]), account, filter)).rejects.toThrow('not been calculated yet');
    }
  });
  it('matches nobody, and is refused, while the switch is off', async () => {
    const filter = filterOf({ field: 'shop_rfm', op: 'in_none', groups: ['lost'] });
    vi.stubEnv('RFM_SEGMENTS_ENABLED', '');
    for (const op of ['in_any', 'in_none']) expect(sqlOf(op, ['lost']).sql).toBe('c.account_id=?::uuid AND c.archived_at IS NULL AND FALSE');
    await expect(assertFilterReferences(noQuery, account, filter)).rejects.toThrow(AudienceFilterError);
  });
});
