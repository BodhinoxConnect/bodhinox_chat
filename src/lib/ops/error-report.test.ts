import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEnvelopeSink, envelopeTarget, retryAfterMs, errorTrackingConfig, flushErrorReports, initErrorReporting, reportClientReport, reportError, resetErrorReportingForTests } from './error-report';
import { allowlistEvent, type ErrorReport } from './error-scrub';

const ON = { ERROR_TRACKING_ENABLED: 'true', ERROR_TRACKING_DSN: 'https://publickey@errors.example.com/42' };
const EVENTS = ['uncaughtException', 'uncaughtExceptionMonitor', 'unhandledRejection'] as const;
const listeners = () => Object.fromEntries(EVENTS.map((e) => [e, process.listeners(e)])) as Record<(typeof EVENTS)[number], unknown[]>;
let before: ReturnType<typeof listeners>;

function fakeSink() {
  return { init: vi.fn(), captureEvent: vi.fn<(event: unknown) => string>(() => 'event-id'), flush: vi.fn(async () => true) };
}

beforeEach(() => { resetErrorReportingForTests(); before = listeners(); });
afterEach(() => {
  for (const event of EVENTS) for (const l of process.listeners(event)) if (!before[event].includes(l)) process.off(event, l as never);
  resetErrorReportingForTests();
  vi.restoreAllMocks();
});

describe('[v1.1-b] error reporting switch', () => {
  it('is off unless ERROR_TRACKING_ENABLED is exactly true with an https DSN', () => {
    expect(errorTrackingConfig({})).toBeNull();
    expect(errorTrackingConfig({ ...ON, ERROR_TRACKING_ENABLED: 'TRUE' })).toBeNull();
    expect(errorTrackingConfig({ ...ON, ERROR_TRACKING_ENABLED: '1' })).toBeNull();
    expect(errorTrackingConfig({ ERROR_TRACKING_ENABLED: 'true' })).toBeNull();
    expect(errorTrackingConfig({ ...ON, ERROR_TRACKING_DSN: 'http://key@errors.example.com/1' })).toBeNull();
    expect(errorTrackingConfig({ ...ON, ERROR_TRACKING_DSN: 'not a url' })).toBeNull();
    expect(errorTrackingConfig({ ...ON, APP_ENV: 'staging', RAILWAY_GIT_COMMIT_SHA: 'abc1234' }))
      .toEqual({ dsn: ON.ERROR_TRACKING_DSN, environment: 'staging', release: 'abc1234' });
    expect(errorTrackingConfig({ ...ON, ERROR_TRACKING_ENVIRONMENT: 'prod-in' })?.environment).toBe('prod-in');
    expect(errorTrackingConfig(ON)?.environment).toBe('production');
  });

  it('off: no sink, no network, no process handlers, and reportError / flush do nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const env of [{}, { ...ON, ERROR_TRACKING_ENABLED: 'TRUE' }, { ...ON, ERROR_TRACKING_ENABLED: '1' }, { ERROR_TRACKING_ENABLED: 'true' },
      { ...ON, ERROR_TRACKING_DSN: 'http://key@errors.example.com/1' }]) {
      const createSink = vi.fn();
      await initErrorReporting('worker', { env, createSink });
      await initErrorReporting('web', { env, createSink });
      expect(createSink).not.toHaveBeenCalled();
    }
    reportError(new Error('x'), { source: 'web' });
    await flushErrorReports(10);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const event of EVENTS) expect(process.listenerCount(event)).toBe(before[event].length);
  });
});

