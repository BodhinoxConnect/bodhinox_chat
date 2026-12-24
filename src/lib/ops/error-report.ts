import { workerRelease } from './release';
import { randomUUID } from 'node:crypto';
import { allowlistEvent, buildErrorReport, toSentryEvent, type ErrorContext, type ErrorReport, type SentryEventShape } from './error-scrub';

/**
 * Error reporting (v1.1-b). Node only.
 *
 * Off unless ERROR_TRACKING_ENABLED is exactly 'true' AND ERROR_TRACKING_DSN is a valid https URL.
 * Off: reportError returns after one boolean check, no sink is created, no network call is made
 * and no process handler is installed.
 *
 * On: every report is our own scrubbed ErrorReport (error-scrub.ts), turned into a Sentry-protocol
 * event, passed through allowlistEvent (second layer) and POSTed as one envelope to the DSN's
 * project with fetch (no SDK: @sentry/node 11 pulls in its bundler plugins and CLI, which the
 * standalone build cannot trace; any Sentry-compatible service accepts the envelope). No
 * integrations, breadcrumbs, request data or global handlers beyond the ones below. A sink that
 * cannot start (unparsable DSN) turns reporting off with one log line (no DSN, no error text).
 * At most 60 server/worker reports and, on a separate budget, 20 browser reports per minute per
 * process, so unauthenticated browser posts can never use up the budget for server errors.
 */
export interface SinkOptions {
  dsn: string;
  release?: string;
  environment: string;
  beforeSend: (event: SentryEventShape) => SentryEventShape | null;
}
export interface ErrorSink {
  init(options: SinkOptions): void;
  captureEvent(event: SentryEventShape): unknown;
  /** Waits up to ms for reports in flight; true when none is left. */
  flush(ms: number): Promise<boolean>;
}
export interface ErrorTrackingConfig { dsn: string; environment: string; release: string | null }
interface Budget { windowStart: number; count: number }
interface ReportState {
  sink: ErrorSink | null;
  config: ErrorTrackingConfig | null;
  server: Budget;
  client: Budget;
  initializing: Promise<void> | null;
}

const BUDGET_PER_MINUTE = 60;
const CLIENT_BUDGET_PER_MINUTE = 20;
const SEND_TIMEOUT_MS = 5000;
const store = globalThis as typeof globalThis & { bodhinoxErrorReport?: ReportState };
const state = (): ReportState => (store.bodhinoxErrorReport ??= {
  sink: null, config: null, server: { windowStart: 0, count: 0 }, client: { windowStart: 0, count: 0 }, initializing: null,
});

export function errorTrackingConfig(env: Record<string, string | undefined> = process.env): ErrorTrackingConfig | null {
  if (env.ERROR_TRACKING_ENABLED !== 'true') return null;
  const dsn = env.ERROR_TRACKING_DSN?.trim();
  if (!dsn) return null;
  try { if (new URL(dsn).protocol !== 'https:') return null; } catch { return null; }
  const named = env.ERROR_TRACKING_ENVIRONMENT?.trim() || env.APP_ENV?.trim() || 'production';
  return { dsn, environment: /^[A-Za-z0-9_.-]{1,64}$/.test(named) ? named : 'production', release: workerRelease(env) };
}

/** https://<public key>@<host>[/<path>]/<project id> -> the envelope endpoint and its auth header. */
export function envelopeTarget(dsn: string): { url: string; auth: string } {
  const parsed = new URL(dsn);
  const key = decodeURIComponent(parsed.username);
  const parts = parsed.pathname.split('/').filter(Boolean);
  const project = parts.pop();
  if (parsed.protocol !== 'https:' || !/^[A-Za-z0-9]{1,64}$/.test(key) || !project || !/^\d{1,20}$/.test(project)) {
    throw new Error('invalid DSN');
  }
  const prefix = parts.length ? `/${parts.join('/')}` : '';
  return {
    url: `https://${parsed.host}${prefix}/api/${project}/envelope/`,
    auth: `Sentry sentry_version=7, sentry_key=${key}, sentry_client=bodhinox-error-report/1`,
  };
}

/** Seconds the tracker asked us to wait (Retry-After, seconds or an HTTP date), 60 when absent, at most an hour. */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  const value = header?.trim() ?? '';
  let seconds = 60;
  if (/^\d{1,10}$/.test(value)) seconds = Number(value);
  else if (value) { const at = Date.parse(value); if (Number.isFinite(at)) seconds = Math.max(0, (at - now) / 1000); }
  return Math.min(seconds, 3600) * 1000;
}

/**
 * The default sink: one fetch POST per event, never awaited by the caller, errors swallowed. A 429
 * from the tracker pauses sending for its Retry-After (60 s when absent, at most an hour); events in
 * the pause are dropped, never queued.
 */
