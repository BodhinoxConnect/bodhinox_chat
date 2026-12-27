import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => { throw new Error('no database in this test'); } }));

import type { ProviderEndedCall } from '@/lib/voice/provider-receipts';
import {
  fetchRecordPage, parsePlivoRecord, plivoCredentials, plivoFilterTime, readPlivoRecords, RECORDS_RUN_BUDGET_MS, type RecordsReaderDeps,
} from './plivo-records';

// Not real: no test in this repository holds a Plivo credential.
const credentials = { authId: 'MATESTTESTTESTTEST00', authToken: 'test-plivo-token-000000000000000000000000' };
const NOW = Date.UTC(2027, 2, 20, 10, 0, 0);
const MINUTE = 60_000, HOUR = 3_600_000;
/** Where read_to ends after a full run at NOW: a record may appear five minutes late. */
const COMPLETE = new Date(NOW - 5 * MINUTE);
const CALLER = '+919812345678', LINE = '+918012345678';

const record = (n: number, endMs: number, change: object = {}) => ({
  call_uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, from_number: CALLER, to_number: LINE, call_direction: 'inbound',
  call_duration: 30, initiation_time: plivoFilterTime(new Date(endMs - 40_000)), answer_time: plivoFilterTime(new Date(endMs - 30_000)),
  end_time: plivoFilterTime(new Date(endMs)), hangup_cause_code: 4000, hangup_source: 'customer', total_amount: '0.01500', ...change,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Plivo, played by the test: records by end time, filtered and paged like the real list. */
function plivo(records: ReturnType<typeof record>[]) {
  const requests: { from: number; to: number; offset: number; url: string; init: RequestInit }[] = [];
  const fetcher = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const at = (name: string) => Date.parse(`${url.searchParams.get(name)!.replace(' ', 'T')}Z`);
    const from = at('end_time__gte'), to = at('end_time__lte'), offset = Number(url.searchParams.get('offset'));
    requests.push({ from, to, offset, url: input, init });
    const found = records.filter((r) => { const end = Date.parse(`${r.end_time.replace(' ', 'T')}Z`); return end >= from && end <= to; });
    return json({ api_id: 'x', meta: { limit: 20, offset, total_count: found.length, previous: null, next: null }, objects: found.slice(offset, offset + 20) });
  }) as unknown as typeof fetch;
  return { requests, fetcher };
}

function reader(change: Partial<RecordsReaderDeps> = {}) {
  const stored: ProviderEndedCall[] = [], advanced: Date[] = [], deepened: Date[] = [];
  const deps: RecordsReaderDeps = {
    credentials, state: { readTo: new Date(NOW - 2 * MINUTE), deepAt: new Date(NOW - 10 * MINUTE), deepTo: null }, clock: () => NOW,
    store: async (calls) => { stored.push(...calls); return calls.length; },
    advance: async (to) => { advanced.push(to); },
    advanceDeep: async (to) => { deepened.push(to); },
    ...change,
  };
  return { deps, stored, advanced, deepened };
}

let logged: string[];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('plivoCredentials', () => {
  it('needs both names', () => {
    expect(plivoCredentials({})).toBeNull();
    expect(plivoCredentials({ PLIVO_AUTH_ID: 'MATEST', PLIVO_AUTH_TOKEN: ' ' })).toBeNull();
    expect(plivoCredentials({ PLIVO_AUTH_TOKEN: 't' })).toBeNull();
    expect(plivoCredentials({ PLIVO_AUTH_ID: ' MATEST ', PLIVO_AUTH_TOKEN: ' t ' })).toEqual({ authId: 'MATEST', authToken: 't' });
  });
  it('is off on staging, also with both names', () => {
    const keys = { PLIVO_AUTH_ID: 'MATEST', PLIVO_AUTH_TOKEN: 't' };
    for (const APP_ENV of ['staging', 'prod']) expect(plivoCredentials({ ...keys, APP_ENV })).toBeNull();
    expect(plivoCredentials({ ...keys, APP_ENV: 'production' })).not.toBeNull();
  });
});

