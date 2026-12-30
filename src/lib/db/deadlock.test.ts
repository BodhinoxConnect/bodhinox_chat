import { expect, it, vi } from 'vitest';
import { repeatOnDeadlock } from './deadlock';

const deadlock = { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } };

it('does the work again after a deadlock, as Prisma or the data client reports it', async () => {
  const work = vi.fn().mockRejectedValueOnce(deadlock).mockRejectedValueOnce({ code: '40P01', message: 'x' }).mockResolvedValue('done');
  expect(await repeatOnDeadlock(work)).toBe('done');
  expect(work).toHaveBeenCalledTimes(3);
});

it('gives up after five, and passes any other error on at once', async () => {
  const always = vi.fn().mockRejectedValue(deadlock);
  await expect(repeatOnDeadlock(always)).rejects.toBe(deadlock);
  expect(always).toHaveBeenCalledTimes(5);
  // A lost connection may have stored it, so it is never done twice.
  for (const error of [new Error('connection lost'), { code: 'P2028' }, { code: '23505' }]) {
    const work = vi.fn().mockRejectedValue(error);
    await expect(repeatOnDeadlock(work)).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
  }
});
