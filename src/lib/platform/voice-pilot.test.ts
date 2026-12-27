// The pilot's rates and states (ca3-f), on their edges. No database.
import { describe, expect, it } from 'vitest';
import type { VoicePilotFigure } from '@/types/platform';
import type { VoicePilotCounts, VoicePilotRow } from './db';
import { pilotWorkspace } from './voice-pilot';

const NOTHING: VoicePilotCounts = { language: 'hi-IN', calls: 0, delay_calls: 0, delay_p50_ms: null, delay_p95_ms: null, timed_calls: 0, our_seconds: 0, provider_calls: 0,
  provider_seconds: 0, checks: 0, opening_ok: 0, task_done: 0, task_not_done: 0, asked: 0, captured: 0, written: 0, written_right: 0, opt_out_honoured: 0, opt_out_missed: 0,
  opt_outs_voice: 0, opt_outs_key: 0 };
const row = (over: Partial<VoicePilotRow> = {}): VoicePilotRow => ({ accountId: 'a', accountName: 'Acme', complaintsOperator: 0, complaintsAuthority: 0, optOutsVoiceOther: 0,
  optOutsKeyOther: 0, languages: [], ...over });
const all = (counts: Partial<VoicePilotCounts>) => pilotWorkspace(row({ languages: [{ ...NOTHING, ...counts }] })).languages[0].figures;
const one = (figure: VoicePilotFigure['figure'], counts: Partial<VoicePilotCounts>) => {
  const { value, state } = all(counts).find((f) => f.figure === figure)!;
  return [value, state];
};
const tasks = (done: number, of: number) => ({ task_done: done, task_not_done: of - done });
const wishes = (honoured: number, of: number) => ({ opt_out_honoured: honoured, opt_out_missed: of - honoured });

