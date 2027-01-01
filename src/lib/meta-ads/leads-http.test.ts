import { afterEach, expect, it, vi } from 'vitest';

import type { CustomRole } from '@/lib/auth/custom-roles';
import { leadDealsOf } from './leads-http';
import { parseLeadsFilter } from './leads';

const STAGE = '33333333-3333-4333-8333-333333333333';
const of = (stage: string | null, deals?: 'none' | 'viewer') => {
  const customRole = deals && ({ id: 'r', name: 'r', baseRole: 'agent', access: { ads: 'agent', deals }, restricted: [] } satisfies CustomRole);
  return leadDealsOf({ role: 'agent', ...(customRole && { customRole }) }, new URLSearchParams(stage === null ? {} : { stage }));
};
afterEach(() => vi.unstubAllEnvs());

it('gives deals only while the switch is exactly "true"', () => {
  for (const value of ['', 'TRUE', '1']) {
    vi.stubEnv('AD_LEAD_DEALS_ENABLED', value);
    expect(of(null)).toBeUndefined();
    expect(() => of('none')).toThrow('stage');
  }
  vi.stubEnv('AD_LEAD_DEALS_ENABLED', 'true');
  expect(of(null)).toEqual({ stage: null });
  expect(of('none')).toEqual({ stage: 'none' });
  expect(of(STAGE)).toEqual({ stage: STAGE });
});

it('refuses a malformed stage, and any stage without access to Deals', () => {
  vi.stubEnv('AD_LEAD_DEALS_ENABLED', 'true');
  for (const stage of ['won', `${STAGE}'`, 'None']) expect(() => of(stage)).toThrow('stage');
  expect(of(null, 'none')).toBeUndefined();
  for (const stage of ['none', STAGE]) expect(() => of(stage, 'none')).toThrow(/no access/);
  expect(of(STAGE, 'viewer')).toEqual({ stage: STAGE });
});

it('never comes from the plain filter, which other routes read without asking for Deals', () => {
  expect(parseLeadsFilter(new URLSearchParams({ stage: STAGE, deals: 'x' }))).not.toHaveProperty('deals');
});
