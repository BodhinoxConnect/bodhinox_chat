import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

const load = async () => {
  vi.resetModules();
  return import('./campaign-organise');
};
const answer = (status: number) => h.authFetch.mockResolvedValueOnce(new Response('{}', { status }));

describe('whether the feature is on', () => {
  beforeEach(() => { h.authFetch.mockReset(); });

  it('asks again after a failed probe, and then tells everyone who listens', async () => {
    const { organiseEnabled, organiseKnown, subscribeOrganise } = await load();
    const heard = vi.fn(), gone = vi.fn();
    subscribeOrganise(() => heard(organiseKnown()));
    subscribeOrganise(gone)();
    answer(500);
    expect(await organiseEnabled()).toBe(false);
    expect(organiseKnown()).toBeUndefined();
    h.authFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await organiseEnabled()).toBe(false);
    expect(heard).not.toHaveBeenCalled();
    answer(200);
    expect(await Promise.all([organiseEnabled(), organiseEnabled()])).toEqual([true, true]);
    expect(heard.mock.calls).toEqual([[true]]);
    expect(gone).not.toHaveBeenCalled();
    expect(await organiseEnabled()).toBe(true);
    expect(h.authFetch).toHaveBeenCalledTimes(3);
  });

  it('stays off, asked once, after a 404', async () => {
    const { organiseEnabled, organiseKnown } = await load();
    answer(404);
    expect(await organiseEnabled()).toBe(false);
    expect(await organiseEnabled()).toBe(false);
    expect(organiseKnown()).toBe(false);
    expect(h.authFetch).toHaveBeenCalledTimes(1);
  });
});
