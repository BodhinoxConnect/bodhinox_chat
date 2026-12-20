/** Waits for the scan "Check again" asked for (v1.5-k): looks every 3 s, for at most 60 s. */
export const POLL_MS = 3_000;
export const MAX_WAIT_MS = 60_000;

/** 'done' once `newer()` says so, 'late' after a minute, 'stopped' when the panel is gone. A failed look is tried again. */
export async function waitForScan(args: {
  newer: () => Promise<boolean>;
  live: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}): Promise<'done' | 'late' | 'stopped'> {
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let waited = 0; waited < MAX_WAIT_MS; waited += POLL_MS) {
    await sleep(POLL_MS);
    if (!args.live()) return 'stopped';
    if (await args.newer()) return 'done';
  }
  return args.live() ? 'late' : 'stopped';
}