describe('[v1.1-b] error reporting on (fake sink)', () => {
  it('inits with the allowlist as beforeSend, and captures a scrubbed event', async () => {
    const sdk = fakeSink();
    await initErrorReporting('web', { env: { ...ON, RAILWAY_GIT_COMMIT_SHA: 'abc1234' }, createSink: async () => sdk as never });
    expect(sdk.init).toHaveBeenCalledTimes(1);
    const options = sdk.init.mock.calls[0][0] as Record<string, unknown>;
    expect(options).toEqual({ dsn: ON.ERROR_TRACKING_DSN, release: 'abc1234', environment: 'production', beforeSend: allowlistEvent });
    reportError(new Error('Customer +919876543210 priya@example.com'), { source: 'web', route: '/contacts/[id]', routeType: 'render', method: 'GET' });
    expect(sdk.captureEvent).toHaveBeenCalledTimes(1);
    const event = sdk.captureEvent.mock.calls[0][0];
    expect(event).toMatchObject({ level: 'error', tags: { source: 'web', route: '/contacts/[id]', route_type: 'render', method: 'GET' },
      exception: { values: [{ type: 'Error', value: '[redacted]' }] } });
    expect(JSON.stringify(event)).not.toMatch(/9876543210|priya/);
    await flushErrorReports(100);
    expect(sdk.flush).toHaveBeenCalledWith(100);
  });

  it('web installs the exception monitor and an extra rejection listener only when one already exists', async () => {
    await initErrorReporting('web', { env: ON, createSink: async () => fakeSink() as never });
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before.uncaughtExceptionMonitor.length + 1);
    expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException.length);
    expect(process.listenerCount('unhandledRejection')).toBe(before.unhandledRejection.length + (before.unhandledRejection.length > 0 ? 1 : 0));
  });

  it('under Next (NEXT_RUNTIME=nodejs) web always adds a rejection listener that reports', async () => {
    const sdk = fakeSink();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    try {
      await initErrorReporting('web', { env: ON, createSink: async () => sdk as never });
    } finally { vi.unstubAllEnvs(); }
    const added = process.listeners('unhandledRejection').filter((l) => !before.unhandledRejection.includes(l));
    expect(added).toHaveLength(1);
    (added[0] as (reason: unknown) => void)(new Error('late rejection'));
    expect(sdk.captureEvent.mock.calls[0][0]).toMatchObject({ tags: { source: 'web', origin: 'unhandledRejection' } });
  });

  it('worker installs one uncaughtException handler that stops new work, logs class and frames, reports fatal, flushes and exits 1', async () => {
    const sdk = fakeSink();
    const onFatal = vi.fn();
    await initErrorReporting('worker', { env: ON, createSink: async () => sdk as never, onFatal });
    const added = process.listeners('uncaughtException').filter((l) => !before.uncaughtException.includes(l));
    expect(added).toHaveLength(1);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    (added[0] as (error: Error, origin: string) => void)(new TypeError('crash for priya@example.com'), 'uncaughtException');
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal.mock.invocationCallOrder[0]).toBeLessThan(sdk.captureEvent.mock.invocationCallOrder[0]);
    const logged = String(errors.mock.calls[0][0]);
    expect(logged).toMatch(/^\[worker\] uncaught exception TypeError\n {4}at /);
    expect(logged).not.toContain('priya');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(sdk.captureEvent.mock.calls[0][0]).toMatchObject({ level: 'fatal', tags: { source: 'worker', origin: 'uncaughtException' } });
    expect(sdk.flush).toHaveBeenCalledWith(2000);
  });

  it('drops the 61st report within a minute', async () => {
    const sdk = fakeSink();
    await initErrorReporting('web', { env: ON, createSink: async () => sdk as never });
    for (let i = 0; i < 61; i += 1) reportError(new Error(`e${i}`), { source: 'web' });
    expect(sdk.captureEvent).toHaveBeenCalledTimes(60);
  });

  it('browser reports have their own budget: 300 client posts never block server reports', async () => {
    const sdk = fakeSink();
    await initErrorReporting('web', { env: ON, createSink: async () => sdk as never });
    const client: ErrorReport = { name: 'TypeError', message: '[redacted]', frames: [], level: 'error', tags: { source: 'client' } };
    for (let i = 0; i < 300; i += 1) reportClientReport(client);
    expect(sdk.captureEvent).toHaveBeenCalledTimes(20);
    reportError(new Error('server'), { source: 'web' });
    expect(sdk.captureEvent).toHaveBeenCalledTimes(21);
    expect(sdk.captureEvent.mock.calls[20][0]).toMatchObject({ tags: { source: 'web' } });
  });

  it('a sink that cannot start leaves reporting off and logs one line without the DSN', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await initErrorReporting('worker', { env: ON, createSink: async () => { throw new Error(`cannot load ${ON.ERROR_TRACKING_DSN}`); } });
    expect(errors.mock.calls).toEqual([['[ops] error tracking unavailable']]);
    expect(process.listenerCount('uncaughtException')).toBe(before.uncaughtException.length);
    const throwingInit = { ...fakeSink(), init: vi.fn(() => { throw new Error('bad dsn'); }) };
    await initErrorReporting('web', { env: ON, createSink: async () => throwingInit as never });
    reportError(new Error('x'), { source: 'web' });
    expect(throwingInit.captureEvent).not.toHaveBeenCalled();
  });

  it('reportError never throws, even when the sink does', async () => {
    const sdk = { ...fakeSink(), captureEvent: vi.fn(() => { throw new Error('sink broke'); }) };
    await initErrorReporting('web', { env: ON, createSink: async () => sdk as never });
    expect(() => reportError(new Error('x'), { source: 'web' })).not.toThrow();
  });
});

