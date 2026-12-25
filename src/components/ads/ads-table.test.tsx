import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { formatCount, formatSpend, hiddenColumns, statusGroup } from './ads-table';

describe('ads table figures', () => {
  it('shows an unknown Meta figure as "-" rather than zero', () => {
    expect(formatCount(null)).toBe('-');
    expect(formatCount(0)).toBe((0).toLocaleString());
    expect(formatCount(1234)).toBe((1234).toLocaleString());
  });

  it('formats a known spend in the ad account currency', () => {
    expect(formatSpend(12.5, 'INR')).toContain('12.50');
  });
});

describe('ads table saved columns', () => {
  const added = ['frequency', 'cpm', 'linkClicks'];

  it('hides the newer columns by default and in a list saved before they existed', () => {
    expect(hiddenColumns(null, null)).toEqual(expect.arrayContaining(added));
    expect(hiddenColumns('["revenue"]', null)).toEqual(['revenue', ...added]);
  });

  it('keeps a later choice to show one', () => {
    const known = JSON.stringify(['spend', 'revenue', ...added]);
    expect(hiddenColumns('["frequency","linkClicks"]', known)).not.toContain('cpm');
  });
});

describe('ads table status filter', () => {
  it('groups Meta statuses, with ended and unknown under "other"', () => {
    expect(statusGroup('ACTIVE')).toBe('active');
    expect(statusGroup('CAMPAIGN_PAUSED')).toBe('paused');
    expect(statusGroup('DISAPPROVED')).toBe('rejected');
    expect(statusGroup('ARCHIVED')).toBe('other');
    expect(statusGroup(null)).toBe('other');
  });
});
