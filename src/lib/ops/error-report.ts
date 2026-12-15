import { workerRelease } from '@/lib/jobs/heartbeat';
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
 * At most 60 reports per minute per process.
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
interface ReportState {
  sink: ErrorSink | null;
  config: ErrorTrackingConfig | null;
  windowStart: number;
  count: number;
  initializing: Promise<void> | null;
}

const BUDGET_PER_MINUTE = 60;
const SEND_TIMEOUT_MS = 5000;
const store = globalThis as typeof globalThis & { bodhinoxErrorReport?: ReportState };
const state = (): ReportState => (store.bodhinoxErrorReport ??= { sink: null, config: null, windowStart: 0, count: 0, initializing: null });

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

/** The default sink: one fetch POST per event, never awaited by the caller, errors swallowed. */
export function createEnvelopeSink(fetchImpl: typeof fetch = (input, init) => fetch(input, init)): ErrorSink {
  let target: { url: string; auth: string } | null = null;
  let options: SinkOptions | null = null;
  const pending = new Set<Promise<unknown>>();
  return {
    init(next) { target = envelopeTarget(next.dsn); options = next; },
    captureEvent(raw) {
      if (!target || !options) return;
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
      }).then((response) => response.body?.cancel().catch(() => undefined), () => undefined);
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

export interface InitDeps { env?: Record<string, string | undefined>; createSink?: () => Promise<ErrorSink> }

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
    installProcessHooks(source);
  })().finally(() => { current.initializing = null; });
  return current.initializing;
}

function installProcessHooks(source: 'web' | 'worker'): void {
  if (source === 'worker') {
    // Replaces Node's default crash: report, wait up to 2 s for delivery, exit 1 as before.
    // Unhandled rejections reach this through Node's default 'throw' mode.
    process.on('uncaughtException', (error, origin) => {
      console.error('[worker] uncaught exception');
      reportError(error, { source: 'worker', origin, level: 'fatal' });
      void flushErrorReports(2000).finally(() => process.exit(1));
    });
    return;
  }
  // The monitor never changes crash behaviour.
  process.on('uncaughtExceptionMonitor', (error, origin) => { reportError(error, { source: 'web', origin, level: 'fatal' }); });
  // Adding the first unhandledRejection listener would suppress Node's crash; Next already has one.
  if (process.listenerCount('unhandledRejection') > 0) {
    process.on('unhandledRejection', (reason) => { reportError(reason, { source: 'web', origin: 'unhandledRejection' }); });
  }
}

function withinBudget(current: ReportState): boolean {
  const now = Date.now();
  if (now - current.windowStart >= 60_000) { current.windowStart = now; current.count = 0; }
  if (current.count >= BUDGET_PER_MINUTE) return false;
  current.count += 1;
  return true;
}

function send(report: ErrorReport): void {
  const current = state();
  if (!current.sink || !current.config || !withinBudget(current)) return;
  current.sink.captureEvent(toSentryEvent(report, current.config));
}

/** Sync, never throws; returns at once when reporting is off. */
export function reportError(error: unknown, context: ErrorContext): void {
  if (!store.bodhinoxErrorReport?.sink) return;
  try { send(buildErrorReport(error, context)); } catch { /* reporting must never break the caller */ }
}

/** The same sink for a browser report that POST /api/ops/client-error already validated. */
export function reportClientReport(report: ErrorReport): void {
  if (!store.bodhinoxErrorReport?.sink) return;
  try { send(report); } catch { /* never throws */ }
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
