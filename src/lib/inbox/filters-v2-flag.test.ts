import { expect, it } from 'vitest';
import { inboxFiltersV2Enabled } from './filters-v2-flag';

it('is on only for exactly "true"', () => {
  expect(inboxFiltersV2Enabled({ INBOX_FILTERS_V2_ENABLED: 'true' })).toBe(true);
  for (const value of ['TRUE', '1', 'yes', ' true', '', undefined])
    expect(inboxFiltersV2Enabled({ INBOX_FILTERS_V2_ENABLED: value }), String(value)).toBe(false);
});
