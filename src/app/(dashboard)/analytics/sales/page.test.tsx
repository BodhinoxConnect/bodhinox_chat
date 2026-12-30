// The Sales page (backlog 319) is not found while SALES_REPORTS_ENABLED is off.
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/components/analytics/insights/sales-tab', () => ({ SalesTab: () => null }));

import Page, { dynamic } from './page';

afterEach(() => vi.unstubAllEnvs());

it('is not found while the switch is off, rendered per request when on', () => {
  vi.stubEnv('SALES_REPORTS_ENABLED', '1');
  expect(() => Page()).toThrow('NEXT_NOT_FOUND');
  vi.stubEnv('SALES_REPORTS_ENABLED', 'true');
  expect(Page()).toBeTruthy();
  expect(dynamic).toBe('force-dynamic');
});
