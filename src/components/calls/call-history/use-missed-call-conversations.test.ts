import { afterEach, describe, expect, it, vi } from 'vitest';

import { watchMissedCalls, type MissedCallDeps } from './use-missed-call-conversations';

function harness(replies: (() => Response)[]) {
  const runs: (() => void)[] = [];
  const stop = vi.fn();
  const fetch = vi.fn(async () => (replies.shift() ?? (() => new Response(null, { status: 500 })))());
  const deps: MissedCallDeps = { fetch, onFocus: (run) => { runs.push(run); return stop; }, every: (run) => { runs.push(run); return stop; } };
  return { deps, fetch, runs, stop };
}
const ids = (...list: string[]) => () => Response.json({ conversation_ids: list });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('missed-call marks', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('asks for nothing while calling is off', async () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    const h = harness([ids('a')]);
    watchMissedCalls(() => {}, h.deps)();
    await settle();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.runs).toHaveLength(0);
  });

  it('reads at once, on focus and on the timer; a failed read keeps the last set; stops when told', async () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    const h = harness([ids('a'), () => new Response(null, { status: 404 }), () => { throw new Error('offline'); }, ids('a', 'b'), ids()]);
    const seen: string[][] = [];
    const stop = watchMissedCalls((set) => seen.push([...set]), h.deps);
    await settle();
    expect(seen).toEqual([['a']]);
    for (const run of [h.runs[0], h.runs[1]]) { run(); await settle(); }
    expect(seen).toEqual([['a']]);
    h.runs[0]();
    await settle();
    expect(seen).toEqual([['a'], ['a', 'b']]);
    h.runs[1]();
    stop();
    await settle();
    expect(seen).toHaveLength(2);
    expect(h.stop).toHaveBeenCalledTimes(2);
  });
});
