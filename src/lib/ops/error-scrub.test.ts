import { describe, expect, it } from 'vitest';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { allowedTags, allowlistEvent, buildErrorReport, errorCode, hashAccountId, parseV8Stack, safeName, scrubText, toSentryEvent } from './error-scrub';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const UUID = '0b5d6f1e-5a43-4c55-9f5e-0e6f2d3a9a10';

describe('[v1.1-b] scrubText', () => {
  it('removes emails, phone numbers, URLs, UUIDs, JWTs and long tokens', () => {
    const input = `mail priya@example.com phone +91 98765 43210 or 9876543210 at https://app.example.com/my-booking/abc?token=zzz `
      + `id ${UUID} jwt ${JWT} Bearer sk_live_short hex ${'a1'.repeat(16)} b64 ${'QUJD'.repeat(6)}`;
    const out = scrubText(input);
    for (const secret of ['priya@example.com', '98765', '9876543210', 'app.example.com', 'token=zzz', UUID, JWT, 'sk_live_short', 'a1a1a1a1', 'QUJDQUJD']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('[redacted]');
  });
  it('truncates to 200 characters', () => {
    expect(scrubText('word '.repeat(100))).toHaveLength(200);
  });
});

describe('[v1.1-b] buildErrorReport', () => {
  it('a plain Error with customer text keeps only its name', () => {
    const report = buildErrorReport(new Error('Customer Priya +919876543210 wrote: my address is 12 Lane'), { source: 'worker' });
    expect(report.name).toBe('Error');
    expect(report.message).toBe('[redacted]');
    expect(JSON.stringify(report)).not.toContain('Priya');
  });
  it('an AuthError drops its message (callers pass product names, CSV headers) and keeps only its code', () => {
    const error = new AuthError('"Priya Silk Saree" has no image to send', 400, 'missing_image');
    const report = buildErrorReport(error, { source: 'web' });
    expect(report).toMatchObject({ name: 'AuthError', message: '[redacted]', tags: { auth_code: 'missing_image' } });
    expect(JSON.stringify(report)).not.toContain('Priya');
    expect(buildErrorReport(new ForbiddenError('The CSV has no "Customer Name" column'), { source: 'web' }))
      .toMatchObject({ name: 'AuthError', message: '[redacted]', tags: { auth_code: 'forbidden' } });
    expect(buildErrorReport(new AuthError('x', 400, 'Not A Code!'), { source: 'web' }).tags.auth_code).toBeUndefined();
  });
  it('a class built from constants keeps its scrubbed message', () => {
    const error = Object.assign(new Error('lane busy for priya@example.com'), { name: 'LaneBusyError' });
    expect(buildErrorReport(error, { source: 'worker' }).message).toBe('lane busy for [redacted]');
  });
  it('a Prisma-style error yields only its name and error code', () => {
    const error = Object.assign(new Error('Unique constraint failed: INSERT INTO contacts (phone) VALUES (\'+919876543210\')'),
      { name: 'PrismaClientKnownRequestError', code: 'P2002', meta: { message: 'SELECT * FROM contacts WHERE phone = \'+919876543210\'' } });
    const report = buildErrorReport(error, { source: 'web' });
    expect(report.name).toBe('PrismaClientKnownRequestError');
    expect(report.message).toBe('[redacted]');
    expect(report.tags.error_code).toBe('P2002');
    expect(JSON.stringify(report)).not.toContain('9876543210');
    expect(JSON.stringify(report)).not.toContain('SELECT');
  });
  it('error codes come from the same candidates as dataError and must look like a code', () => {
    expect(errorCode({ meta: { driverAdapterError: { cause: { originalCode: '23505' } } } })).toBe('23505');
    expect(errorCode({ code: 'not a code' })).toBeNull();
    expect(errorCode('x')).toBeNull();
  });
  it('non-Error throwables become NonError; odd names become Error', () => {
    expect(buildErrorReport('secret string', { source: 'web' })).toMatchObject({ name: 'NonError', message: '[redacted]', frames: [] });
    expect(buildErrorReport({ message: 'x' }, { source: 'web' }).name).toBe('NonError');
    expect(safeName('Bad Name!')).toBe('Error');
    expect(safeName('TypeError')).toBe('TypeError');
  });
  it('hashAccountId is 16 hex characters and stable', () => {
    expect(hashAccountId(UUID)).toMatch(/^[0-9a-f]{16}$/);
    expect(hashAccountId(UUID)).toBe(hashAccountId(UUID));
    expect(hashAccountId(UUID)).not.toBe(hashAccountId('1b5d6f1e-5a43-4c55-9f5e-0e6f2d3a9a10'));
    expect(buildErrorReport(new Error('x'), { source: 'worker', accountId: UUID }).tags.account).toBe(hashAccountId(UUID));
  });
});

describe('[v1.1-b] parseV8Stack', () => {
  it('never returns the message line and drops odd function names', () => {
    const stack = [
      'Error: customer at /app/secret.js:1:1 priya@example.com',
      'with a second message line at foo (/x.js:9:9)',
      '    at handleJob (/app/.next/server/chunks/abc.js:10:20)',
      '    at async Promise.all (index 0)',
      '    at "weird(fn)" (/app/node_modules/pg/lib/client.js:3:4)',
      '    at file:///app/src/lib/jobs/worker.ts:5:6',
    ].join('\n');
    const frames = parseV8Stack(stack);
    expect(frames).toEqual([
      { file: '/app/.next/server/chunks/abc.js', fn: 'handleJob', line: 10, col: 20, inApp: true },
      { file: '/app/node_modules/pg/lib/client.js', line: 3, col: 4, inApp: false },
      { file: '/app/src/lib/jobs/worker.ts', line: 5, col: 6, inApp: true },
    ]);
    expect(JSON.stringify(frames)).not.toContain('priya');
    expect(JSON.stringify(frames)).not.toContain('secret.js');
  });
  it('never reads frame-shaped lines inside the message, and drops frames whose file is not a path', () => {
    const error = new Error('outer failed\n    at +91 98765 43210:1:2\n    at Priya (Lane 12 Bangalore:3:4)');
    const frames = buildErrorReport(error, { source: 'worker' }).frames;
    expect(frames.length).toBeGreaterThan(0);
    expect(JSON.stringify(frames)).not.toMatch(/98765|Priya|Lane 12/);
    // Without the message to cut, a non-path file is still dropped.
    expect(parseV8Stack('Error: x\n    at +91 98765 43210:1:2\n    at f (C:\\app\\x.js:1:2)\n    at node:internal/process/task_queues:95:5'))
      .toEqual([{ file: 'C:\\app\\x.js', fn: 'f', line: 1, col: 2, inApp: true }, { file: 'node:internal/process/task_queues', line: 95, col: 5, inApp: true }]);
  });
  it('keeps at most 40 frames', () => {
    const stack = ['Error: x', ...Array.from({ length: 60 }, (_, i) => `    at f${i} (/a.js:${i + 1}:1)`)].join('\n');
    expect(parseV8Stack(stack)).toHaveLength(40);
    expect(parseV8Stack(undefined)).toEqual([]);
  });
});

describe('[v1.1-b] tags and events', () => {
  it('drops unknown tags and values failing their pattern', () => {
    expect(allowedTags({ source: 'worker', job_type: 'broadcast.dispatch', phone: '+919876543210', route: '/contacts/[id]', method: 'get',
      account: 'not-a-hash', final: 'true', build: 'XYZ', boundary: 'page', origin: 'uncaughtException', digest: '12345abc' }))
      .toEqual({ source: 'worker', job_type: 'broadcast.dispatch', route: '/contacts/[id]', final: 'true', boundary: 'page', origin: 'uncaughtException', digest: '12345abc' });
    // Values are clipped to 100 characters before the pattern check.
    expect(allowedTags({ route: `/${'a'.repeat(150)}` }).route).toHaveLength(100);
    expect(allowedTags({ route: '/my-booking/abc?token=1' })).toEqual({});
  });
  it('toSentryEvent orders frames oldest first and marks fatal as unhandled', () => {
    const event = toSentryEvent({ name: 'Error', message: '[redacted]', level: 'fatal', tags: { source: 'web' },
      frames: [{ file: '/new.js', line: 1, col: 1, inApp: true }, { file: '/old.js', line: 2, col: 2, inApp: true }] }, { release: 'abc1234', environment: 'production' });
    expect(event.exception.values[0].stacktrace.frames.map((f) => f.filename)).toEqual(['/old.js', '/new.js']);
    expect(event.exception.values[0].mechanism).toEqual({ type: 'generic', handled: false });
    expect(event).toMatchObject({ platform: 'node', level: 'fatal', release: 'abc1234', environment: 'production' });
  });
  it('allowlistEvent keeps only the allowed keys and none of the planted values', () => {
    const planted = ['PLANT_URL', 'PLANT_HEADER', 'PLANT_COOKIE', 'PLANT_QUERY', 'PLANT_DATA', 'PLANT_USER', 'PLANT_CONTEXT', 'PLANT_EXTRA',
      'PLANT_CRUMB', 'PLANT_SERVER', 'PLANT_MODULE', 'PLANT_VAR', 'PLANT_LINE', 'PLANT_MESSAGE', 'PLANT_TAG'];
    const event = {
      event_id: '0123456789abcdef0123456789abcdef', timestamp: 1765800000, platform: 'node', level: 'error', release: 'abc1234', environment: 'production',
      request: { url: 'https://x/PLANT_URL', headers: { authorization: 'PLANT_HEADER' }, cookies: { s: 'PLANT_COOKIE' }, query_string: 'PLANT_QUERY', data: 'PLANT_DATA' },
      user: { email: 'PLANT_USER' }, contexts: { os: { name: 'PLANT_CONTEXT' } }, extra: { x: 'PLANT_EXTRA' },
      breadcrumbs: [{ message: 'PLANT_CRUMB' }], server_name: 'PLANT_SERVER', modules: { PLANT_MODULE: '1' }, message: 'PLANT_MESSAGE',
      tags: { source: 'web', secret: 'PLANT_TAG' },
      exception: { values: [{ type: 'Error', value: '[redacted]', mechanism: { type: 'generic', handled: true },
        stacktrace: { frames: [{ filename: '/a.js', function: 'f', lineno: 1, colno: 2, in_app: true, vars: { a: 'PLANT_VAR' },
          context_line: 'PLANT_LINE', pre_context: ['PLANT_LINE'], post_context: ['PLANT_LINE'] }] } }] },
      sdk: { name: 'sentry.javascript.node', version: '11.27.0', integrations: ['x'] },
    };
    const out = allowlistEvent(event);
    expect(out).not.toBe(event);
    const text = JSON.stringify(out);
    for (const value of planted) expect(text).not.toContain(value);
    expect(Object.keys(out).sort()).toEqual(['environment', 'event_id', 'exception', 'level', 'platform', 'release', 'sdk', 'tags', 'timestamp']);
    expect((out as unknown as { exception: { values: { stacktrace: { frames: object[] } }[] } }).exception.values[0].stacktrace.frames[0])
      .toEqual({ filename: '/a.js', function: 'f', lineno: 1, colno: 2, in_app: true });
    expect((out as unknown as { sdk: object }).sdk).toEqual({ name: 'sentry.javascript.node', version: '11.27.0' });
  });
  it('allowlistEvent drops frames whose filename is not a path', () => {
    const out = allowlistEvent({ exception: { values: [{ type: 'Error', value: '[redacted]', stacktrace: { frames: [
      { filename: '+91 98765 43210', lineno: 1 }, { filename: 'Priya wrote this', lineno: 2 }, { lineno: 3 }, { filename: '/_next/static/chunks/a.js', lineno: 4, in_app: true },
    ] } }] } });
    const frames = (out as unknown as { exception: { values: { stacktrace: { frames: object[] } }[] } }).exception.values[0].stacktrace.frames;
    expect(frames).toEqual([{ filename: '/_next/static/chunks/a.js', lineno: 4, in_app: true }]);
  });
});
