import { afterEach, describe, expect, it, vi } from 'vitest';

import { showAppBadge } from './use-app-badge';

function badge(result: () => Promise<void> = async () => undefined) {
  const nav = { setAppBadge: vi.fn(result), clearAppBadge: vi.fn(result) };
  vi.stubGlobal('navigator', nav);
  return nav;
}
afterEach(() => vi.unstubAllGlobals());

describe('showAppBadge', () => {
  it('does nothing in a tab or while the switch is off', () => {
    const nav = badge();
    for (const state of ['off', 'promptable', 'ios', 'unavailable'] as const) {
      showAppBadge(state, 3);
      showAppBadge(state, 0);
    }
    expect(nav.setAppBadge).not.toHaveBeenCalled();
    expect(nav.clearAppBadge).not.toHaveBeenCalled();
  });

  it('shows the unread count on the installed app and clears it at zero', () => {
    const nav = badge();
    showAppBadge('installed', 3);
    expect(nav.setAppBadge).toHaveBeenCalledWith(3);
    expect(nav.clearAppBadge).not.toHaveBeenCalled();
    showAppBadge('installed', 0);
    expect(nav.clearAppBadge).toHaveBeenCalledOnce();
  });

  it('ignores a browser without badges and one that refuses', async () => {
    vi.stubGlobal('navigator', {});
    expect(() => showAppBadge('installed', 3)).not.toThrow();
    badge(() => Promise.reject(new Error('NotAllowedError')));
    showAppBadge('installed', 3);
    await new Promise((resolve) => setTimeout(resolve)); // an unhandled rejection would fail the run
  });
});
