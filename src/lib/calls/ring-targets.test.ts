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
