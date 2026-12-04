import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { accountFilterSql, parseInstagramAccountFilter } from './account-filter';

describe('parseInstagramAccountFilter', () => {
  it('keeps a well-formed id (lowercased) and reads anything else as every account', () => {
    expect(parseInstagramAccountFilter('33333333-3333-4333-8333-33333333ABCD')).toBe('33333333-3333-4333-8333-33333333abcd');
    expect(parseInstagramAccountFilter(null)).toBeNull();
    expect(parseInstagramAccountFilter('')).toBeNull();
    expect(parseInstagramAccountFilter('all')).toBeNull();
    expect(parseInstagramAccountFilter("x' OR 1=1 --")).toBeNull();
  });
});

describe('accountFilterSql', () => {
  it('binds the id as a parameter, never as SQL text', () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const sql = accountFilterSql(Prisma.sql`c.instagram_account_id`, id);
    expect(sql.sql).toBe('AND c.instagram_account_id = ?::uuid');
    expect(sql.values).toEqual([id]);
    expect(accountFilterSql(Prisma.sql`c.instagram_account_id`, null).sql).toBe('');
  });
});