describe('parsePlivoRecord', () => {
  it('keeps the documented fields we need and nothing else', () => {
    const call = parsePlivoRecord(record(1, NOW));
    expect(call).toMatchObject({ direction: 'inbound', lineNumber: '918012345678', callerNumber: '919812345678', durationSeconds: 30, hangupCode: 4000, hangupSource: 'customer' });
    expect(Object.keys(call!).sort()).toEqual(['answeredAt', 'callUuid', 'callerNumber', 'direction', 'durationSeconds', 'endedAt', 'hangupCode', 'hangupSource', 'initiatedAt', 'lineNumber']);
  });

  it('reads the times as UTC', () => {
    const call = parsePlivoRecord(record(1, NOW, { initiation_time: '2027-03-20 09:59:20', answer_time: '2027-03-20 09:59:30', end_time: '2027-03-20 10:00:00' }));
    expect(call?.endedAt.toISOString()).toBe('2027-03-20T10:00:00.000Z');
    expect(call?.answeredAt?.toISOString()).toBe('2027-03-20T09:59:30.000Z');
  });

  it.each([null, 'text', 7, [], {}, { call_uuid: 'x' }])('is null for %j', (value) => {
    expect(parsePlivoRecord(value)).toBeNull();
  });
});

describe('fetchRecordPage', () => {
  const query = { from: new Date(NOW - HOUR), to: new Date(NOW), offset: 40 };

  it('asks the constant host with our filters, signs in, and follows no redirect', async () => {
    const { fetcher, requests } = plivo([]);
    await fetchRecordPage(credentials, query, fetcher);
    const [{ url, init }] = requests;
    expect(url).toBe('https://api.plivo.com/v1/Account/MATESTTESTTESTTEST00/Zentrunk/Call/?end_time__gte=2027-03-20%2009%3A00%3A00&end_time__lte=2027-03-20%2010%3A00%3A00&limit=20&offset=40');
    expect(init.redirect).toBe('error');
    expect(init.method).toBe('GET');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString('base64')}`);
  });

  it('asks for the calls out to one number, and refuses a reply about any other call', async () => {
    const out = (change: object = {}) => record(1, NOW - MINUTE, { call_direction: 'outbound', from_number: LINE, to_number: CALLER, ...change });
    const ask = (objects: object[]) => { const { fetcher, requests } = plivo(objects as never); return fetchRecordPage(credentials, { ...query, offset: 0, dialledNumber: '919812345678' }, fetcher).then((page) => ({ page, url: requests[0].url })); };
    const { page, url } = await ask([out(), out({ to_number: '9109812345678' })]);
    expect(url).toContain('/Zentrunk/Call/?to_number=919812345678&call_direction=outbound&end_time__gte=');
    expect(page).toMatchObject({ ok: true, count: 2 });
    expect(JSON.stringify(page)).not.toContain('9812345678');
    for (const wrong of [{ to_number: '+919812345679' }, { to_number: null }, { call_direction: 'inbound' }]) expect((await ask([out(), out(wrong)])).page).toEqual({ ok: false, error: 'bad_reply' });
  });

  it('sends nothing when the account id could change the address', async () => {
    const fetcher = vi.fn();
    for (const authId of ['../../v1/Other', 'MA TEST', 'MATEST?x=1', 'MATEST/evil', 'x@evil.example.test', ''])
      expect(await fetchRecordPage({ ...credentials, authId }, query, fetcher as never)).toEqual({ ok: false, error: 'sign_in_failed' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([[401, 'sign_in_failed'], [403, 'sign_in_failed'], [429, 'too_many'], [500, 'unavailable'], [503, 'unavailable'], [404, 'unavailable'], [302, 'unavailable']])(
    'calls status %i %s', async (status, error) => {
      const fetcher = (async () => new Response(status === 302 ? null : 'secret detail', { status })) as unknown as typeof fetch;
      expect(await fetchRecordPage(credentials, query, fetcher)).toEqual({ ok: false, error });
    });

  it.each([
    ['a refused connection', new TypeError('fetch failed: connect ECONNREFUSED https://api.plivo.com/v1/Account/MATESTTESTTESTTEST00/')],
    ['a timeout', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['a redirect', new TypeError('unexpected redirect')],
  ])('calls %s unavailable and keeps the error text to itself', async (_name, failure) => {
    const fetcher = (async () => { throw failure; }) as unknown as typeof fetch;
    expect(await fetchRecordPage(credentials, query, fetcher)).toEqual({ ok: false, error: 'unavailable' });
    expect(logged).toEqual([]);
  });

  it('gives the request ten seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await fetchRecordPage(credentials, query, plivo([]).fetcher);
    expect(timeout).toHaveBeenCalledWith(10_000);
  });

  it.each([
    ['text that is not JSON', '<html>'], ['a list', '[]'], ['no meta', '{"objects":[]}'], ['no objects', '{"meta":{"total_count":0}}'],
    ['a count that is not a number', '{"meta":{"total_count":"3"},"objects":[]}'], ['a negative count', '{"meta":{"total_count":-1},"objects":[]}'],
    ['more objects than a page', JSON.stringify({ meta: { total_count: 21 }, objects: Array(21).fill({}) })],
  ])('calls %s a bad reply', async (_name, body) => {
    const fetcher = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    expect(await fetchRecordPage(credentials, query, fetcher)).toEqual({ ok: false, error: 'bad_reply' });
  });

  it('stops reading a reply larger than 256 KB', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(64 * 1024).fill(32)); } });
    const fetcher = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
    expect(await fetchRecordPage(credentials, query, fetcher)).toEqual({ ok: false, error: 'bad_reply' });
    expect(pulled).toBeLessThan(12);
  });

  it('counts and skips one bad record without losing the page', async () => {
    const objects = [record(1, NOW), { call_uuid: 'bad' }, record(2, NOW, { end_time: 'soon' }), record(3, NOW)];
    const fetcher = (async () => json({ meta: { total_count: 4 }, objects })) as unknown as typeof fetch;
    const page = await fetchRecordPage(credentials, query, fetcher);
    expect(page).toMatchObject({ ok: true, total: 4, count: 4, skipped: 2 });
    expect(page.ok && page.calls.map((c) => c.callUuid.slice(-1))).toEqual(['1', '3']);
  });
});

describe('readPlivoRecords', () => {
  it('reads from read_to minus 30 minutes to now and moves read_to to five minutes ago', async () => {
    const { fetcher, requests } = plivo([record(1, NOW - 33 * MINUTE), record(2, NOW - 29 * MINUTE), record(3, NOW - MINUTE)]);
    const { deps, stored, advanced } = reader({ fetcher });
    const run = await readPlivoRecords(deps);
    expect(run).toMatchObject({ error: null, finished: true, deep: false, requests: 1, stored: 2, skipped: 0 });
    expect(requests[0]).toMatchObject({ from: NOW - 32 * MINUTE, to: NOW, offset: 0 });
    expect(stored.map((c) => c.callUuid.slice(-1))).toEqual(['2', '3']);
    expect(advanced).toEqual([COMPLETE]);
    expect(run.readTo).toEqual(COMPLETE);
  });

  it('starts 24 hours back on the first run ever', async () => {
    const { fetcher, requests } = plivo([]);
    const run = await readPlivoRecords(reader({ fetcher, state: { readTo: null, deepAt: null, deepTo: null } }).deps);
    expect(requests).toHaveLength(1);
    expect(requests[0].from).toBe(NOW - 24 * HOUR);
    expect(run).toMatchObject({ deep: true, finished: true });
  });

  it('looks back 24 hours once an hour, and not in between', async () => {
    const due = plivo([]), early = plivo([]);
    const state = (deepAgoMs: number) => ({ readTo: new Date(NOW - 2 * MINUTE), deepAt: new Date(NOW - deepAgoMs), deepTo: null });
    expect((await readPlivoRecords(reader({ fetcher: due.fetcher, state: state(HOUR) }).deps)).deep).toBe(true);
    // The new records first, then the rest of the 24 hours.
    expect(due.requests.map((r) => [r.from, r.to])).toEqual([[NOW - 32 * MINUTE, NOW], [NOW - 24 * HOUR, NOW - 32 * MINUTE]]);
    expect((await readPlivoRecords(reader({ fetcher: early.fetcher, state: state(HOUR - 1000) }).deps)).deep).toBe(false);
    expect(early.requests.map((r) => r.from)).toEqual([NOW - 32 * MINUTE]);
  });

  it('never looks back more than 30 days, however old read_to is', async () => {
    const { fetcher, requests } = plivo([]);
    await readPlivoRecords(reader({ fetcher, state: { readTo: new Date(NOW - 90 * 24 * HOUR), deepAt: new Date(NOW), deepTo: null } }).deps);
    expect(requests[0].from).toBe(NOW - 30 * 24 * HOUR);
  });

  it('reads every page of a slice before read_to moves', async () => {
    const records = Array.from({ length: 45 }, (_, n) => record(n, NOW - 20 * MINUTE + n * 1000));
    const { fetcher, requests } = plivo(records);
    const { deps, stored, advanced } = reader({ fetcher });
    const run = await readPlivoRecords(deps);
    expect(requests.map((r) => r.offset)).toEqual([0, 20, 40]);
    expect(stored).toHaveLength(45);
    expect(advanced).toEqual([COMPLETE]);
    expect(run).toMatchObject({ finished: true, requests: 3, stored: 45 });
  });

  it('halves a slice with more than 100 records, oldest first, and reads all of them', async () => {
    // 150 records, one a second, in the last 150 seconds of a 32-minute window.
    const records = Array.from({ length: 150 }, (_, n) => record(n, NOW - 150_000 + n * 1000));
    const { fetcher, requests } = plivo(records);
    const { deps, stored, advanced } = reader({ fetcher });
    const run = await readPlivoRecords(deps);
    expect(run).toMatchObject({ error: null, finished: true });
    expect(new Set(stored.map((c) => c.callUuid)).size).toBe(150);
    // The first request saw more than 100, so nothing of it was stored and the slice was cut in two.
    expect(requests[0]).toMatchObject({ from: NOW - 32 * MINUTE, to: NOW, offset: 0 });
    expect(requests[1]).toMatchObject({ from: NOW - 32 * MINUTE, to: NOW - 16 * MINUTE, offset: 0 });
    // read_to only ever moves forward, and ends five minutes ago.
    expect(advanced.map((d) => d.getTime())).toEqual([...advanced.map((d) => d.getTime())].sort((x, y) => x - y));
    expect(advanced.at(-1)).toEqual(COMPLETE);
  });

  it('reads a slice it can no longer halve to its end', async () => {
    const records = Array.from({ length: 130 }, (_, n) => record(n, NOW - 30_000));
    const { fetcher } = plivo(records);
    const { deps, stored } = reader({ fetcher });
    expect(await readPlivoRecords(deps)).toMatchObject({ finished: true, error: null });
    expect(new Set(stored.map((c) => c.callUuid)).size).toBe(130);
  });

  it('starts no new request after 20 seconds, and the next run goes on from read_to', async () => {
    const records = Array.from({ length: 150 }, (_, n) => record(n, NOW - 31 * MINUTE + n * 10_000));
    const first = plivo(records);
    let clock = NOW;
    // Every request takes six seconds.
    const slow = (async (input: string, init: RequestInit) => { clock += 6_000; return first.fetcher(input, init); }) as unknown as typeof fetch;
    const one = reader({ fetcher: slow, clock: () => clock });
    const run = await readPlivoRecords(one.deps);
    expect(RECORDS_RUN_BUDGET_MS).toBe(20_000);
    expect(run).toMatchObject({ finished: false, error: null, requests: 4 });
    expect(first.requests).toHaveLength(4);
    // Only slices read in full moved read_to.
    const readTo = one.advanced.at(-1) ?? null;
    expect(run.readTo).toEqual(readTo);
    expect(readTo === null || readTo.getTime() < NOW).toBe(true);

    // The next run, two minutes later and fast, reads the rest: nothing is lost between the two.
    const later = NOW + 2 * MINUTE, second = plivo(records);
    const two = reader({ fetcher: second.fetcher, clock: () => later, state: { readTo: readTo ?? new Date(NOW - 2 * MINUTE), deepAt: new Date(NOW), deepTo: null } });
    expect(await readPlivoRecords(two.deps)).toMatchObject({ finished: true, error: null });
    expect(new Set([...one.stored, ...two.stored].map((c) => c.callUuid)).size).toBe(150);
    expect(two.advanced.at(-1)).toEqual(new Date(later - 5 * MINUTE));
  });

  const slowCases: [string, number, number][] = [['on a running line', 7 * MINUTE, 0], ['after an hour without the reader', HOUR, 0], ['with records that appear five minutes late', 7 * MINUTE, 5 * MINUTE]];
  it.each(slowCases)(
    'moves read_to on although every answer is slow, and misses no call (%s)', async (_name, readAgo, delay) => {
      // Three calls a minute, nine seconds a request: the 30 minutes of overlap alone never fit in one run.
      const all = Array.from({ length: 420 }, (_, n) => record(n, NOW - 100 * MINUTE + n * 20_000));
      const state = { readTo: new Date(NOW - readAgo), deepAt: new Date(NOW), deepTo: null }, first = state.readTo.getTime();
      const slices = {}, seen = new Set<string>();
      let caughtUp = 0;
      for (let n = 0; n < 20; n += 1) {
        const started = NOW + n * 2 * MINUTE;
        let clock = started;
        const api = plivo(all.filter((r) => Date.parse(`${r.end_time.replace(' ', 'T')}Z`) + delay <= started));
        const fetcher = (async (input: string, init: RequestInit) => { clock += 9_000; return api.fetcher(input, init); }) as unknown as typeof fetch;
        const run = await readPlivoRecords(reader({
          fetcher, slices, state: { ...state }, clock: () => clock,
          store: async (calls) => { for (const call of calls) seen.add(call.callUuid); return calls.length; },
          // As advanceReadTo: never back.
          advance: async (to) => { if (to > state.readTo) state.readTo = to; },
        }).deps);
        expect(run.error).toBeNull();
        expect(run.requests).toBeLessThanOrEqual(3);
        if (state.readTo.getTime() === started - 5 * MINUTE) caughtUp += 1;
      }
      expect(caughtUp).toBeGreaterThan(3);
      // Nothing between the old and the new read_to was jumped over.
      const due = all.filter((r) => { const end = Date.parse(`${r.end_time.replace(' ', 'T')}Z`); return end > first && end <= state.readTo.getTime(); });
      expect(due.length).toBeGreaterThan(50);
      expect(due.filter((r) => !seen.has(r.call_uuid))).toEqual([]);
    });

  it('halves the slice the time ran out on, also in the look back, and forgets it when that part is read', async () => {
    const records = Array.from({ length: 90 }, (_, n) => record(n, NOW - 20 * HOUR + n * MINUTE));
    const state = { readTo: new Date(NOW - 2 * MINUTE), deepAt: null, deepTo: null }, slices: { window?: number; lookBack?: number } = {};
    let clock = NOW;
    const api = plivo(records);
    const slow = (async (input: string, init: RequestInit) => { clock += 9_000; return api.fetcher(input, init); }) as unknown as typeof fetch;
    expect(await readPlivoRecords(reader({ fetcher: slow, clock: () => clock, state, slices }).deps)).toMatchObject({ finished: false, error: null, readTo: COMPLETE });
    expect(slices).toEqual({ lookBack: (24 * HOUR - 32 * MINUTE) / 2 });
    expect(await readPlivoRecords(reader({ fetcher: api.fetcher, state, slices }).deps)).toMatchObject({ finished: true });
    expect(slices).toEqual({});
  });

  it('does not move read_to for a slice that failed half way, and reports the error word', async () => {
    const records = Array.from({ length: 45 }, (_, n) => record(n, NOW - 20 * MINUTE + n * 1000));
    const good = plivo(records);
    let n = 0;
    const failing = (async (input: string, init: RequestInit) => (++n === 2 ? new Response('down', { status: 502 }) : good.fetcher(input, init))) as unknown as typeof fetch;
    const { deps, stored, advanced } = reader({ fetcher: failing });
    expect(await readPlivoRecords(deps)).toMatchObject({ error: 'unavailable', finished: false, readTo: null, requests: 2 });
    expect(stored).toHaveLength(20);
    expect(advanced).toEqual([]);
  });

  it.each([[401, 'sign_in_failed'], [429, 'too_many'], [500, 'unavailable']])('stops at status %i with %s and stores nothing', async (status, error) => {
    const fetcher = (async () => new Response('', { status })) as unknown as typeof fetch;
    const { deps, stored, advanced } = reader({ fetcher });
    expect(await readPlivoRecords(deps)).toMatchObject({ error, finished: false, requests: 1 });
    expect(stored).toEqual([]);
    expect(advanced).toEqual([]);
  });

  it('never asks to move read_to back, also on a deep look that starts before it', async () => {
    const { fetcher } = plivo([record(1, NOW - 5 * HOUR)]);
    const { deps, stored, advanced, deepened } = reader({ fetcher, state: { readTo: new Date(NOW - 2 * MINUTE), deepAt: null, deepTo: null } });
    await readPlivoRecords(deps);
    expect(stored).toHaveLength(1);
    expect(advanced).toEqual([COMPLETE]);
    expect(deepened).toEqual([new Date(NOW - 32 * MINUTE)]);
  });

  it.each([['on a running line', 2 * MINUTE], ['on the first run ever', null]])(
    'a look back that does not fit in 20 seconds never holds up new records, and ends in the end (%s)', async (_name, readAgo) => {
      // 1,200 calls in 24 hours, 400 ms a request; then a run every two minutes, with a call that ended a minute before each.
      const records = Array.from({ length: 1200 }, (_, n) => record(n, NOW - 24 * HOUR + n * 72_000));
      const state = { readTo: readAgo === null ? null : new Date(NOW - readAgo), deepAt: null as Date | null, deepTo: null as Date | null };
      const seen = new Set<string>(), unfinished: number[] = [];
      let freshRuns = 0;
      for (let n = 0; n < 12; n += 1) {
        const started = NOW + n * 2 * MINUTE;
        let clock = started;
        records.push(record(5000 + n, started - MINUTE));
        const api = plivo(records);
        const fetcher = (async (input: string, init: RequestInit) => { clock += 400; return api.fetcher(input, init); }) as unknown as typeof fetch;
        const run = await readPlivoRecords(reader({
          fetcher, state: { ...state }, clock: () => clock,
          store: async (calls) => { for (const call of calls) seen.add(call.callUuid); return calls.length; },
          advance: async (to) => { state.readTo = to; }, advanceDeep: async (to) => { state.deepTo = to; },
        }).deps);
        expect(run.error).toBeNull();
        if (!run.finished) unfinished.push(n);
        // As recordProviderCheck stores it.
        if (run.deep && run.finished) { state.deepAt = new Date(clock); state.deepTo = null; }
        if (state.readTo?.getTime() === started - 5 * MINUTE) freshRuns += 1;
      }
      expect(unfinished.length).toBeGreaterThan(0);
      expect(unfinished.length).toBeLessThan(6);
      expect(freshRuns).toBeGreaterThanOrEqual(readAgo === null ? 8 : 12);
      expect(state.deepAt).not.toBeNull();
      expect(seen.size).toBe(1212);
    });

  it('goes on with an unfinished look back where it stopped', async () => {
    const { fetcher, requests } = plivo([]);
    const deepTo = new Date(NOW - 7 * HOUR);
    const { deps } = reader({ fetcher, state: { readTo: new Date(NOW - 2 * MINUTE), deepAt: new Date(NOW - 10 * MINUTE), deepTo } });
    expect(await readPlivoRecords(deps)).toMatchObject({ deep: true, finished: true });
    expect(requests.map((r) => r.from)).toEqual([NOW - 32 * MINUTE, NOW - 7 * HOUR]);
  });

  it.each([
    ['another time format', { initiation_time: '2027-03-20T15:29:00+05:30', end_time: undefined }], ['a renamed field', { call_uuid: undefined, uuid: 'x' }],
  ])('calls records that all changed their form a bad reply and does not move read_to (%s)', async (_name, change) => {
    const changed = [1, 2, 3].map((n) => ({ ...record(n, NOW - MINUTE), ...change }));
    const fetcher = (async () => json({ meta: { total_count: 3 }, objects: changed })) as unknown as typeof fetch;
    const { deps, stored, advanced, deepened } = reader({ fetcher, state: { readTo: new Date(NOW - 2 * MINUTE), deepAt: null, deepTo: null } });
    expect(await readPlivoRecords(deps)).toMatchObject({ error: 'bad_reply', finished: false, requests: 1, stored: 0, skipped: 3, readTo: null });
    expect([stored, advanced, deepened]).toEqual([[], [], []]);
  });

  it('calls a count without records a bad reply', async () => {
    const fetcher = (async () => json({ meta: { total_count: 3 }, objects: [] })) as unknown as typeof fetch;
    const { deps, advanced } = reader({ fetcher });
    expect(await readPlivoRecords(deps)).toMatchObject({ error: 'bad_reply', finished: false });
    expect(advanced).toEqual([]);
  });

  it('an odd record alone in the look back is skipped: it would be an error for a day', async () => {
    const { fetcher } = plivo([record(1, NOW - 5 * HOUR, { call_uuid: 'bad id!' })]);
    const { deps, advanced } = reader({ fetcher, state: { readTo: new Date(NOW - 2 * MINUTE), deepAt: null, deepTo: null } });
    expect(await readPlivoRecords(deps)).toMatchObject({ error: null, finished: true, skipped: 1 });
    expect(advanced).toEqual([COMPLETE]);
  });

  it('stops paging when the pages shifted under it', async () => {
    let n = 0;
    const fetcher = (async () => (++n === 1
      ? json({ meta: { total_count: 60 }, objects: Array.from({ length: 20 }, (_, i) => record(i, NOW - MINUTE)) })
      : json({ meta: { total_count: 20 }, objects: [] }))) as unknown as typeof fetch;
    const { deps, advanced } = reader({ fetcher });
    expect(await readPlivoRecords(deps)).toMatchObject({ finished: true, requests: 2, stored: 20 });
    expect(advanced).toHaveLength(1);
  });

  it('checks the lease before every request', async () => {
    const assertLease = vi.fn();
    const { fetcher } = plivo(Array.from({ length: 45 }, (_, n) => record(n, NOW - MINUTE)));
    await readPlivoRecords(reader({ fetcher, assertLease }).deps);
    expect(assertLease).toHaveBeenCalledTimes(3);
  });

  it('counts a bad record and goes on', async () => {
    const { fetcher } = plivo([record(1, NOW - MINUTE), record(2, NOW - MINUTE, { call_uuid: 'bad id!' }), record(3, NOW - MINUTE)]);
    const { deps, stored } = reader({ fetcher });
    expect(await readPlivoRecords(deps)).toMatchObject({ finished: true, stored: 2, skipped: 1 });
    expect(stored).toHaveLength(2);
  });

  it('logs no number, call id, account id, token or address, on any path', async () => {
    const records = [record(1, NOW - MINUTE), record(2, NOW - MINUTE, { call_uuid: 'bad id!' })];
    await readPlivoRecords(reader({ fetcher: plivo(records).fetcher }).deps);
    await readPlivoRecords(reader({ fetcher: (async () => new Response(`denied for ${credentials.authId}`, { status: 401 })) as unknown as typeof fetch }).deps);
    await readPlivoRecords(reader({ fetcher: (async () => { throw new Error(`https://api.plivo.com/v1/Account/${credentials.authId}/ ${CALLER}`); }) as unknown as typeof fetch }).deps);
    const all = logged.join('\n');
    for (const secret of [credentials.authId, credentials.authToken, '9812345678', '8012345678', '00000000-0000-4000-8000', 'api.plivo.com', 'bad id'])
      expect(all).not.toContain(secret);
  });
});
