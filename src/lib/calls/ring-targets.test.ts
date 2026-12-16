import { describe, expect, it } from 'vitest';
import { ringsFor } from './ring-targets';

describe('ringsFor', () => {
  it('rings only the assignee when the assignee is ready', () => {
    expect(ringsFor({ userId: 'a', assigneeId: 'a', assigneeReady: true })).toBe(true);
    expect(ringsFor({ userId: 'b', assigneeId: 'a', assigneeReady: true })).toBe(false);
  });

  it('rings everyone when the assignee is not ready, or there is no assignee or conversation', () => {
    expect(ringsFor({ userId: 'b', assigneeId: 'a', assigneeReady: false })).toBe(true);
    expect(ringsFor({ userId: 'a', assigneeId: 'a', assigneeReady: false })).toBe(true);
    expect(ringsFor({ userId: 'b', assigneeId: null, assigneeReady: false })).toBe(true);
  });
});

describe('a call sent to teammates (v2.0-h)', () => {
  const base = { assigneeId: 'a', assigneeReady: true };
  it('rings only for the teammates it was sent to, while one of them can take it', () => {
    expect(ringsFor({ ...base, userId: 'c', ringUserIds: ['b', 'c'], redirectReady: true })).toBe(true);
    expect(ringsFor({ ...base, userId: 'a', ringUserIds: ['b', 'c'], redirectReady: true })).toBe(false);
  });
  it('falls back to the normal rule when none of them can, or the list is empty', () => {
    for (const sent of [{ ringUserIds: ['b'], redirectReady: false }, { ringUserIds: [], redirectReady: true }, { ringUserIds: null, redirectReady: false }]) {
      expect(ringsFor({ ...base, userId: 'a', ...sent })).toBe(true);
      expect(ringsFor({ ...base, userId: 'b', ...sent })).toBe(false);
    }
  });
});
