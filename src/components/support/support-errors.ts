// Khaga Support page notes: the last few minutes of error codes on this page, so a note can say what
// went wrong just before the member wrote it (support-link/v1 annotation "errors").
//
// Records, in memory only:
//   console  window error, unhandled promise rejection and console.error: the error's name and the
//            file:line it came from (path only). Never the message text or the arguments.
//   network  a fetch that failed (status >= 400, or 0 when the request did not complete): the method,
//            the route PATTERN (ids replaced, no query, no origin) and the status. Never a body or URL.
// fetch and console.error are wrapped without changing what they do or return. At most 50 entries,
// each kept for 5 minutes; a note takes the last 10.

import { clip, LOCATION_LIMITS, routePattern, sourcePath, type AnnotationError } from "@/lib/support/annotation-location";

const WINDOW_MS = 5 * 60_000;
const MAX_KEPT = 50;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const NAME = /^[A-Za-z0-9_$.: -]+$/;

let entries: AnnotationError[] = [];
let started = false;

function keep(e: AnnotationError) {
  const cutoff = Date.now() - WINDOW_MS;
  entries = [...entries.filter((x) => Date.parse(x.at) >= cutoff), e].slice(-MAX_KEPT);
}

const errorName = (v: unknown): string => {
  const name = v instanceof Error || (v && typeof v === "object" && "name" in v) ? String((v as { name: unknown }).name) : "Error";
  const short = clip(name, LOCATION_LIMITS.errorName);
  return short && NAME.test(short) ? short : "Error";
};

/** file:line of the first stack frame (after `skip` frames), path only. */
export function stackSource(stack: unknown, skip = 0): string | null {
  if (typeof stack !== "string") return null;
  const frames = stack.split("\n").map((l) => l.match(/\(?((?:https?:\/\/|\/|webpack-internal:|[A-Za-z]:)[^\s()]*?):(\d+)(?::\d+)?\)?\s*$/))
    .filter((m): m is RegExpMatchArray => !!m);
  const frame = frames[skip];
  return frame ? sourcePath(`${frame[1]}:${frame[2]}`) : null;
}

/** A console error: its name and where it came from, never its text. */
export function recordConsoleError(name: unknown, source: string | null, at = new Date()) {
  keep({ type: "console", at: at.toISOString(), name: errorName(name), source: source ? sourcePath(source) : null });
}

/** A failed request: only failures (status >= 400, or 0 when it did not complete) are kept. */
export function recordNetworkError(method: string, url: string, status: number, at = new Date()) {
  if (status > 0 && status < 400) return;
  const m = method.toUpperCase();
  let path: string;
  try {
    const u = new URL(url, window.location.href);
    path = u.origin === window.location.origin ? u.pathname : "/[external]";
  } catch { return; }
  const route = routePattern(clipPath(path));
  if (!METHODS.has(m) || !route) return;
  keep({ type: "network", at: at.toISOString(), method: m as "GET", route, status: Math.max(0, Math.min(599, Math.trunc(status))) });
}

// A long path keeps its start: the route is what tells the team which API failed.
const clipPath = (p: string) => (p.length > LOCATION_LIMITS.route ? p.slice(0, LOCATION_LIMITS.route) : p);

/** The last 10 errors of the 5 minutes before `now`, oldest first. */
export function recentErrors(now = Date.now()): AnnotationError[] {
  return entries.filter((e) => Date.parse(e.at) >= now - WINDOW_MS && Date.parse(e.at) <= now + 1000).slice(-LOCATION_LIMITS.errors);
}

/** Tests only: forget everything recorded. */
export function resetSupportErrors() { entries = []; }

/** Starts recording on this page (once; safe to call on every mount). */
export function startSupportErrors() {
  if (started || typeof window === "undefined") return;
  started = true;

  window.addEventListener("error", (e) => {
    const where = e.filename ? `${e.filename}:${e.lineno}` : stackSource(e.error?.stack);
    recordConsoleError(e.error ?? { name: "Error" }, where);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason: unknown = e.reason;
    recordConsoleError(reason, stackSource(reason && typeof reason === "object" ? (reason as { stack?: unknown }).stack : null));
  });

  const consoleError = console.error;
  console.error = function (this: Console, ...args: unknown[]) {
    try {
      const err = args.find((a) => a instanceof Error) as Error | undefined;
      // The caller's frame: skip this wrapper.
      recordConsoleError(err ?? { name: "console.error" }, err ? stackSource(err.stack) : stackSource(new Error().stack, 1));
    } catch { /* recording must never break logging */ }
    return consoleError.apply(this, args);
  };

  const originalFetch = window.fetch;
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const url = input instanceof Request ? input.url : String(input);
    return originalFetch(input, init).then(
      (response) => {
        try { if (response.status >= 400) recordNetworkError(method, url, response.status); } catch { /* never in the way */ }
        return response;
      },
      (error: unknown) => {
        try {
          if (!(error instanceof DOMException && error.name === "AbortError")) recordNetworkError(method, url, 0);
        } catch { /* never in the way */ }
        throw error;
      },
    );
  };
}
