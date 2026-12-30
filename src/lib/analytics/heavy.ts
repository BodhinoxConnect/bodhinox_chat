// A limit for reports that read many messages. Each one holds a database connection as long as it runs, and a process has ten
// (DB_POOL_SIZE) for everybody: a few people on such a page would make every other workspace wait. So at most HEAVY_AT_ONCE run at
// a time in a process; the others wait here, before they take a connection, first come first served, and after HEAVY_WAIT_MS get
// a ReportBusyError ("busy, try again"). Used through analyticsReport({ heavy: true }), or directly around work that opens its own transaction.

export const HEAVY_AT_ONCE = 2;
export const HEAVY_WAIT_MS = 10_000;
/** More than this many waiting cannot be served in time. */
const MAX_WAITING = 20;

export class ReportBusyError extends Error {
  constructor() {
    super('Too many heavy reports at once');
    this.name = 'ReportBusyError';
  }
}

interface Gate { running: number; waiting: (() => void)[] }
// On globalThis like the database clients: one count for the process, however often the module is loaded.
const state = globalThis as typeof globalThis & { bodhinoxHeavyReports?: Gate };
const gate = () => (state.bodhinoxHeavyReports ??= { running: 0, waiting: [] });

function enter(g: Gate, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(new ReportBusyError());
  if (g.running < HEAVY_AT_ONCE) {
    g.running += 1;
    return Promise.resolve();
  }
  if (g.waiting.length >= MAX_WAITING) return Promise.reject(new ReportBusyError());
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
    };
    // The one that finishes hands its place over, so `running` stays as it is.
    const turn = () => { stop(); resolve(); };
    const leave = () => {
      stop();
      g.waiting.splice(g.waiting.indexOf(turn), 1);
      reject(new ReportBusyError());
    };
    const timer = setTimeout(leave, HEAVY_WAIT_MS);
    signal?.addEventListener('abort', leave);
    g.waiting.push(turn);
  });
}

/**
 * Runs `work` as one of the heavy reports. A request closed while it waits leaves the queue; one closed while it runs keeps its
 * place until the work ends, because the database is still busy with it (the statement limit ends it).
 */
export async function withHeavyReport<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const g = gate();
  await enter(g, signal);
  try {
    return await work();
  } finally {
    const next = g.waiting.shift();
    if (next) next();
    else g.running -= 1;
  }
}
