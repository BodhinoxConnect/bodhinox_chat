// ca3-f: the week of the check sheet begins on Monday 00:00 in India, whatever the time zone of the server.
import { describe, expect, it } from 'vitest';

import { weekStart } from './checks';

describe('weekStart', () => {
  it.each([
    ['the first moment of Monday in India', '2027-01-03T18:30:00.000Z', '2027-01-03T18:30:00.000Z'],
    ['the last moment of Sunday in India', '2027-01-03T18:29:59.999Z', '2026-12-27T18:30:00.000Z'],
    ['Sunday in UTC, Monday in India', '2027-01-03T20:00:00.000Z', '2027-01-03T18:30:00.000Z'],
    ['the middle of a week over New Year', '2027-01-01T06:00:00.000Z', '2026-12-27T18:30:00.000Z'],
  ])('%s', (_, at, start) => expect(weekStart(new Date(at)).toISOString()).toBe(start));
});
