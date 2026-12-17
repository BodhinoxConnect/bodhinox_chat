// Saves a list that is always stored whole. Each change applies to the latest list, not the one on screen, and the saves
// run one after another, so two quick changes both count and the last save has both.

/**
 * Returns `change`. `put` stores a list and returns it as stored, or throws. When a save fails and nothing newer is
 * waiting, the last saved list is the latest again and `refused` is told.
 */
export function listSaver<T>(initial: readonly T[], put: (list: readonly T[]) => Promise<readonly T[]>, refused: (error: unknown) => void) {
  let saved = initial;
  let latest = initial;
  let running: Promise<void> | null = null;
  const run = async () => {
    for (;;) {
      const sending = latest;
      try {
        saved = await put(sending);
        if (latest === sending) { latest = saved; return; }
      } catch (error) {
        if (latest === sending) { latest = saved; refused(error); return; }
      }
    }
  };
  return (change: (list: readonly T[]) => readonly T[]): Promise<void> => {
    const next = change(latest);
    if (JSON.stringify(next) !== JSON.stringify(latest)) {
      latest = next;
      running ??= run().finally(() => { running = null; });
    }
    return running ?? Promise.resolve();
  };
}
