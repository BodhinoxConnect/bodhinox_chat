import { createHash } from 'node:crypto';

/**
 * Slow-query tracking (v1.1-b). No Prisma import: src/lib/db/prisma.ts feeds statements in and
 * registers the flusher.
 *
 * A statement slower than SLOW_QUERY_MS is reduced to a literal-free shape (normalizeSql: strings,
 * numbers and $n placeholders become ?), logged (at most 30 lines a minute per process) and counted
 * per (role, shape) in memory. Every 60 s the counts go to ops_slow_queries through
 * crm_ops_record_slow_queries (one statement, at most 50 rows). Parameters are never read.
 */
export type SlowQueryRole = 'app' | 'auth' | 'worker' | 'platform';
export interface SlowQueryRow { fingerprint: string; db_role: SlowQueryRole; shape: string; hits: number; total_ms: number; max_ms: number }
export type SlowQueryFlusher = (rows: SlowQueryRow[]) => Promise<unknown>;

interface Aggregate { role: SlowQueryRole; shape: string; hits: number; totalMs: number; maxMs: number }
interface SlowQueryState {
  map: Map<string, Aggregate>;
  timer: ReturnType<typeof setInterval> | null;
  logWindowStart: number;
  logCount: number;
  lastFlushWarn: number;
  flusher: SlowQueryFlusher | null;
}

const DEFAULT_MS = 500;
const MAX_KEYS = 200;
const MAX_ROWS = 50;
const LOG_PER_MINUTE = 30;
const FLUSH_EVERY_MS = 60_000;
const FLUSH_WARN_EVERY_MS = 10 * 60_000;
export const SLOW_QUERY_WRITE_FUNCTION = 'crm_ops_record_slow_queries';

const store = globalThis as typeof globalThis & { bodhinoxSlowQueries?: SlowQueryState };
const state = (): SlowQueryState => (store.bodhinoxSlowQueries ??= {
  map: new Map(), timer: null, logWindowStart: 0, logCount: 0, lastFlushWarn: -Infinity, flusher: null,
});

/** SLOW_QUERY_MS: default 500, 0 = off, valid 50..600000, invalid = 500. Unset under NODE_ENV=test = 0. */
export function slowQueryThresholdMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SLOW_QUERY_MS?.trim();
  if (!raw) return env.NODE_ENV === 'test' ? 0 : DEFAULT_MS;
  if (!/^\d{1,6}$/.test(raw)) return DEFAULT_MS;
  const value = Number(raw);
  if (value === 0) return 0;
  return value >= 50 && value <= 600_000 ? value : DEFAULT_MS;
}

const TOKENS = new RegExp([
  String.raw`--[^\n]*`, // line comment
  String.raw`/\*[\s\S]*?\*/`, // block comment
  String.raw`\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$`, // dollar-quoted string
  String.raw`[Ee]'(?:[^'\\]|\\[\s\S]|'')*'`, // E'' string
  String.raw`'(?:[^']|'')*'`, // string
  String.raw`[Ee]?'[\s\S]*$`, // unterminated string: everything after it
  String.raw`"(?:[^"]|"")*"`, // quoted identifier (kept)
  String.raw`\$\d+`, // placeholder
  String.raw`\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b`, // number
].join('|'), 'g');

/** A literal-free statement shape: no comments, strings, numbers or placeholders. */
export function normalizeSql(sql: string): string {
  const text = typeof sql === 'string' ? sql : '';
  const replaced = text.replace(TOKENS, (token) => {
    if (token.startsWith('--') || token.startsWith('/*')) return ' ';
    if (token.startsWith('"')) return token;
    return '?';
  });
  const tuple = String.raw`\(\s*\?(?:\s*,\s*\?)*\s*\)`;
  return replaced
    .replace(/\bIN\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/gi, 'IN (?)')
    .replace(new RegExp(`(${tuple})(?:\\s*,\\s*${tuple})+`, 'g'), '$1, ...')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slowQueryFingerprint(role: string, normalized: string): string {
  return createHash('sha256').update(`${role}:${normalized}`).digest('hex').slice(0, 16);
}

function log(current: SlowQueryState, line: () => void): void {
  const now = Date.now();
  if (now - current.logWindowStart >= 60_000) { current.logWindowStart = now; current.logCount = 0; }
  current.logCount += 1;
  if (current.logCount <= LOG_PER_MINUTE) line();
  else if (current.logCount === LOG_PER_MINUTE + 1) console.warn('[db] slow query log suppressed');
}

export function recordSlowQuery(role: SlowQueryRole, sql: string, ms: number): void {
  if (typeof sql !== 'string' || sql.includes(SLOW_QUERY_WRITE_FUNCTION)) return;
  const current = state();
  const normalized = normalizeSql(sql) || '?';
  const fingerprint = slowQueryFingerprint(role, normalized);
  const shape = normalized.slice(0, 240);
  const duration = Math.max(0, Number.isFinite(ms) ? ms : 0);
  log(current, () => console.warn('[db] slow query', { role, ms: Math.round(duration), fingerprint, shape }));
  const entry = current.map.get(fingerprint);
  if (entry) {
    entry.hits += 1; entry.totalMs += duration; entry.maxMs = Math.max(entry.maxMs, duration);
  } else if (current.map.size < MAX_KEYS) {
    current.map.set(fingerprint, { role, shape, hits: 1, totalMs: duration, maxMs: duration });
  }
  if (!current.timer) {
    current.timer = setInterval(() => { void flushSlowQueries(); }, FLUSH_EVERY_MS);
    current.timer.unref?.();
  }
}

/** Sends the counts gathered since the last flush (at most 50 rows, slowest total first). Never throws. */
export async function flushSlowQueries(run?: SlowQueryFlusher): Promise<number> {
  const current = state();
  if (!current.map.size) return 0;
  const entries = [...current.map.entries()];
  current.map = new Map();
  const flusher = run ?? current.flusher;
  if (!flusher) return 0;
  const rows: SlowQueryRow[] = entries
    .sort((a, b) => b[1].totalMs - a[1].totalMs)
    .slice(0, MAX_ROWS)
    .map(([fingerprint, a]) => ({ fingerprint, db_role: a.role, shape: a.shape, hits: a.hits,
      total_ms: Math.round(a.totalMs), max_ms: Math.round(a.maxMs) }));
  try {
    await flusher(rows);
    return rows.length;
  } catch {
    const now = Date.now();
    if (now - current.lastFlushWarn >= FLUSH_WARN_EVERY_MS) {
      current.lastFlushWarn = now;
      console.warn('[db] slow query flush failed');
    }
    return 0;
  }
}

export function setSlowQueryFlusher(flusher: SlowQueryFlusher | null): void {
  state().flusher = flusher;
}

export function stopSlowQueryTimer(): void {
  const current = store.bodhinoxSlowQueries;
  if (current?.timer) { clearInterval(current.timer); current.timer = null; }
}

/** Tests only. */
export function resetSlowQueriesForTests(): void {
  stopSlowQueryTimer();
  delete store.bodhinoxSlowQueries;
}
