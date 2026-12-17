import { describe, expect, it } from 'vitest';
import { affectedComponents, componentHistory, componentState, HISTORY_DAYS, overallState, type PublicIncident } from './model';

type Update = PublicIncident['updates'][number];
const update = (createdAt: string, components: Update['components'], impact: Update['impact']): Update =>
  ({ id: createdAt, phase: 'investigating', impact, components, body: 'x', createdAt });
/** One update that says what the incident says, unless the test gives its own. */
const incident = (over: Partial<PublicIncident>): PublicIncident => {
  const i: PublicIncident = {
    id: 'i', title: 'x', components: ['whatsapp'], impact: 'degraded', worstImpact: 'degraded', phase: 'investigating',
    startedAt: '2027-03-10T23:30:00.000Z', resolvedAt: null, updates: [], ...over,
  };
  return { ...i, updates: over.updates ?? [update(i.startedAt, i.components, i.impact)] };
};
const now = new Date('2027-03-12T08:00:00Z');

describe('status arithmetic', () => {
  it('takes the worst open impact per part and ignores resolved incidents', () => {
    const list = [incident({}), incident({ impact: 'major_outage', worstImpact: 'major_outage' }),
      incident({ components: ['api'], impact: 'major_outage', resolvedAt: '2027-03-11T00:00:00Z' })];
    expect(componentState('whatsapp', list)).toBe('major_outage');
    expect(componentState('api', list)).toBe('operational');
    expect(overallState(list)).toBe('major_outage');
    expect(overallState([list[2]])).toBe('operational');
  });
  it('gives 90 UTC days, spans midnight, and starts before the window', () => {
    const days = componentHistory('whatsapp', [incident({ impact: 'partial_outage', resolvedAt: '2027-03-11T00:10:00Z' })], now);
    expect(days).toHaveLength(HISTORY_DAYS);
    expect(days.at(-1)!.day).toBe('2027-03-12');
    expect(days.filter((d) => d.impact)).toEqual([{ day: '2027-03-10', impact: 'partial_outage' }, { day: '2027-03-11', impact: 'partial_outage' }]);
    const old = componentHistory('whatsapp', [incident({ startedAt: '2026-01-01T00:00:00Z' })], now);
    expect(old.every((d) => d.impact === 'degraded')).toBe(true);
    expect(componentHistory('api', [incident({})], now).some((d) => d.impact)).toBe(false);
  });
  it('keeps the days of a part a later update removed, and marks an added part from that update on, each with its own impact', () => {
    const i = incident({ components: ['shop', 'api'], impact: 'degraded', worstImpact: 'major_outage', startedAt: '2027-03-06T10:00:00Z', resolvedAt: '2027-03-11T10:00:00Z',
      updates: [update('2027-03-11T10:00:00Z', ['shop', 'api'], 'degraded'), update('2027-03-10T10:00:00Z', ['shop', 'api'], 'degraded'),
        update('2027-03-08T10:00:00Z', ['shop'], 'partial_outage'), update('2027-03-07T10:00:00Z', ['whatsapp', 'shop'], 'major_outage')] });
    const shown = (key: Parameters<typeof componentHistory>[0]) => Object.fromEntries(componentHistory(key, [i], now).filter((d) => d.impact).map((d) => [d.day.slice(-2), d.impact]));
    expect(shown('whatsapp')).toEqual({ '06': 'major_outage', '07': 'major_outage', '08': 'major_outage' });
    expect(shown('shop')).toEqual({ '06': 'major_outage', '07': 'major_outage', '08': 'major_outage', '09': 'partial_outage', '10': 'partial_outage', '11': 'degraded' });
    expect(shown('api')).toEqual({ '10': 'degraded', '11': 'degraded' });
    expect(affectedComponents(i)).toEqual(['whatsapp', 'shop', 'api']);
  });
});
