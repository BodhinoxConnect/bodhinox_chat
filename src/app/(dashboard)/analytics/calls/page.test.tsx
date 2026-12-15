// The Calls page (v2.0-f) is not found while WHATSAPP_CALLING_ENABLED is off.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/components/analytics/insights/calls-tab', () => ({ CallsTab: () => null }));

import Page, { dynamic } from './page';

afterEach(() => vi.unstubAllEnvs());

describe('calls page', () => {
  it('is not found while the switch is off, rendered per request when on', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect(() => Page()).toThrow('NEXT_NOT_FOUND');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    expect(Page()).toBeTruthy();
    expect(dynamic).toBe('force-dynamic');
  });
});
