// The Spend page (backlog 321) is not found while WHATSAPP_SPEND_REPORT_ENABLED is off.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/components/analytics/insights/spend-tab', () => ({ SpendTab: () => null }));

import Page, { dynamic } from './page';

afterEach(() => vi.unstubAllEnvs());

describe('spend page', () => {
  it('is not found while the switch is off, rendered per request when on', () => {
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', value);
      expect(() => Page()).toThrow('NEXT_NOT_FOUND');
    }
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
    expect(Page()).toBeTruthy();
    expect(dynamic).toBe('force-dynamic');
  });
});
