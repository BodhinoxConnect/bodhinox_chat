// The server has no region: with the switch on, what it writes (emails, PDFs, invoices, exports) is exactly as before.
import { expect, it, vi } from 'vitest';

import { formatCurrency } from '@/lib/currency';
import { formatDate } from './date';
import { formatMoney } from './money';
import { activeRegion, enableRegionFormats } from './region';

it('ignores regions outside a browser', () => {
  vi.stubEnv('REGION_FORMAT_ENABLED', 'true');
  expect(typeof document).toBe('undefined');
  enableRegionFormats();
  expect(activeRegion()).toBeNull();
  expect(formatMoney(123456750, 'INR', { locale: 'en' })).toBe('₹1,234,567.50');
  expect(formatDate('2026-10-12T09:15:00Z', { style: 'datetime', now: new Date('2026-11-19T10:00:00Z'), timeZone: 'UTC', locale: 'en-US' })).toBe('Oct 12, 9:15 AM');
  expect(formatCurrency(1234567, 'USD')).toBe(new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(1234567));
  vi.unstubAllEnvs();
});
