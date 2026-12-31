import { dataError } from '@/lib/data/errors';

const ATTEMPTS = 5;

/**
 * Does one transaction again when PostgreSQL ended it to resolve a deadlock (40P01): nothing of it was stored then, so nothing
 * counts twice. `work` must be exactly that transaction, with no call to another service in it. Any other error is passed on.
 */
export async function repeatOnDeadlock<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= ATTEMPTS || dataError(error).code !== '40P01') throw error;
    }
  }
}
