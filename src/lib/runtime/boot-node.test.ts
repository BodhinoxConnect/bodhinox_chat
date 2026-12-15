import { afterEach, describe, expect, it, vi } from 'vitest';

const guard = vi.hoisted(() => ({ assert: vi.fn<() => Promise<void>>() }));
vi.mock('./boot-guard', () => ({ assertEnvironmentAtBoot: guard.assert }));

import { registerBootGuard } from './boot-node';

describe('registerBootGuard', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); guard.assert.mockReset(); });

  it('production never waits on the database marker and never exits', async () => {
    vi.stubEnv('APP_ENV', '');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    guard.assert.mockImplementation(() => new Promise(() => undefined)); // a database that never answers
    await expect(registerBootGuard()).resolves.toBeUndefined();
    guard.assert.mockImplementation(async () => { throw new Error('unreachable'); });
    await registerBootGuard();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exit).not.toHaveBeenCalled();
  });

  it('staging waits for the marker and exits when the database is not marked staging', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    guard.assert.mockImplementation(async () => { throw new Error('not staging'); });
    await registerBootGuard();
    expect(exit).toHaveBeenCalledWith(1);
  });
});
