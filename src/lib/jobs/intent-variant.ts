import { AsyncLocalStorage } from 'node:async_hooks';

// v2.4-i: carries the chosen DM wording (0-4) from a flow step down to dispatchOnce, which stores it on the
// outbound intent, without changing the send signatures in between (the same pattern lease.ts uses for the
// job id). Only the send whose intent key equals the stored key is tagged, so a nested or other send is not.
const store = new AsyncLocalStorage<{ key: string; index: number }>();

/** Runs fn with `index` attached to the intent `key`; a null index just runs fn. */
export function withIntentVariant<T>(key: string, index: number | null, fn: () => Promise<T>): Promise<T> {
  if (index === null) return fn();
  return store.run({ key, index }, fn);
}

/** The wording index attached to exactly this intent key, or null. */
export function intentVariantFor(key: string): number | null {
  const current = store.getStore();
  return current && current.key === key ? current.index : null;
}
