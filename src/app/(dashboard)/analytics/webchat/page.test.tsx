// The Website chat report page (v1.2-w8) is not found while WEBCHAT_ENABLED is off.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/components/analytics/webchat/webchat-tab', () => ({ WebchatTab: () => null }));

import Page, { dynamic } from './page';

afterEach(() => vi.unstubAllEnvs());

describe('website chat report page', () => {
  it('is not found while the switch is off, rendered per request when on', () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    expect(() => Page()).toThrow('NEXT_NOT_FOUND');
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect(Page()).toBeTruthy();
    expect(dynamic).toBe('force-dynamic');
  });
});
