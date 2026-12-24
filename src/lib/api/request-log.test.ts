// v1.3-o: the /api/v1 request log wrapper. Off it is a pass-through; on it never changes what the caller gets but the id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  writes: [] as { ctx: unknown; sql: string; values: unknown[] }[],
  write: (async () => 1) as () => Promise<number>,
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.writes.push({ ctx, sql: strings.join('?'), values });
      return h.write();
    },
  }),
}));

import { MAX_PENDING_LOG_WRITES } from './logs-config';
import { flushApiRequestLog, noteApiCaller, withApiLog } from './request-log';

const KEY = '11111111-1111-4111-8111-111111111111', ACCOUNT = '22222222-2222-4222-8222-222222222222';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const req = (method = 'GET') => new Request('https://x.test/api/v1/contacts/918888?phone=919999', { method, headers: { 'X-Request-Id': 'mine' } });
const known = (answer: () => Response | Promise<Response>) => withApiLog('/api/v1/contacts/:id', async (request: Request) => {
  noteApiCaller(request, { keyId: KEY, accountId: ACCOUNT });
  return answer();
});

beforeEach(() => { h.writes = []; h.write = async () => 1; vi.stubEnv('API_LOGS_ENABLED', 'true'); });
afterEach(async () => { await flushApiRequestLog(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('withApiLog', () => {
  it.each(['', 'false', 'TRUE', '1'])('is a pass-through while the switch is %j', async (value) => {
    vi.stubEnv('API_LOGS_ENABLED', value);
    const response = new Response('x');
    expect(await known(() => response)(req())).toBe(response);
    expect(response.headers.has('X-Request-Id')).toBe(false);
    expect(h.writes).toEqual([]);
  });

  it('sets its own request id and writes one row with the template, never the real path', async () => {
    const response = await known(() => new Response('{}', { status: 201 }))(req('POST'));
    const id = response.headers.get('X-Request-Id')!;
    expect(id).toMatch(UUID);
    await flushApiRequestLog();
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].ctx).toEqual({ accountId: ACCOUNT, role: 'owner' });
    expect(h.writes[0].values.slice(0, 6)).toEqual([id, ACCOUNT, KEY, 'POST', '/api/v1/contacts/:id', 201]);
    expect(h.writes[0].values[6]).toBeGreaterThanOrEqual(0);
    expect(h.writes[0].values).toHaveLength(7);
    expect(JSON.stringify(h.writes)).not.toMatch(/918888|919999|mine/);
  });

  it('writes nothing for a call without a known key', async () => {
    const response = await withApiLog('/api/v1/me', async () => new Response(null, { status: 401 }))(req());
    expect(response.headers.get('X-Request-Id')).toMatch(UUID);
    expect(h.writes).toEqual([]);
  });

  it('writes only the first 429 of a key in a minute, and everything else', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const limited = known(() => new Response(null, { status: 429 }));
      for (let i = 0; i < 5; i++) { expect((await limited(req())).headers.get('X-Request-Id')).toMatch(UUID); await flushApiRequestLog(); }
      await known(() => new Response())(req());
      await flushApiRequestLog();
      expect(h.writes.map((w) => w.values[5])).toEqual([429, 200]);
      vi.setSystemTime(Date.now() + 60_000);
      await limited(req());
      expect(h.writes).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a throw as a 500 and rethrows it', async () => {
    const error = new Error('boom');
    await expect(known(() => { throw error; })(req())).rejects.toBe(error);
    expect(h.writes[0].values[5]).toBe(500);
  });

  it('answers without waiting for the write, and a failed write changes nothing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = () => {};
    h.write = () => new Promise((_resolve, reject) => { fail = () => reject(Object.assign(new Error('row 919999'), { code: 'P2010' })); });
    const response = await known(() => new Response('body'))(req());
    expect(await response.text()).toBe('body');
    fail();
    await flushApiRequestLog();
    expect(errors.mock.calls).toEqual([['[api-log] write failed', { code: 'P2010' }]]);
  });

  it('drops writes beyond the cap instead of queueing them, and says so once', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const release: (() => void)[] = [];
    h.write = () => new Promise((resolve) => release.push(() => resolve(1)));
    const call = known(() => new Response());
    for (let i = 0; i < MAX_PENDING_LOG_WRITES + 5; i++) expect((await call(req())).status).toBe(200);
    expect(h.writes).toHaveLength(MAX_PENDING_LOG_WRITES);
    expect(warnings).toHaveBeenCalledTimes(1);
    release.forEach((done) => done());
    await flushApiRequestLog();
    h.write = async () => 1;
    await call(req());
    expect(h.writes).toHaveLength(MAX_PENDING_LOG_WRITES + 1);
  });

  it('hands the route its params, and copies a response whose headers are locked', async () => {
    const handler = withApiLog('/api/v1/contacts/:id', async (_request: Request, { params }: { params: Promise<{ id: string }> }) =>
      new Response((await params).id));
    expect(await (await handler(req(), { params: Promise.resolve({ id: 'c1' }) })).text()).toBe('c1');
    const locked = new Response('kept', { status: 202 });
    vi.spyOn(locked.headers, 'set').mockImplementation(() => { throw new TypeError('immutable'); });
    const copy = await known(() => locked)(req());
    expect([copy.status, await copy.text()]).toEqual([202, 'kept']);
    expect(copy.headers.get('X-Request-Id')).toMatch(UUID);
  });
});