describe('[v1.1-b] envelope sink (fetch, no SDK)', () => {
  const dsn = 'https://abc123@o1.ingest.example.com/team/42';

  it('derives the envelope endpoint and auth header from the DSN, and refuses a DSN without key or project', () => {
    expect(envelopeTarget(dsn)).toEqual({ url: 'https://o1.ingest.example.com/team/api/42/envelope/',
      auth: 'Sentry sentry_version=7, sentry_key=abc123, sentry_client=bodhinox-error-report/1' });
    expect(() => envelopeTarget('https://o1.ingest.example.com/42')).toThrow();
    expect(() => envelopeTarget('https://abc@o1.ingest.example.com/')).toThrow();
    expect(() => envelopeTarget('http://abc@o1.ingest.example.com/1')).toThrow();
  });

  it('posts one envelope per event holding only allowlisted fields; flush waits; a failing post is swallowed', async () => {
    let release: () => void = () => undefined;
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { release = () => resolve(new Response(null, { status: 200 })); }));
    const sink = createEnvelopeSink(fetchImpl);
    sink.init({ dsn, release: 'abc1234', environment: 'production', beforeSend: allowlistEvent });
    sink.captureEvent({ platform: 'node', level: 'error', environment: 'production',
      exception: { values: [{ type: 'Error', value: '[redacted]', stacktrace: { frames: [] }, mechanism: { type: 'generic', handled: true } }] },
      tags: { source: 'web' }, request: { url: 'https://app/x?token=PLANTED' }, user: { email: 'PLANTED@example.com' } } as never);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://o1.ingest.example.com/team/api/42/envelope/');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-sentry-envelope' } });
    const lines = String(init?.body).trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[1])).toMatchObject({ type: 'event' });
    const event = JSON.parse(lines[2]);
    expect(event).toMatchObject({ level: 'error', release: 'abc1234', environment: 'production', tags: { source: 'web' },
      sdk: { name: 'bodhinox.error-report', version: '1' } });
    expect(event.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(String(init?.body)).not.toContain('PLANTED');
    expect(await sink.flush(5)).toBe(false);
    release();
    expect(await sink.flush(1000)).toBe(true);
    const failing = createEnvelopeSink(vi.fn<typeof fetch>(async () => { throw new Error('network down'); }));
    failing.init({ dsn, environment: 'production', beforeSend: allowlistEvent });
    expect(() => failing.captureEvent({ platform: 'node', level: 'error', environment: 'production', exception: { values: [] }, tags: {} })).not.toThrow();
    expect(await failing.flush(1000)).toBe(true);
  });

  it('a 429 pauses sending for Retry-After (dropped, not queued), then sends again', async () => {
    let clock = 1_000_000;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
    const sink = createEnvelopeSink(fetchImpl, () => clock);
    sink.init({ dsn, environment: 'production', beforeSend: allowlistEvent });
    const event = { platform: 'node' as const, level: 'error' as const, environment: 'production', exception: { values: [] }, tags: {} };
    sink.captureEvent(event);
    await sink.flush(1000);
    sink.captureEvent(event);
    clock += 119_000;
    sink.captureEvent(event);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 2_000;
    sink.captureEvent(event);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(retryAfterMs(null)).toBe(60_000);
    expect(retryAfterMs('99999')).toBe(3_600_000);
    expect(retryAfterMs(new Date(1_030_000).toUTCString(), 1_000_000)).toBe(30_000);
  });

  it('switched on with the default sink, a bad DSN leaves reporting off with one log line', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await initErrorReporting('web', { env: { ...ON, ERROR_TRACKING_DSN: 'https://errors.example.com/42' } });
    reportError(new Error('x'), { source: 'web' });
    expect(errors.mock.calls).toEqual([['[ops] error tracking unavailable']]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
