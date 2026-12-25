/**
 * Reader of Plivo's call records of SIP trunk calls: the voice.provider_records job (ca1-d, design 3.4). Server only,
 * worker only.
 *
 * A trunk call has no documented status webhook, so this is the proof a phone call was real. We open an encrypted
 * connection to a constant host and sign in with our own credentials: what comes back is Plivo's word, whoever holds the
 * voice service secret.
 *
 *   GET https://api.plivo.com/v1/Account/{auth_id}/Zentrunk/Call/?end_time__gte=..&end_time__lte=..&limit=20&offset=..
 *
 * The window runs from read_to minus 30 minutes to now, never more than 30 days back; the first run ever starts 24 hours
 * back. It is read in slices, oldest first. A slice with more than 100 records is halved. read_to moves to the end of
 * every slice that was read in full, at most to five minutes before the run (a record may appear that late), and never back, so a run that stops (after 20 s it starts no new request, because
 * the timers lane has one slot) goes on there next time. A slice the time ran out on is halved in the next run, which then
 * starts at read_to: slow answers would else end every run inside the overlap, before read_to. Pages can shift when a record arrives between two of them; the
 * overlap covers that.
 *
 * Once an hour a look back over 24 hours finds records that came late. It uses only the time the window above left over
 * and keeps its own place (deep_to), so a look back that does not fit in one run goes on in the next, and never holds up
 * the new records.
 *
 * An error of Plivo is stored as one word in voice_provider_checks and the job ends normally: the next slot is the
 * retry. One bad record among good ones is counted and skipped. When not one record of a slice of the window can be
 * used, Plivo has changed their form: that is 'bad_reply' and read_to stays, else every call after it would read "not
 * confirmed" while the check says all is well. Logged: the error word and counts. Never the address (it holds the account
 * id), a number, a call id, a body or the token.
 */
import { advanceDeepTo, advanceReadTo, providerCheckState, recordProviderCheck, type ProviderCheckError, type ProviderCheckState } from '@/lib/voice/provider-check';
import { isStaging } from '@/lib/runtime/app-env';
import { RECORD_DELAY_SECONDS } from '@/lib/voice/confirmation';
import { endedCall, persistProviderReceipts, type ProviderEndedCall } from '@/lib/voice/provider-receipts';

export const PLIVO_API_ORIGIN = 'https://api.plivo.com';
/** Plivo's maximum. */
export const RECORDS_PAGE_SIZE = 20;
/** A slice with more records than this is halved. */
export const RECORDS_SPLIT_OVER = 100;
/** No new request after this long. */
export const RECORDS_RUN_BUDGET_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;
const BODY_CAP_BYTES = 256 * 1024;
const OVERLAP_MS = 30 * 60_000;
const LOOK_BACK_MS = 24 * 3_600_000;
const DEEP_EVERY_MS = 3_600_000;
/** Receipts are kept for 30 days (data-retention.ts), so a longer look back would make a finished receipt again. */
const MAX_BACK_MS = 30 * 24 * 3_600_000;
/** A slice is not halved below this; it is read to its end instead. */
const MIN_SLICE_MS = 60_000;

export interface PlivoCredentials { authId: string; authToken: string }

/** Both names set, or null: no credentials means the reader is off. Always off on staging (APP_ENV): Plivo has no test keys. */
export function plivoCredentials(env: Record<string, string | undefined> = process.env): PlivoCredentials | null {
  if (isStaging(env)) return null;
  const authId = env.PLIVO_AUTH_ID?.trim(), authToken = env.PLIVO_AUTH_TOKEN?.trim();
  return authId && authToken ? { authId, authToken } : null;
}

/** One record of the list. Null when it is not a usable ended call. */
export function parsePlivoRecord(raw: unknown): ProviderEndedCall | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return endedCall({
    callUuid: r.call_uuid, direction: r.call_direction, from: r.from_number, to: r.to_number, initiated: r.initiation_time,
    answered: r.answer_time, ended: r.end_time, duration: r.call_duration, hangupCode: r.hangup_cause_code, hangupSource: r.hangup_source,
  });
}

export interface RecordPage { total: number; count: number; calls: ProviderEndedCall[]; skipped: number }
type PageResult = ({ ok: true } & RecordPage) | { ok: false; error: ProviderCheckError };

