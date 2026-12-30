// The Sales report's figures without a database: people lines, and stages read from the recorded moves.
import { describe, expect, it } from 'vitest';

import type { DealStageMove } from '@/lib/events/store';
import { peopleOf, stageFigures, type CreatedDeal } from './sales';
import { salesReportsEnabled } from './sales-config';

const HOUR = 3_600_000;
const T0 = Date.UTC(2027, 0, 10);
const since = new Date(T0 - 24 * HOUR);
const at = (hours: number) => new Date(T0 + hours * HOUR);
const STAGES = [{ id: 'new', name: 'New' }, { id: 'offer', name: 'Offer' }, { id: 'deal', name: 'Deal' }];
const deal = (id: string, stage_id: string, status: CreatedDeal['status'] = 'open', created_at = at(0), has_contact = true): CreatedDeal => ({ id, stage_id, status, created_at, has_contact });
const move = (deal_id: string, from: string | null, to: string, hours: number): DealStageMove => ({ deal_id, from_stage_id: from, to_stage_id: to, at: at(hours) });
const run = (deals: CreatedDeal[], moves: DealStageMove[] = [], other: string[] = []) => {
  const { stages, unknown } = stageFigures(deals, moves, STAGES, new Set(other), since);
  return { unknown, stages: Object.fromEntries(stages.map(({ key, reached, moved, medianSeconds, open, closed }) => [key, { reached, moved, medianSeconds, open, closed }])) };
};
const none = { reached: 0, moved: 0, medianSeconds: null, open: 0, closed: 0 };

describe('stage figures', () => {
  it('starts in the current stage when the deal never moved, and tells open from closed', () => {
    expect(run([deal('1', 'new'), deal('2', 'new', 'won'), deal('3', 'new', 'lost')])).toEqual({
      unknown: 0, stages: { new: { ...none, reached: 3, open: 1, closed: 2 }, offer: none, deal: none } });
  });

  it('counts the later stage and not the one that was jumped over', () => {
    expect(run([deal('1', 'deal')], [move('1', 'new', 'deal', 2)]).stages).toEqual({
      new: { ...none, reached: 1, moved: 1, medianSeconds: 7200 }, offer: none, deal: { ...none, reached: 1, open: 1 } });
  });

  it('adds both stays of a deal that returned, once it left again', () => {
    const back = [move('1', 'new', 'offer', 1), move('1', 'offer', 'new', 2)];
    // Back in New and still there: no time yet for New.
    expect(run([deal('1', 'new')], back).stages).toMatchObject({ new: { reached: 1, moved: 0, medianSeconds: null, open: 1 }, offer: { reached: 1, medianSeconds: 3600 } });
    expect(run([deal('1', 'deal')], [...back, move('1', 'new', 'deal', 5)]).stages.new).toMatchObject({ reached: 1, moved: 1, medianSeconds: 4 * 3600 });
  });

  it('takes the middle value, not the average', () => {
    const deals = ['1', '2', '3', '4'].map((id) => deal(id, 'offer'));
    const moves = [1, 2, 4, 100].map((h, i) => move(String(i + 1), 'new', 'offer', h));
    expect(run(deals, moves).stages.new.medianSeconds).toBe(3 * 3600);
    expect(run(deals.slice(0, 3), moves).stages.new.medianSeconds).toBe(2 * 3600);
  });

  it('puts deleted stages on one line, and only when there are any', () => {
    expect(run([deal('1', 'offer')], [move('1', 'gone1', 'gone2', 1), move('1', 'gone2', 'offer', 3)]).stages.deleted).toEqual({ ...none, reached: 1, moved: 1, medianSeconds: 3 * 3600 });
    expect(run([deal('1', 'offer')]).stages).not.toHaveProperty('deleted');
  });

  it('counts a deal without a complete history as not known, never as zero time', () => {
    const old = deal('1', 'offer', 'open', new Date(since.getTime() - 1));
    expect(run([old], [move('1', 'new', 'offer', 1)])).toEqual({ unknown: 1, stages: { new: none, offer: none, deal: none } });
    // The last known move does not end in the current stage; a move in between is missing; a stage is not recorded.
    expect(run([deal('1', 'deal')], [move('1', 'new', 'offer', 1)]).unknown).toBe(1);
    expect(run([deal('1', 'deal')], [move('1', 'new', 'offer', 1), move('1', 'new', 'deal', 2)]).unknown).toBe(1);
    expect(run([deal('1', 'offer')], [move('1', null, 'offer', 1)]).unknown).toBe(1);
    // No contact: its moves may have been erased with it. A recorded move is still used.
    expect(run([deal('1', 'offer', 'open', at(0), false)])).toEqual({ unknown: 1, stages: { new: none, offer: none, deal: none } });
    expect(run([deal('1', 'offer', 'open', at(0), false)], [move('1', 'new', 'offer', 1)]).unknown).toBe(0);
    // It came from another pipeline.
    expect(run([deal('1', 'offer')], [move('1', 'elsewhere', 'offer', 1)], ['elsewhere']).unknown).toBe(1);
  });
});

describe('people', () => {
  const row = (owner: string | null, status: 'won' | 'lost', count: number, total: number, currency = 'INR', member = owner !== null) =>
    ({ owner, member, name: member ? `Name ${owner}` : null, status, currency, count, total });

  it('keeps currencies apart, and unassigned and former people on lines of their own', () => {
    const people = peopleOf([
      row(null, 'won', 9, 90), row('x', 'won', 1, 10, 'INR', false), row('y', 'lost', 1, 5, 'INR', false),
      row('a', 'won', 1, 100), row('a', 'won', 1, 7, 'USD'), row('a', 'lost', 1, 3), row('b', 'won', 3, 30),
    ]);
    expect(people.map((p) => [p.key, p.name, p.won, p.lost, p.winRate])).toEqual([
      ['b', 'Name b', 3, 0, 100], ['a', 'Name a', 2, 1, 67], ['unassigned', null, 9, 0, 100], ['former', null, 1, 1, 50]]);
    expect(people[1].value).toEqual([{ currency: 'INR', count: 1, total: 100 }, { currency: 'USD', count: 1, total: 7 }]);
  });
});

it('is on only for exactly "true"', () => {
  expect([undefined, '', '1', 'TRUE', 'true'].map((v) => salesReportsEnabled({ SALES_REPORTS_ENABLED: v }))).toEqual([false, false, false, false, true]);
});
