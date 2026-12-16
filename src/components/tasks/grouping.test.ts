import { describe, expect, it } from 'vitest';
import { dueDay, groupTasks } from './grouping';

const IST = 'Asia/Kolkata';
const day = (d: string) => ({ due_at: `${d}T00:00:00.000Z` });

describe('groupTasks', () => {
  it('splits by the workspace calendar day, not the UTC one', () => {
    // 20:00 UTC on the 17th is already the 18th in India.
    const now = new Date('2026-12-17T20:00:00Z');
    const tasks = [day('2026-12-17'), day('2026-12-18'), day('2026-12-19'), { due_at: null }];
    expect(groupTasks(tasks, now, IST).map((g) => [g.group, g.tasks])).toEqual([
      ['overdue', [tasks[0]]], ['today', [tasks[1]]], ['upcoming', [tasks[2]]], ['noDate', [tasks[3]]]]);
    expect(groupTasks(tasks, now, 'America/New_York').map((g) => [g.group, g.tasks.length])).toEqual([['today', 1], ['upcoming', 2], ['noDate', 1]]);
  });
  it('keeps the order inside a group and leaves empty groups out', () => {
    const a = { id: 'a', due_at: null }, b = { id: 'b', due_at: null };
    expect(groupTasks([a, b], new Date(), IST)).toEqual([{ group: 'noDate', tasks: [a, b] }]);
    expect(groupTasks([], new Date(), IST)).toEqual([]);
  });
  it('reads a picked day as that day everywhere and a set time in the zone', () => {
    expect(dueDay('2026-12-17T00:00:00.000Z', 'America/New_York')).toBe('2026-12-17');
    expect(dueDay('2026-12-17T19:00:00.000Z', IST)).toBe('2026-12-18');
  });
});
