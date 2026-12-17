import { describe, expect, it } from 'vitest';
import { componentHistory, componentState, HISTORY_DAYS, overallState, type PublicIncident } from './model';

const incident = (over: Partial<PublicIncident>): PublicIncident => ({
  id: 'i', title: 'x', components: ['whatsapp'], impact: 'degraded', worstImpact: 'degraded', phase: 'investigating',
  startedAt: '2027-03-10T23:30:00.000Z', resolvedAt: null, updates: [], ...over,
});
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
  it('gives 90 UTC days, spans midnight, uses the worst impact and starts before the window', () => {
    const days = componentHistory('whatsapp', [incident({ worstImpact: 'partial_outage', resolvedAt: '2027-03-11T00:10:00Z' })], now);
    expect(days).toHaveLength(HISTORY_DAYS);
    expect(days.at(-1)!.day).toBe('2027-03-12');
    expect(days.filter((d) => d.impact)).toEqual([{ day: '2027-03-10', impact: 'partial_outage' }, { day: '2027-03-11', impact: 'partial_outage' }]);
    const old = componentHistory('whatsapp', [incident({ startedAt: '2026-01-01T00:00:00Z' })], now);
    expect(old.every((d) => d.impact === 'degraded')).toBe(true);
    expect(componentHistory('api', [incident({})], now).some((d) => d.impact)).toBe(false);
  });
});
