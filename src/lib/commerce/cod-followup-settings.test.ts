import { describe, expect, it } from 'vitest';
import { CodFollowupError, parseCodFollowupInput } from './cod-followup-settings';

const input = { enabled: true, reminder_gap_minutes: 120, final_gap_minutes: 720, auto_cancel: false };

describe('parseCodFollowupInput (v3.1-f)', () => {
  it('takes every value inside the limits, and nothing else from the body', () => {
    for (const edge of [{ reminder_gap_minutes: 15 }, { reminder_gap_minutes: 2880 }, { final_gap_minutes: 30 }, { final_gap_minutes: 4320 }, { auto_cancel: true }])
      expect(parseCodFollowupInput({ ...input, ...edge, account_id: 'x' })).toEqual({ ...input, ...edge });
  });

  it('refuses anything out of range, missing or of another type', () => {
    const bad = [{ reminder_gap_minutes: 14 }, { reminder_gap_minutes: 2881 }, { final_gap_minutes: 29 }, { final_gap_minutes: 4321 }, { final_gap_minutes: 60.5 },
      { reminder_gap_minutes: '120' }, { reminder_gap_minutes: undefined }, { final_gap_minutes: null }, { enabled: 1 }, { enabled: undefined }, { auto_cancel: 'true' }];
    for (const patch of bad) expect(() => parseCodFollowupInput({ ...input, ...patch }), JSON.stringify(patch)).toThrow(CodFollowupError);
    for (const raw of [null, undefined, 'x', [input]]) expect(() => parseCodFollowupInput(raw)).toThrow(CodFollowupError);
  });
});
