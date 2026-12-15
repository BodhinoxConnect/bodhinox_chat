// V1.2 website chat (v1.2-w2): a per-process cap on concurrent visitor write transactions (POST session
// and POST messages). The worker pool (DB_POOL_SIZE, default 10) is shared with webhooks and jobs; a
// burst of anonymous visitors must not take all of it. Up to WEBCHAT_MAX_CONCURRENT_WRITES (default 4,
// 1..50) run at once; the rest wait in order up to 5 s, then get WebchatBusy (the route answers 503 with
// Retry-After and the widget retries; a retried message is de-duplicated by client_message_id).

export class WebchatBusy extends Error {
  constructor() {
    super('busy');
    this.name = 'WebchatBusy';
  }
}

const WAIT_MS = 5_000;
const MAX_QUEUE = 500;

let active = 0;
const waiting: Array<{ grant: () => void }> = [];

export function webchatMaxConcurrentWrites(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.WEBCHAT_MAX_CONCURRENT_WRITES);
  return Number.isInteger(value) && value >= 1 && value <= 50 ? value : 4;
}

function acquire(): Promise<void> {
  if (active < webchatMaxConcurrentWrites()) {
    active += 1;
    return Promise.resolve();
  }
  if (waiting.length >= MAX_QUEUE) return Promise.reject(new WebchatBusy());
  return new Promise((resolve, reject) => {
    const entry = {
      grant: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    const timer = setTimeout(() => {
      const index = waiting.indexOf(entry);
      if (index >= 0) waiting.splice(index, 1);
      reject(new WebchatBusy());
    }, WAIT_MS);
    waiting.push(entry);
  });
}

function release(): void {
  const next = waiting.shift();
  // The slot passes straight to the next waiter (active stays the same).
  if (next) next.grant();
  else active -= 1;
}

/** Runs `work` once a write slot is free; WebchatBusy after 5 s of waiting or with 500 already queued. */
export async function withWebchatWriteSlot<T>(work: () => Promise<T>): Promise<T> {
  await acquire();
  try {
    return await work();
  } finally {
    release();
  }
}

export function __resetWebchatWriteGateForTests(): void {
  active = 0;
  waiting.length = 0;
}
