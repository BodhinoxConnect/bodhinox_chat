// How many calls of one kind may run at once in this process (v3.2-e), for one key or workspace and for all of them.
import { ApiError, type ApiErrorCode } from './respond';

/** The returned function takes one of the owner's places, or throws 429. What that gives back frees the place; calling it again does nothing. */
export function placesAtOnce(each: number, all: number, refusal: { code: ApiErrorCode; each: string; all: string }): (owner: string) => () => void {
  const taken = new Map<string, number>();
  const refuse = (message: string) => new ApiError(refusal.code, message, 429, { 'Retry-After': '5' });
  return (owner) => {
    const running = taken.get(owner) ?? 0;
    if (running >= each) throw refuse(refusal.each);
    if ([...taken.values()].reduce((sum, n) => sum + n, 0) >= all) throw refuse(refusal.all);
    taken.set(owner, running + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (taken.get(owner) ?? 1) - 1;
      if (left > 0) taken.set(owner, left);
      else taken.delete(owner);
    };
  };
}

/** Slow database calls at once in this process, of one workspace and of all: each can hold one of the 10 shared connections (DB_POOL_SIZE) for many seconds. */
export const SLOW_CALLS = { each: 2, all: 5 } as const;
const takeSlowCall = placesAtOnce(SLOW_CALLS.each, SLOW_CALLS.all, {
  code: 'too_many_at_once', each: `At most ${SLOW_CALLS.each} of these calls can run at once in one account`, all: 'Too many of these calls are running right now. Try again in a moment.',
});

/** Runs `work` in one of the workspace's places, or throws 429. The place stays taken until the database is done, also when the caller hung up. */
export async function slowCall<T>(accountId: string, work: () => Promise<T>): Promise<T> {
  const release = takeSlowCall(accountId);
  try {
    return await work();
  } finally {
    release();
  }
}
