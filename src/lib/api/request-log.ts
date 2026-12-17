// ============================================================
// The public API request log (v1.3-o, API_LOGS_ENABLED).
//
// withApiLog wraps every /api/v1 handler: the response gets an X-Request-Id and, when the key is
// known, one api_request_log row is written in the background. The call never waits for that write
// and never fails because of it. A row holds the method, the route template (never the real path),
// the status, the duration and the key: no body, query string, IP, phone number or token. A call
// with an unknown key has no workspace, so it gets the header but no row. Of a key's 429 answers only
// the first in a minute gets a row, so a client retrying in a loop cannot fill the table.
// ============================================================

import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';
import { API_LOG_PAGE, apiLogsEnabled, MAX_PENDING_LOG_WRITES, RATE_LIMITED_LOG_MS } from '@/lib/api/logs-config';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';

interface ApiCaller { keyId: string; accountId: string }

const callers = new WeakMap<Request, ApiCaller>();
const pending = new Set<Promise<void>>();
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const DROP_NOTICE_MS = 60_000;
/** When each key's last 429 was logged; holds only the keys limited within RATE_LIMITED_LOG_MS. */
const limitedAt = new Map<string, number>();
let dropped = 0;
let lastDropNotice = Number.NEGATIVE_INFINITY;

/** Called by requireApiKey once the key is known, so a later 402, 403 or 429 is logged with it too. */
export function noteApiCaller(request: Request, caller: ApiCaller): void {
  callers.set(request, caller);
}

/** Wraps a /api/v1 handler. `route` is its static template, e.g. `/api/v1/contacts/:id`. */
export function withApiLog<A extends unknown[]>(
  route: string,
  handler: (request: Request, ...rest: A) => Promise<Response>
): (request: Request, ...rest: A) => Promise<Response> {
  return async (request, ...rest) => {
    if (!apiLogsEnabled()) return handler(request, ...rest);
    // Always ours: a caller's own X-Request-Id is never read.
    const id = randomUUID();
    const started = performance.now();
    let response: Response;
    try {
      response = await handler(request, ...rest);
    } catch (error) {
      record(id, route, request, 500, started);
      throw error;
    }
    record(id, route, request, response.status, started);
    try {
      response.headers.set('X-Request-Id', id);
      return response;
    } catch {
      // Immutable headers (a passed-through fetch response).
      const copy = new Response(response.body, response);
      copy.headers.set('X-Request-Id', id);
      return copy;
    }
  };
}

function record(id: string, route: string, request: Request, status: number, started: number): void {
  const caller = callers.get(request);
  const method = request.method.toUpperCase();
  if (!caller || !METHODS.has(method)) return;
  const now = Date.now();
  if (status === 429 && now - (limitedAt.get(caller.keyId) ?? Number.NEGATIVE_INFINITY) < RATE_LIMITED_LOG_MS) return;
  if (pending.size >= MAX_PENDING_LOG_WRITES) {
    dropped += 1;
    if (now - lastDropNotice >= DROP_NOTICE_MS) {
      lastDropNotice = now;
      console.warn('[api-log] writes dropped', { dropped });
      dropped = 0;
    }
    return;
  }
  if (status === 429) {
    for (const [key, at] of limitedAt) if (now - at >= RATE_LIMITED_LOG_MS) limitedAt.delete(key);
    limitedAt.set(caller.keyId, now);
  }
  const duration = Math.max(0, Math.round(performance.now() - started));
  const write = writeRow({ id, route, method, status: Math.min(599, Math.max(100, status)), duration, ...caller })
    .catch((error: unknown) => {
      const code = (error as { code?: unknown } | null)?.code;
      console.error('[api-log] write failed', { code: typeof code === 'string' ? code.slice(0, 16) : null });
    })
    .finally(() => { pending.delete(write); });
  pending.add(write);
}

async function writeRow(row: ApiCaller & { id: string; route: string; method: string; status: number; duration: number }): Promise<void> {
  await withTenant({ accountId: row.accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    INSERT INTO api_request_log(id,account_id,api_key_id,method,route,status,duration_ms)
    VALUES(${row.id}::uuid,${row.accountId}::uuid,${row.keyId}::uuid,${row.method},${row.route},${row.status}::smallint,${row.duration}::int)`,
  getWorkerPrisma());
}

/** Waits for the writes in flight (tests). */
export async function flushApiRequestLog(): Promise<void> {
  await Promise.allSettled([...pending]);
}

export interface ApiRequestLogEntry {
  /** Also the X-Request-Id the caller received. */
  id: string;
  key_id: string;
  /** Null once the key is deleted. */
  key_name: string | null;
  method: string;
  route: string;
  status: number;
  duration_ms: number;
  created_at: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** PostgreSQL's own text in UTC, with its microseconds (a JS Date would drop them and repeat rows). */
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;

/** The last row of the previous page, or null for a missing or malformed cursor (the first page). */
function readCursor(cursor: string | null | undefined): { at: string; id: string } | null {
  if (!cursor || cursor.length > 200) return null;
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  return STAMP.test(at) && !Number.isNaN(Date.parse(`${at.replace(' ', 'T')}Z`)) && UUID.test(id ?? '') ? { at, id } : null;
}

/** The workspace's API calls, newest first. RLS lets only admins and owners read them. */
export async function listApiRequestLog(
  tenant: TenantContext,
  filters: { keyId?: string | null; errorsOnly?: boolean; cursor?: string | null } = {}
): Promise<{ entries: ApiRequestLogEntry[]; next_cursor: string | null }> {
  const after = readCursor(filters.cursor);
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<(Omit<ApiRequestLogEntry, 'created_at'> & { created_at: Date; stamp: string })[]>`
    SELECT l.id::text AS id, l.api_key_id::text AS key_id, k.name AS key_name, l.method, l.route, l.status::int AS status,
      l.duration_ms, l.created_at, (l.created_at AT TIME ZONE 'UTC')::text AS stamp
    FROM api_request_log l LEFT JOIN api_keys k ON k.account_id=l.account_id AND k.id=l.api_key_id
    WHERE l.account_id=${tenant.accountId}::uuid
      ${filters.keyId ? Prisma.sql`AND l.api_key_id=${filters.keyId}::uuid` : Prisma.empty}
      ${filters.errorsOnly ? Prisma.sql`AND l.status >= 400` : Prisma.empty}
      ${after ? Prisma.sql`AND (l.created_at, l.id) < (${after.at}::timestamp AT TIME ZONE 'UTC', ${after.id}::uuid)` : Prisma.empty}
    ORDER BY l.created_at DESC, l.id DESC LIMIT ${API_LOG_PAGE + 1}`);
  const page = rows.slice(0, API_LOG_PAGE);
  const last = page.at(-1);
  return {
    entries: page.map((row) => ({ id: row.id, key_id: row.key_id, key_name: row.key_name, method: row.method, route: row.route,
      status: row.status, duration_ms: row.duration_ms, created_at: row.created_at.toISOString() })),
    next_cursor: rows.length > API_LOG_PAGE && last ? Buffer.from(`${last.stamp}|${last.id}`).toString('base64url') : null,
  };
}
