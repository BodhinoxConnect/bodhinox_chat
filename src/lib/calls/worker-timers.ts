/**
 * setTimeout/setInterval that keep their pace in a background tab (v2.0-b): they run in a dedicated worker
 * (public/call-timer-worker.js), because browsers slow a hidden tab's own timers to about one run a minute, longer
 * than a call rings. Without a worker (not supported, or its script did not load) the page's own timers are used,
 * and timers already waiting are moved over to them.
 */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface CallTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  dispose: () => void;
}

interface Timer { fn: () => void; ms: number; repeat: boolean; native: ReturnType<typeof setTimeout> | null }

export function createWorkerTimers(createWorker: () => WorkerLike): CallTimers {
  const timers = new Map<number, Timer>();
  let next = 0;
  let worker: WorkerLike | null = null;

  const fire = (id: number) => {
    const timer = timers.get(id);
    if (!timer) return; // cleared while its message was on the way
    if (!timer.repeat) timers.delete(id);
    timer.fn();
  };
  const arm = (id: number, timer: Timer) => {
    if (worker) worker.postMessage({ op: 'set', id, ms: timer.ms, repeat: timer.repeat });
    else timer.native = timer.repeat ? setInterval(() => fire(id), timer.ms) : setTimeout(() => fire(id), timer.ms);
  };
  const add = (fn: () => void, ms: number, repeat: boolean) => {
    const id = ++next;
    const timer: Timer = { fn, ms, repeat, native: null };
    timers.set(id, timer);
    arm(id, timer);
    return id;
  };
  const clear = (handle: unknown) => {
    const id = handle as number;
    const timer = timers.get(id);
    if (!timer) return;
    timers.delete(id);
    if (timer.native !== null) clearTimeout(timer.native); // also clears an interval
    else worker?.postMessage({ op: 'clear', id });
  };

  try {
    worker = createWorker();
    worker.onmessage = (event) => fire(event.data as number);
    worker.onerror = () => {
      worker?.terminate();
      worker = null;
      for (const [id, timer] of timers) if (timer.native === null) arm(id, timer);
    };
  } catch {
    worker = null;
  }

  return {
    setTimeout: (fn, ms) => add(fn, ms, false),
    clearTimeout: clear,
    setInterval: (fn, ms) => add(fn, ms, true),
    clearInterval: clear,
    dispose: () => {
      for (const id of [...timers.keys()]) clear(id);
      worker?.terminate();
      worker = null;
    },
  };
}
