import { describe, expect, it } from 'vitest';
import { parseAudienceFilter } from '@/lib/audience/filter';
import { filtersAsSegmentConditions, type PeopleFilters } from './filter-segment';

const TAG = '6f1c1c62-4a52-4a6e-9f0b-0d7f2a1d2c3e';
const none: PeopleFilters = { tagIds: [], owner: '', consent: '', channel: '', subscribedOnly: false, lead: '', search: '', viewLocked: false };

describe('save the People filters as a segment', () => {
  it('turns every segment filter into a condition the segment API accepts', () => {
    const conditions = filtersAsSegmentConditions({ ...none, tagIds: [TAG], consent: 'opted_in', channel: 'instagram', subscribedOnly: true });
    expect(conditions).toEqual([
      { field: 'tags', op: 'has_any', tagIds: [TAG] },
      { field: 'opted_out', op: 'is', value: false },
      { field: 'instagram', op: 'has_identity' },
      { field: 'instagram_subscription', op: 'subscribed' },
    ]);
    expect(() => parseAudienceFilter({ match: 'all', conditions })).not.toThrow();
    expect(filtersAsSegmentConditions({ ...none, channel: 'whatsapp', consent: 'opted_out' })).toEqual([
      { field: 'opted_out', op: 'is', value: true },
      { field: 'whatsapp', op: 'has_number' },
    ]);
  });

  it('offers nothing when no filter is in use, or one that is not a segment condition', () => {
    expect(filtersAsSegmentConditions(none)).toBeNull();
    expect(filtersAsSegmentConditions({ ...none, tagIds: [TAG], owner: 'none' })).toBeNull();
    expect(filtersAsSegmentConditions({ ...none, tagIds: [TAG], lead: 'hot' })).toBeNull();
    expect(filtersAsSegmentConditions({ ...none, tagIds: [TAG], search: 'asha' })).toBeNull();
    // A segment or list is open: it already decides who is shown.
    expect(filtersAsSegmentConditions({ ...none, tagIds: [TAG], viewLocked: true })).toBeNull();
  });

  it('keeps at most 50 tags', () => {
    const many = Array.from({ length: 60 }, (_, i) => `6f1c1c62-4a52-4a6e-9f0b-${String(i).padStart(12, '0')}`);
    expect(filtersAsSegmentConditions({ ...none, tagIds: many })![0]).toMatchObject({ tagIds: many.slice(0, 50) });
  });
});
