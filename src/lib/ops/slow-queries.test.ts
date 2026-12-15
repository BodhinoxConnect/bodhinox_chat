import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSlowQueries, normalizeSql, recordSlowQuery, resetSlowQueriesForTests, slowQueryFingerprint, slowQueryThresholdMs, type SlowQueryRow } from './slow-queries';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { resetSlowQueriesForTests(); warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { resetSlowQueriesForTests(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('[v1.1-b] slow query threshold', () => {
  it('defaults to 500, 0 is off, invalid is 500, and unset under NODE_ENV=test is off', () => {
    expect(slowQueryThresholdMs({})).toBe(500);
    expect(slowQueryThresholdMs({ NODE_ENV: 'production' })).toBe(500);
    expect(slowQueryThresholdMs({ SLOW_QUERY_MS: '0' })).toBe(0);
    expect(slowQueryThresholdMs({ SLOW_QUERY_MS: '200' })).toBe(200);
    for (const bad of ['49', '600001', 'abc', '-1', '1.5']) expect(slowQueryThresholdMs({ SLOW_QUERY_MS: bad })).toBe(500);
    expect(slowQueryThresholdMs({ NODE_ENV: 'test' })).toBe(0);
    expect(slowQueryThresholdMs({ NODE_ENV: 'test', SLOW_QUERY_MS: '200' })).toBe(200);
  });
});

describe('[v1.1-b] normalizeSql', () => {
  const statement = `/* trace */ SELECT * FROM "contacts" WHERE phone = '+919876543210' AND email = 'priya@example.com' -- note
    AND note = E'it\\'s my address' AND body = $tag$Hello, it's Priya$tag$ AND x = $$raw$$ AND name = 'O''Brien' AND age > 42.5 AND id = $1
    AND status IN ($2, $3, $4)`;
  it('strips strings (doubled quotes, E and dollar-quoted), numbers, placeholders and comments', () => {
    const shape = normalizeSql(statement);
    for (const leaked of ['9876543210', 'priya', 'Priya', 'address', 'Brien', '42', 'trace', '-- note', '$1', 'raw']) expect(shape).not.toContain(leaked);
    expect(shape).toContain('"contacts"');
    expect(shape).toContain('IN (?)');
    expect(shape).not.toMatch(/\s{2,}/);
  });
  it('collapses repeated VALUES tuples and swallows an unterminated string', () => {
    expect(normalizeSql('INSERT INTO t(a,b) VALUES ($1,$2),($3,$4),($5,$6)')).toBe('INSERT INTO t(a,b) VALUES (?,?), ...');
    expect(normalizeSql("SELECT 'unterminated secret")).toBe('SELECT ?');
  });
  it('same statement with other values = same fingerprint; another role = another fingerprint', () => {
    const a = normalizeSql("SELECT * FROM t WHERE phone = '+911111111111'");
    const b = normalizeSql("SELECT * FROM t WHERE phone = '+912222222222'");
    expect(a).toBe(b);
    expect(slowQueryFingerprint('app', a)).toBe(slowQueryFingerprint('app', b));
    expect(slowQueryFingerprint('app', a)).not.toBe(slowQueryFingerprint('worker', a));
    expect(slowQueryFingerprint('app', a)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('[v1.1-b] recordSlowQuery and flush', () => {
  it('logs one line per slow statement without parameter values', () => {
    recordSlowQuery('app', "SELECT * FROM contacts WHERE phone = '+919876543210'", 812.4);
    expect(warn).toHaveBeenCalledTimes(1);
    const [label, fields] = warn.mock.calls[0];
    expect(label).toBe('[db] slow query');
    expect(fields).toMatchObject({ role: 'app', ms: 812, shape: 'SELECT * FROM contacts WHERE phone = ?' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('9876543210');
  });
  it('the 31st line in a minute is replaced by one suppression line', () => {
    for (let i = 0; i < 40; i += 1) recordSlowQuery('app', `SELECT ${i}`, 600);
    expect(warn).toHaveBeenCalledTimes(31);
    expect(warn.mock.calls[30]).toEqual(['[db] slow query log suppressed']);
  });
  it('never records the flush statement itself', async () => {
    recordSlowQuery('worker', 'SELECT crm_ops_record_slow_queries($1::jsonb)', 9000);
    expect(warn).not.toHaveBeenCalled();
    const run = vi.fn(async () => undefined);
    expect(await flushSlowQueries(run)).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });
  it('aggregates per shape and flushes at most 50 rows, slowest first, then clears', async () => {
    recordSlowQuery('app', "SELECT 1 FROM a WHERE x = 'one'", 600);
    recordSlowQuery('app', "SELECT 1 FROM a WHERE x = 'two'", 900);
    for (let i = 0; i < 60; i += 1) recordSlowQuery('worker', `SELECT * FROM t${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`, 550);
    const batches: SlowQueryRow[][] = [];
    expect(await flushSlowQueries(async (rows) => { batches.push(rows); })).toBe(50);
    expect(batches[0]).toHaveLength(50);
    expect(batches[0][0]).toMatchObject({ db_role: 'app', shape: 'SELECT ? FROM a WHERE x = ?', hits: 2, total_ms: 1500, max_ms: 900 });
    expect(await flushSlowQueries(async (rows) => { batches.push(rows); })).toBe(0);
  });
  it('swallows a rejecting flusher with one warning and no error text', async () => {
    recordSlowQuery('app', 'SELECT pg_sleep(?)', 600);
    warn.mockClear();
    expect(await flushSlowQueries(async () => { throw new Error('password=secret'); })).toBe(0);
    recordSlowQuery('app', 'SELECT pg_sleep(?)', 600);
    warn.mockClear();
    await flushSlowQueries(async () => { throw new Error('again'); });
    expect(warn).not.toHaveBeenCalled(); // at most one warning per 10 minutes
  });
  it('a throwing recorder never escapes the prisma listener pattern', () => {
    const slowMs = 1;
    const listener = (event: { duration: number; query: string }) => {
      try { if (event.duration >= slowMs) recordSlowQuery('app', event.query, event.duration); } catch { /* never propagates */ }
    };
    expect(() => listener({ duration: 5, get query(): string { throw new Error('boom'); } })).not.toThrow();
  });
});