const pad = (n: number) => String(n).padStart(2, '0');
/** Plivo's filter form, UTC. */
export function plivoFilterTime(at: Date): string {
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}`;
}

/** The body as text, or null when it is larger than the cap. */
async function boundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > BODY_CAP_BYTES) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One page of the calls that ended in [from, to]. Never throws; nothing of the reply but the word leaves this function on an error. */
export async function fetchRecordPage(credentials: PlivoCredentials, query: { from: Date; to: Date; offset: number },
  fetcher: typeof fetch = fetch): Promise<PageResult> {
  // The id becomes a part of the path, so its form is checked first: the request can only go where it is meant to.
  if (!/^[A-Za-z0-9]{8,40}$/.test(credentials.authId)) return { ok: false, error: 'sign_in_failed' };
  const filters = `end_time__gte=${encodeURIComponent(plivoFilterTime(query.from))}&end_time__lte=${encodeURIComponent(plivoFilterTime(query.to))}`;
  const url = `${PLIVO_API_ORIGIN}/v1/Account/${credentials.authId}/Zentrunk/Call/?${filters}&limit=${RECORDS_PAGE_SIZE}&offset=${query.offset}`;
  let status: number, body: string | null;
  try {
    const response = await fetcher(url, {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { accept: 'application/json', authorization: `Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString('base64')}` },
    });
    status = response.status;
    if (status !== 200) await response.body?.cancel().catch(() => undefined);
    body = status === 200 ? await boundedText(response) : '';
  } catch {
    // A refused connection, a timeout, a redirect. The error text can hold the address, so it is dropped.
    return { ok: false, error: 'unavailable' };
  }
  if (status === 401 || status === 403) return { ok: false, error: 'sign_in_failed' };
  if (status === 429) return { ok: false, error: 'too_many' };
  if (status !== 200) return { ok: false, error: 'unavailable' };
  if (body === null) return { ok: false, error: 'bad_reply' };
  let reply: unknown;
  try { reply = JSON.parse(body); } catch { return { ok: false, error: 'bad_reply' }; }
  const root = reply && typeof reply === 'object' && !Array.isArray(reply) ? reply as { meta?: unknown; objects?: unknown } : null;
  const meta = root?.meta && typeof root.meta === 'object' ? root.meta as { total_count?: unknown } : null;
  const total = meta?.total_count, objects = root?.objects;
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 0 || !Array.isArray(objects) || objects.length > RECORDS_PAGE_SIZE)
    return { ok: false, error: 'bad_reply' };
  const calls: ProviderEndedCall[] = [];
  for (const object of objects) {
    const call = parsePlivoRecord(object);
    if (call) calls.push(call);
  }
  return { ok: true, total, count: objects.length, calls, skipped: objects.length - calls.length };
}

/** The slice length (ms) to go on with in the next run. Set when a run ran out of time, removed when its part was read to the end. */
export interface SlowSlices { window?: number; lookBack?: number }

export interface RecordsReaderDeps {
  credentials: PlivoCredentials;
  /** Where the last runs stopped. */
  state: ProviderCheckState;
  /** Stores one page, receipts and jobs in one transaction. Returns how many were new. */
  store: (calls: ProviderEndedCall[]) => Promise<number>;
  /** Records up to this time are now complete. */
  advance: (to: Date) => Promise<void>;
  /** The look back has come this far. */
  advanceDeep: (to: Date) => Promise<void>;
  fetcher?: typeof fetch;
  clock?: () => number;
  assertLease?: () => void;
  /** Kept from run to run by the caller; changed here. */
  slices?: SlowSlices;
}

export interface RecordsRun {
  error: ProviderCheckError | null;
  /** Everything due was read, a due look back included. False after an error or when the time ran out. */
  finished: boolean;
  /** The look back over 24 hours was due in this run. */
  deep: boolean;
  requests: number;
  stored: number;
  skipped: number;
  /** How far the records are complete after this run: the end of its last full slice, or five minutes before its start. */
  readTo: Date | null;
}

const second = (ms: number) => Math.floor(ms / 1000) * 1000;

/** One run of the reader, without a database of its own. */
export async function readPlivoRecords(deps: RecordsReaderDeps): Promise<RecordsRun> {
  const clock = deps.clock ?? Date.now, startedMs = clock(), end = second(startedMs);
  const { readTo, deepAt, deepTo } = deps.state, slices = deps.slices ?? {};
  const from = second(Math.max(end - MAX_BACK_MS, readTo ? readTo.getTime() - OVERLAP_MS : end - LOOK_BACK_MS));
  // A place that was kept means an unfinished look back.
  const deep = !deepAt || deepTo !== null || startedMs - deepAt.getTime() >= DEEP_EVERY_MS;
  const run: RecordsRun = { error: null, finished: false, deep, requests: 0, stored: 0, skipped: 0, readTo: null };

  /** Reads the calls that ended in [cursor, until], oldest first. False after an error or when the time is up. */
  const read = async (cursor: number, until: number, fresh: boolean): Promise<boolean> => {
    /** Null when the time is up or after an error. */
    const page = async (to: number, offset: number): Promise<RecordPage | null> => {
      if (clock() - startedMs >= RECORDS_RUN_BUDGET_MS) return null;
      deps.assertLease?.();
      run.requests += 1;
      const found = await fetchRecordPage(deps.credentials, { from: new Date(cursor), to: new Date(to), offset }, deps.fetcher);
      if (found.ok) return found;
      run.error = found.error;
      return null;
    };
    const part = fresh ? 'window' : 'lookBack';
    let span = slices[part] ?? until - cursor;
    while (cursor < until) {
      const to = Math.min(until, cursor + span);
      const first = await page(to, 0);
      if (!first) {
        if (!run.error) slices[part] = to - cursor;
        return false;
      }
      if (first.total > 0 && first.count === 0) { run.error = 'bad_reply'; return false; }
      if (first.total > RECORDS_SPLIT_OVER && to - cursor > MIN_SLICE_MS) {
        span = Math.max(MIN_SLICE_MS, second((to - cursor) / 2));
        continue;
      }
      let usable = 0;
      const keep = async (found: RecordPage) => {
        usable += found.calls.length;
        run.skipped += found.skipped;
        run.stored += await deps.store(found.calls);
      };
      await keep(first);
      let total = first.total;
      for (let offset = RECORDS_PAGE_SIZE; offset < total; offset += RECORDS_PAGE_SIZE) {
        const next = await page(to, offset);
        if (!next) {
          // ponytail: a single minute with more calls than 20 s can page through still stops here; keep the page if that ever happens.
          if (!run.error) slices[part] = Math.max(MIN_SLICE_MS, second((to - cursor) / 2));
          return false;
        }
        // Fewer records than a moment ago: the pages shifted, and the overlap of the next run reads what moved.
        if (next.count === 0) break;
        await keep(next);
        total = next.total;
      }
      // Judged on the window only: there, the next good call beside a single odd record lets the reader go on, while an
      // odd record alone in the look back would be an error for a day.
      if (fresh && first.count > 0 && usable === 0) { run.error = 'bad_reply'; return false; }
      if (fresh) {
        // A run that starts at read_to must still find the calls whose record had not appeared yet.
        run.readTo = new Date(Math.min(to, end - RECORD_DELAY_SECONDS * 1000));
        await deps.advance(run.readTo);
      } else await deps.advanceDeep(new Date(to));
      cursor = to;
      span *= 2;
    }
    delete slices[part];
    return true;
  };

  // After a run without enough time the overlap is left to the look back, so that read_to moves in this one.
  const start = slices.window && readTo ? Math.max(from, second(readTo.getTime())) : from;
  if (!(await read(start, end, true))) return run;
  // The window itself reaches back 24 hours on the first run and after an outage; nothing is left to look back at then.
  if (deep && !(await read(second(Math.max(end - LOOK_BACK_MS, deepTo?.getTime() ?? 0)), from, false))) return run;
  return { ...run, finished: true };
}

/** Only in memory: a restarted worker finds the length again within a few runs. */
const slowSlices: SlowSlices = {};

/**
 * The voice.provider_records job. Null without credentials. An error of Plivo is stored and returned, not thrown; an
 * error of our own database is thrown, and the next slot reads the same slice again.
 */
export async function runProviderRecords(assertLease: () => void = () => {}): Promise<RecordsRun | null> {
  const credentials = plivoCredentials();
  if (!credentials) return null;
  assertLease();
  const state = await providerCheckState();
  const run = await readPlivoRecords({
    credentials, state, assertLease, slices: slowSlices, advance: advanceReadTo, advanceDeep: advanceDeepTo,
    store: (calls) => persistProviderReceipts('record', calls),
  });
  await recordProviderCheck({ error: run.error, deep: run.deep && run.finished });
  if (run.error) console.warn(`[voice records] ${run.error} after ${run.requests} requests`);
  else if (run.skipped) console.warn(`[voice records] ${run.skipped} records skipped`);
  return run;
}
