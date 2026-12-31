import { describe, expect, it } from 'vitest';
import type { Notification } from '@/types';
import { applyAlertEvent, mergeAlerts, olderThan, takePage, type AlertCursor } from './alert-pages';

const alert = (id: string, created_at: string, over: Partial<Notification> = {}) => ({ id, created_at, type: 'mention', title: id, ...over }) as Notification;
const ids = (rows: Notification[]) => rows.map((n) => n.id);
const at = (micros: string) => `2026-12-01T10:00:00.${micros}+00:00`;

describe('alert pages', () => {
  it('reads every alert once, also when several came in the same microsecond', () => {
    const all = mergeAlerts([], ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) => alert(id, i < 5 ? at('123456') : at('1234'))));
    expect(ids(all)).toEqual(['e', 'd', 'c', 'b', 'a', 'g', 'f']);
    let next: AlertCursor | null = null;
    let seen: Notification[] = [];
    do {
      const from: number = next ? all.findIndex((n) => n.id === next!.id) + 1 : 0;
      const page = takePage(all.slice(from, from + 3), 2);
      seen = mergeAlerts(seen, page.rows);
      next = page.next;
    } while (next);
    expect(ids(seen)).toEqual(ids(all));
  });

  it('says there is more only when there is', () => {
    const rows = [alert('b', at('2')), alert('a', at('1'))];
    expect(takePage(rows, 2).next).toBeNull();
    expect(takePage(rows, 1)).toMatchObject({ rows: [{ id: 'b' }], next: { id: 'b' } });
    expect(takePage([], 2)).toEqual({ rows: [], next: null });
  });

  it('asks for the same time with a smaller id, or an earlier time', () => {
    expect(olderThan({ id: 'x', created_at: at('123456') })).toBe(`created_at.lt.${at('123456')},and(created_at.eq.${at('123456')},id.lt.x)`);
  });
});

describe('live changes', () => {
  const rows = [alert('c', at('3')), alert('a', at('1'))];

  it('adds a new alert once, and never to the archive', () => {
    const event = { eventType: 'INSERT', new: alert('d', at('4')) };
    const once = applyAlertEvent(rows, event, 'active', null);
    expect(ids(once)).toEqual(['d', 'c', 'a']);
    expect(applyAlertEvent(once, event, 'active', null)).toBe(once);
    expect(applyAlertEvent(rows, event, 'archived', null)).toBe(rows);
  });

  it('moves an alert archived elsewhere from the list to its place in the archive', () => {
    const event = { eventType: 'UPDATE', new: alert('b', at('2'), { read_at: at('5'), archived_at: at('5') }) };
    expect(ids(applyAlertEvent([rows[0], alert('b', at('2')), rows[1]], event, 'active', null))).toEqual(['c', 'a']);
    expect(ids(applyAlertEvent(rows, event, 'archived', null))).toEqual(['c', 'b', 'a']);
    // Older than the pages read so far: "Show older" brings it.
    expect(applyAlertEvent([rows[0]], event, 'archived', rows[0])).toEqual([rows[0]]);
  });

  it('marks as read in place, deletes, and leaves the list as it was without the switch', () => {
    expect(applyAlertEvent(rows, { eventType: 'UPDATE', new: { id: 'a', read_at: at('5') } }, 'active', null)[1]).toMatchObject({ id: 'a', title: 'a', read_at: at('5') });
    expect(applyAlertEvent(rows, { eventType: 'UPDATE', new: alert('b', at('2')) }, 'active', null)).toBe(rows);
    expect(ids(applyAlertEvent(rows, { eventType: 'DELETE', old: { id: 'a' } }, 'active', null))).toEqual(['c']);
    expect(ids(applyAlertEvent(rows, { eventType: 'UPDATE', new: alert('a', at('1'), { archived_at: at('5') }) }, 'all', null))).toEqual(['c', 'a']);
  });
});