describe('the figures of a pilot', () => {
  it('0 of 0 is no figure and too few, for each of the eight', () => {
    expect(all({}).map(({ figure, value, state }) => [figure, value, state])).toEqual(
      ['delayP50', 'delayP95', 'opening', 'task', 'captured', 'written', 'optOut', 'minutes'].map((figure) => [figure, null, 'few']));
  });

  it('19 are too few however good or bad they are, 20 are enough', () => {
    const cases: [VoicePilotFigure['figure'], (n: number, good: boolean) => Partial<VoicePilotCounts>][] = [
      ['delayP50', (n, good) => ({ calls: 50, delay_calls: n, delay_p50_ms: good ? 500 : 5000 })],
      ['delayP95', (n, good) => ({ calls: 50, delay_calls: n, delay_p95_ms: good ? 500 : 5000 })],
      ['task', (n, good) => ({ calls: 50, checks: 50, ...tasks(good ? n : 0, n) })],
      ['captured', (n, good) => ({ calls: 50, checks: 50, asked: n, captured: good ? n : 0 })],
      ['written', (n, good) => ({ calls: 50, checks: 50, written: n, written_right: good ? n : 0 })],
      ['minutes', (n, good) => ({ calls: 50, timed_calls: n, provider_calls: 50, our_seconds: good ? 1000 : 1, provider_seconds: 1000 })],
      ['minutes', (n, good) => ({ calls: 50, timed_calls: 50, provider_calls: n, our_seconds: good ? 1000 : 1, provider_seconds: 1000 })],
    ];
    for (const [figure, counts] of cases)
      expect([one(figure, counts(19, true)), one(figure, counts(19, false)), one(figure, counts(20, true)), one(figure, counts(20, false))].map(([, state]) => state), figure)
        .toEqual(['few', 'few', 'good', 'below']);
  });

  it('where the target is 100%, one miss is enough to miss it; without a miss 20 are needed', () => {
    for (const [right, of, wanted] of [[0, 0, [null, 'few']], [0, 1, [0, 'below']], [1, 1, [100, 'few']], [18, 19, [94.7, 'below']], [19, 19, [100, 'few']], [19, 20, [95, 'below']], [20, 20, [100, 'good']]] as const) {
      expect(one('opening', { calls: 50, checks: of, opening_ok: right }), `${right} of ${of}`).toEqual(wanted);
      expect(one('optOut', { calls: 50, checks: 50, ...wishes(right, of) }), `${right} of ${of}`).toEqual(wanted);
    }
  });

  it('exactly on the target is good, the smallest step past it is not, and is not shown as if it were', () => {
    const delay = { calls: 20, delay_calls: 20 }, minutes = { calls: 20, timed_calls: 20, provider_calls: 20 };
    expect([one('delayP50', { ...delay, delay_p50_ms: 1000 }), one('delayP50', { ...delay, delay_p50_ms: 1001 })]).toEqual([[1000, 'good'], [1001, 'below']]);
    expect([one('delayP95', { ...delay, delay_p95_ms: 2000 }), one('delayP95', { ...delay, delay_p95_ms: 2001 })]).toEqual([[2000, 'good'], [2001, 'below']]);
    expect([one('written', { written: 20, written_right: 19 }), one('written', { written: 10_000, written_right: 9499 })]).toEqual([[95, 'good'], [94.9, 'below']]);
    expect([one('captured', { asked: 20, captured: 17 }), one('captured', { asked: 10_000, captured: 8499 })]).toEqual([[85, 'good'], [84.9, 'below']]);
    expect([one('task', tasks(16, 20)), one('task', tasks(7999, 10_000))]).toEqual([[80, 'good'], [79.9, 'below']]);
    expect([one('opening', { checks: 5000, opening_ok: 5000 }), one('opening', { checks: 5000, opening_ok: 4999 })]).toEqual([[100, 'good'], [99.9, 'below']]);
    expect([one('optOut', wishes(20, 20)), one('optOut', wishes(4999, 5000))]).toEqual([[100, 'good'], [99.9, 'below']]);
    for (const [ours, wanted] of [[9700, [3, 'good']], [10_300, [3, 'good']], [9699, [3.1, 'below']], [10_301, [3.1, 'below']]] as const)
      expect(one('minutes', { ...minutes, our_seconds: ours, provider_seconds: 10_000 }), String(ours)).toEqual(wanted);
  });

  it('no reply time, or no second of the phone company, is never good', () => {
    expect(one('delayP50', { calls: 20, delay_calls: 20 })).toEqual([null, 'below']);
    for (const our_seconds of [0, 100]) expect(one('minutes', { calls: 20, timed_calls: 20, provider_calls: 20, our_seconds })).toEqual([null, 'below']);
  });

  it('Telugu has two targets of its own; English and a language we do not know have those of Hindi', () => {
    const target = (language: string | null) => Object.fromEntries(all({ language }).map((f) => [f.figure, f.target]));
    const usual = { delayP50: 1000, delayP95: 2000, opening: 100, task: 80, captured: 85, written: 95, optOut: 100, minutes: 3 };
    for (const language of ['hi-IN', 'en-IN', 'ta-IN', 'toString', null]) expect(target(language), String(language)).toEqual(usual);
    expect(target('te-IN')).toEqual({ ...usual, task: 70, captured: 75 });
    const counts = { asked: 20, captured: 15, ...tasks(14, 20) };
    for (const [language, state] of [['te-IN', 'good'], ['hi-IN', 'below'], [null, 'below']] as const)
      expect([one('captured', { language, ...counts }), one('task', { language, ...counts })]).toEqual([[75, state], [70, state]]);
    expect(one('captured', { language: 'te-IN', asked: 20, captured: 14 })).toEqual([70, 'below']);
    expect(one('task', { language: 'te-IN', ...tasks(13, 20) })).toEqual([65, 'below']);
  });

  it('one complaint misses the target however few calls there were; none is good only after 20 calls, of all languages together', () => {
    const state = (over: Partial<VoicePilotRow>, ...calls: number[]) => pilotWorkspace(row({ ...over, languages: calls.map((n) => ({ ...NOTHING, calls: n })) })).complaintsState;
    expect([state({}), state({}, 19), state({}, 12, 8), state({ complaintsOperator: 1 }), state({ complaintsAuthority: 1 }, 100)]).toEqual(['few', 'few', 'good', 'below', 'below']);
  });
});
