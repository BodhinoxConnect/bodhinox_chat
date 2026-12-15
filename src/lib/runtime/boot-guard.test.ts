import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => { throw new Error('no database in unit tests'); } }));
import { assertEnvironmentAtBoot, resetBootGuardForTests } from './boot-guard';

function db(answer: string | null | Error) {
  const $queryRaw = vi.fn(async (...args: [TemplateStringsArray, ...unknown[]]) => { void args; if (answer instanceof Error) throw answer; return [{ env: answer }]; });
  return { $queryRaw } as unknown as Parameters<typeof assertEnvironmentAtBoot>[0] & { $queryRaw: typeof $queryRaw };
}
const asked = (d: ReturnType<typeof db>) => (d.$queryRaw.mock.calls[0] as unknown[] | undefined)?.[1];

beforeEach(() => resetBootGuardForTests());
afterEach(() => vi.restoreAllMocks());

describe('assertEnvironmentAtBoot', () => {
  it('staging starts on a database marked staging', async () => {
    const d = db('staging');
    await expect(assertEnvironmentAtBoot(d, { APP_ENV: 'staging' })).resolves.toBeUndefined();
    expect(asked(d)).toBe('staging');
  });

  it.each([['production'], [null], [new Error('permission denied')]])('staging refuses when the marker answers %s', async (answer) => {
    await expect(assertEnvironmentAtBoot(db(answer), { APP_ENV: 'staging' })).rejects.toThrow('Staging refused to start: this database is not marked staging');
  });

  it('production stamps the marker and only logs when the database is marked staging', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = db('staging');
    await expect(assertEnvironmentAtBoot(d, { NODE_ENV: 'production' })).resolves.toBeUndefined();
    expect(asked(d)).toBe('production');
    expect(error).toHaveBeenCalledWith('[boot] database is marked staging');
  });

  it('production ignores a failed marker query', async () => {
    await expect(assertEnvironmentAtBoot(db(new Error('down')), { NODE_ENV: 'production' })).resolves.toBeUndefined();
  });

  it('outside production with APP_ENV unset there is no query', async () => {
    const d = db('production');
    await assertEnvironmentAtBoot(d, { NODE_ENV: 'development' });
    expect(d.$queryRaw).not.toHaveBeenCalled();
  });

  it('runs once per process', async () => {
    const d = db('staging');
    await assertEnvironmentAtBoot(d, { APP_ENV: 'staging' });
    await assertEnvironmentAtBoot(d, { APP_ENV: 'staging' });
    expect(d.$queryRaw).toHaveBeenCalledTimes(1);
  });
});
