import { describe, expect, it } from 'vitest';

import { parseDealMoves } from './ai-moves';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const move = (from: number, to: number, when: unknown = 'asks for the price') => ({ from_stage_id: id(from), to_stage_id: id(to), when });
const parse = (...moves: unknown[]) => parseDealMoves({ moves });

describe('parseDealMoves', () => {
  it('takes a list in its order, trims the text, and an empty list', () => {
    expect(parse(move(1, 2, '  asks   twice '), move(2, 1))).toEqual([move(1, 2, 'asks twice'), move(2, 1)]);
    expect(parse()).toEqual([]);
    expect(parse(move(1, 2, 'é'.repeat(160)))).toHaveLength(1);
    expect(parse(...Array.from({ length: 20 }, (_, i) => move(i, i + 1)))).toHaveLength(20);
  });

  it('refuses everything else whole', () => {
    for (const bad of [null, [], 'x', {}, { moves: {} }, { moves: [], pipeline_id: id(1) }]) expect(parseDealMoves(bad)).toBeNull();
    for (const bad of [move(1, 1), move(1, 2, ''), move(1, 2, '  '), move(1, 2, 'x'.repeat(161)), move(1, 2, 'a\nb'), move(1, 2, 5), { ...move(1, 2), status: 'won' },
      { ...move(1, 2), to_stage_id: 'won' }, { from_stage_id: id(1), to_stage_id: id(2) }, null]) expect(parse(bad), JSON.stringify(bad)).toBeNull();
    // The same step twice, also in capitals; a seventh step from one stage; a twenty-first step.
    expect(parse(move(1, 2), move(1, 2))).toBeNull();
    const upper = 'abcdefab-0000-4000-8000-000000000001';
    expect(parse({ ...move(1, 2), from_stage_id: upper }, { ...move(1, 2), from_stage_id: upper.toUpperCase() })).toBeNull();
    expect(parse(...Array.from({ length: 7 }, (_, i) => move(1, i + 2)))).toBeNull();
    expect(parse(...Array.from({ length: 21 }, (_, i) => move(i, i + 1)))).toBeNull();
  });
});
