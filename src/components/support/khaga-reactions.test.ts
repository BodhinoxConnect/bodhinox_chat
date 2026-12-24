// Khaga's mood rotation (khaga-reactions.ts): each arrival and each click picks another mood at random,
// never the one he has now, and every mood can come up.
import { describe, expect, it } from 'vitest';
import { nextAction } from './khaga-actions';
import { nextMood } from './khaga-reactions';
import { KHAGA_MOODS } from './khaga-sun-3d';

describe('nextMood', () => {
  it('never repeats the current mood, whatever the dice say', () => {
    for (const now of KHAGA_MOODS)
      for (const roll of [0, 0.2, 0.5, 0.75, 0.999999, 1])
        expect(nextMood(now, () => roll)).not.toBe(now);
  });

  it('reaches every other mood from each mood', () => {
    for (const now of KHAGA_MOODS) {
      const seen = new Set([0, 0.25, 0.5, 0.75].map((roll) => nextMood(now, () => roll)));
      expect([...seen].sort()).toEqual(KHAGA_MOODS.filter((m) => m !== now).sort());
    }
  });

  it('only ever picks one of the five moods', () => {
    let m = nextMood('happy');
    for (let i = 0; i < 50; i++) {
      expect(KHAGA_MOODS).toContain(m);
      const next = nextMood(m);
      expect(next).not.toBe(m);
      m = next;
    }
  });
});

describe('nextAction', () => {
  it('never repeats his last move, in any mood', () => {
    for (const mood of KHAGA_MOODS) {
      let last = nextAction(mood, null);
      for (const roll of [0, 0.3, 0.6, 0.999999, 1]) {
        const next = nextAction(mood, last, false, () => roll);
        expect(next).not.toBe(last);
        last = next;
      }
    }
  });

  it('keeps to small moves while the member types', () => {
    for (const roll of [0, 0.5, 1]) expect(['nod', 'lookAround']).toContain(nextAction('funny', 'hop', true, () => roll));
  });
});
