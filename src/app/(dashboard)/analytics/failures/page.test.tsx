// The Failed messages page is not found while FAILURE_REPORT_ENABLED is off.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/components/analytics/insights/failures-tab', () => ({ FailuresTab: () => null }));

import Page, { dynamic } from './page';

afterEach(() => vi.unstubAllEnvs());

describe('failed messages page', () => {
  it('is not found while the switch is off, rendered per request when on', () => {
    vi.stubEnv('FAILURE_REPORT_ENABLED', '');
    expect(() => Page()).toThrow('NEXT_NOT_FOUND');
    vi.stubEnv('FAILURE_REPORT_ENABLED', 'true');
    expect(Page()).toBeTruthy();
    expect(dynamic).toBe('force-dynamic');
  });
});
