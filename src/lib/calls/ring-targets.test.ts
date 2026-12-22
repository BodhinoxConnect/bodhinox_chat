import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { RING_ACK_SECONDS } from './limits';
import { assigneeReadySql, eligibleMemberSql, redirectReadySql, ringsFor } from './ring-targets';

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

describe('ring acknowledgement (fix-j)', () => {
  const ack = /AND \((c\.\w+) > now\(\) - make_interval\(secs => \?::int\)\s+OR el_mp\.last_seen_at > now\(\) - make_interval\(secs => \?::int\)\)/;
  const since = (sql: Prisma.Sql) => sql.sql.match(ack)?.[1];
  const acks = (sql: Prisma.Sql) => sql.values.filter((value) => value === RING_ACK_SECONDS).length;

  it('is needed from the assignee since the call started, and from a sent-to teammate since it was sent', () => {
    expect(since(assigneeReadySql('cv', 'c'))).toBe('c.started_at');
    expect(since(redirectReadySql('c'))).toBe('c.updated_at');
    expect(acks(assigneeReadySql('cv', 'c'))).toBe(2);
    expect(acks(redirectReadySql('c'))).toBe(2);
  });
  it('is not part of who a call can be sent to or who can be invited', () => {
    for (const online of [true, false]) {
      const sql = eligibleMemberSql(Prisma.sql`tm.user_id`, 'c', { online });
      expect(since(sql)).toBeUndefined();
      expect(acks(sql)).toBe(0);
    }
  });
});
