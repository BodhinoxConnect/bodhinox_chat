import { describe, expect, it } from 'vitest';

import { timeZoneLabel } from '@/lib/time/workspace-time';
import { filterTimeZones } from './time-zone-picker';

const zones = ['Asia/Kolkata', 'America/New_York', 'Europe/London', 'UTC'].map((zone) => ({ zone, label: timeZoneLabel(zone, 'en-US') }));

describe('filterTimeZones', () => {
  it('matches the IANA name and the readable name, word by word', () => {
    expect(filterTimeZones(zones, 'kolkata').map((z) => z.zone)).toEqual(['Asia/Kolkata']);
    expect(filterTimeZones(zones, 'india').map((z) => z.zone)).toEqual(['Asia/Kolkata']);
    expect(filterTimeZones(zones, 'new york').map((z) => z.zone)).toEqual(['America/New_York']);
    expect(filterTimeZones(zones, 'america/new_york').map((z) => z.zone)).toEqual(['America/New_York']);
    expect(filterTimeZones(zones, '')).toHaveLength(4);
    expect(filterTimeZones(zones, 'atlantis')).toEqual([]);
  });
});