export function createEnvelopeSink(fetchImpl: typeof fetch = (input, init) => fetch(input, init), now: () => number = Date.now): ErrorSink {
  let target: { url: string; auth: string } | null = null;
  let options: SinkOptions | null = null;
  let pausedUntil = 0;
  const pending = new Set<Promise<unknown>>();
  return {
    init(next) { target = envelopeTarget(next.dsn); options = next; },
    captureEvent(raw) {
      if (!target || !options || now() < pausedUntil) return;
      const eventId = randomUUID().replace(/-/g, '');
      const event = options.beforeSend({
        ...raw, event_id: eventId, timestamp: Date.now() / 1000,
        ...(options.release ? { release: options.release } : {}), environment: options.environment,
        sdk: { name: 'bodhinox.error-report', version: '1' },
      });
      if (!event) return;
      const payload = JSON.stringify(event);
      const body = `${JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() })}\n${JSON.stringify({ type: 'event', length: Buffer.byteLength(payload) })}\n${payload}\n`;
      const sent = fetchImpl(target.url, {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/x-sentry-envelope', 'X-Sentry-Auth': target.auth },
      }).then((response) => {
        if (response.status === 429) pausedUntil = now() + retryAfterMs(response.headers.get('retry-after'), now());
        return response.body?.cancel().catch(() => undefined);
      }, () => undefined);
      pending.add(sent);
      void sent.finally(() => pending.delete(sent));
    },
    async flush(ms) {
      if (!pending.size) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); });
      const done = Promise.allSettled([...pending]).then(() => true);
      try { return await Promise.race([done, timeout]); } finally { clearTimeout(timer); }
    },
  };
}

export interface InitDeps {
  env?: Record<string, string | undefined>;
  createSink?: () => Promise<ErrorSink>;
  /** Worker only: called first on an uncaught exception, to stop claiming new jobs. */
  onFatal?: () => void;
}

export async function initErrorReporting(source: 'web' | 'worker', deps: InitDeps = {}): Promise<void> {
  const current = state();
  if (current.sink) return;
  if (current.initializing) return current.initializing;
  const config = errorTrackingConfig(deps.env ?? process.env);
  if (!config) return;
  current.initializing = (async () => {
    try {
      const sink = await (deps.createSink ?? (async () => createEnvelopeSink()))();
      sink.init({
        dsn: config.dsn,
        release: config.release ?? undefined,
        environment: config.environment,
        beforeSend: allowlistEvent,
      });
      current.sink = sink;
      current.config = config;
    } catch {
      console.error('[ops] error tracking unavailable');
      return;
    }
    installProcessHooks(source, deps.onFatal);
  })().finally(() => { current.initializing = null; });
  return current.initializing;
}

function installProcessHooks(source: 'web' | 'worker', onFatal?: () => void): void {
  if (source === 'worker') {
    // Replaces Node's default crash: stop new work, log the scrubbed class and frames (never the
    // message) to stderr, report, wait up to 2 s for delivery, exit 1 as before.
    // Unhandled rejections reach this through Node's default 'throw' mode.
    process.on('uncaughtException', (error, origin) => {
      try { onFatal?.(); } catch { /* exit regardless */ }
      try {
        const report = buildErrorReport(error, { source: 'worker', origin, level: 'fatal' });
        const frames = report.frames.slice(0, 15).map((f) => `\n    at ${f.fn ? `${f.fn} ` : ''}${f.file}:${f.line ?? 0}:${f.col ?? 0}`).join('');
        console.error(`[worker] uncaught exception ${report.name}${frames}`);
      } catch {
        console.error('[worker] uncaught exception');
      }
      reportError(error, { source: 'worker', origin, level: 'fatal' });
      void flushErrorReports(2000).finally(() => process.exit(1));
    });
    return;
  }
  // The monitor never changes crash behaviour.
  process.on('uncaughtExceptionMonitor', (error, origin) => { reportError(error, { source: 'web', origin, level: 'fatal' }); });
  // Adding the first unhandledRejection listener would suppress Node's crash. Next's server always
  // installs its own logging listener and a filter that forwards to listeners added later
  // (next/dist/server/node-environment-extensions), so under NEXT_RUNTIME=nodejs ours only adds a report.
  if (process.env.NEXT_RUNTIME === 'nodejs' || process.listenerCount('unhandledRejection') > 0) {
    process.on('unhandledRejection', (reason) => { reportError(reason, { source: 'web', origin: 'unhandledRejection' }); });
  }
}

function withinBudget(budget: Budget, limit: number): boolean {
  const now = Date.now();
  if (now - budget.windowStart >= 60_000) { budget.windowStart = now; budget.count = 0; }
  if (budget.count >= limit) return false;
  budget.count += 1;
  return true;
}

function send(report: ErrorReport, from: 'server' | 'client'): void {
  const current = state();
  if (!current.sink || !current.config) return;
  if (!withinBudget(current[from], from === 'client' ? CLIENT_BUDGET_PER_MINUTE : BUDGET_PER_MINUTE)) return;
  current.sink.captureEvent(toSentryEvent(report, current.config));
}

/** Sync, never throws; returns at once when reporting is off. */
export function reportError(error: unknown, context: ErrorContext): void {
  if (!store.bodhinoxErrorReport?.sink) return;
  try { send(buildErrorReport(error, context), 'server'); } catch { /* reporting must never break the caller */ }
}

/** The same sink for a browser report that POST /api/ops/client-error already validated (own budget). */
export function reportClientReport(report: ErrorReport): void {
  if (!store.bodhinoxErrorReport?.sink) return;
  try { send(report, 'client'); } catch { /* never throws */ }
}

export function errorReportingEnabled(): boolean {
  return !!store.bodhinoxErrorReport?.sink;
}

export async function flushErrorReports(ms: number): Promise<void> {
  const sink = store.bodhinoxErrorReport?.sink;
  if (!sink) return;
  try { await sink.flush(ms); } catch { /* delivery is best effort */ }
}

/** Tests only: forget the sink and budget. Installed process hooks stay. */
export function resetErrorReportingForTests(): void {
  delete store.bodhinoxErrorReport;
}
