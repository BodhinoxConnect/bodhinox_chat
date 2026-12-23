import { describe, expect, it } from 'vitest';
import { ChatExportError, parseChatExportRange } from './chat-export';

const now = new Date('2026-11-13T10:00:00Z');
const parse = (input: { from?: unknown; to?: unknown }, zone = 'Asia/Kolkata') => parseChatExportRange(input, zone, now);

describe('parseChatExportRange', () => {
  it('takes no day, one side or both', () => {
    expect(parse({})).toEqual({ fromDay: null, toDay: null, start: null, end: null });
    expect(parse({ from: '', to: null })).toMatchObject({ start: null, end: null });
    expect(parse({ from: '2026-11-01' })).toMatchObject({ fromDay: '2026-11-01', end: null });
    expect(parse({ to: '2026-11-01' })).toMatchObject({ toDay: '2026-11-01', start: null });
  });

  it('covers whole local days', () => {
    const india = parse({ from: '2026-11-01', to: '2026-11-01' });
    expect([india.start?.toISOString(), india.end?.toISOString()]).toEqual(['2026-10-31T18:30:00.000Z', '2026-11-01T18:30:00.000Z']);
    // The day New York's clocks go back has 25 hours.
    const newYork = parse({ from: '2026-11-01', to: '2026-11-01' }, 'America/New_York');
    expect([newYork.start?.toISOString(), newYork.end?.toISOString()]).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
  });

  it('refuses anything else', () => {
    for (const input of [{ from: '2026-02-31' }, { from: '13-11-2026' }, { from: 5 }, { to: '2026-11-13T00:00' }, { from: '2026-11-02', to: '2026-11-01' },
      { to: '2026-11-15' }, { from: '2027-01-01' }, { from: '0050-01-01' }, { from: '2026-13-01' }])
      expect(() => parse(input), JSON.stringify(input)).toThrow(ChatExportError);
    expect(parse({ to: '2026-11-14' }).toDay).toBe('2026-11-14');
  });
});
