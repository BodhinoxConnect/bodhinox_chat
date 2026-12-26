// v3.0-d: the rule sheet's contact conditions, from rows to the request and back.
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { ContactFieldCondition } from '@/lib/inbox/routing-contract';
import { conditionsComplete, fieldRowsComplete, toFieldConditions, toFieldRows } from './routing-rules-card';

const ID = '11111111-1111-4111-8111-111111111111';

it('turns stored conditions into rows and back unchanged', () => {
  const stored: ContactFieldCondition[] = [{ field: 'city', op: 'equals', value: 'pune' }, { custom_field_id: ID, op: 'is_set' }];
  expect(toFieldConditions(toFieldRows(stored))).toEqual(stored);
  expect(toFieldRows(undefined)).toEqual([]);
});
it('leaves the value out where the comparison has none', () => {
  expect(toFieldConditions([{ field: 'email', op: 'is_not_set', value: 'left over' }])).toEqual([{ field: 'email', op: 'is_not_set' }]);
});
it('asks for a value before saving', () => {
  expect(fieldRowsComplete([{ field: 'city', op: 'equals', value: ' ' }])).toBe(false);
  expect(fieldRowsComplete([{ field: 'phone', op: 'contains', value: 'abc' }])).toBe(false);
  expect(fieldRowsComplete([{ field: 'phone', op: 'contains', value: '+91' }, { field: 'city', op: 'is_set', value: '' }])).toBe(true);
});
it('does not save an added words or tags condition that is empty: the rule would match every chat', () => {
  expect(conditionsComplete(['keywords'], [], [])).toBe(false);
  expect(conditionsComplete(['tags', 'hours'], [], [])).toBe(false);
  expect(conditionsComplete(['keywords', 'tags'], ['refund'], [ID])).toBe(true);
  expect(conditionsComplete([], [], [])).toBe(true);
});
