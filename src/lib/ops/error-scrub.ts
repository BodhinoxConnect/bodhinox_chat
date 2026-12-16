import { createHash } from 'node:crypto';

/**
 * Error report scrubbing (v1.1-b). Pure: no SDK import, no I/O.
 *
 * An error report carries an error's class name, a stack of file/function/line/column frames and a
 * small set of allowlisted tags. The free-text message is dropped ('[redacted]') unless the error
 * class builds its message from constants only (SAFE_MESSAGE_ERRORS), and even then it is scrubbed.
 * The stack's message line is never read. No customer content, tokens, headers, cookies, query
 * strings, phone numbers, SQL or parameters leave the process.
 *
 * allowlistEvent is the second layer, run on every event just before it is sent (beforeSend): whatever the event holds, only
 * the allowlisted keys are copied into a new object.
 */
export type AllowedTag =
  | 'source' | 'route' | 'route_type' | 'method' | 'job_type' | 'final' | 'account'
  | 'error_code' | 'auth_code' | 'boundary' | 'build' | 'digest' | 'origin';

export interface ErrorFrame { file: string; fn?: string; line?: number; col?: number; inApp: boolean }
export interface ErrorReport {
  name: string;
  message: string;
  frames: ErrorFrame[];
  level: 'error' | 'fatal';
  tags: Partial<Record<AllowedTag, string>>;
}
export interface ErrorContext {
  source: 'web' | 'worker' | 'client';
  route?: string | null;
  routeType?: string | null;
  method?: string | null;
  jobType?: string | null;
  accountId?: string | null;
  final?: boolean;
  origin?: string | null;
  boundary?: 'page' | 'global' | null;
  build?: string | null;
  digest?: string | null;
  level?: 'error' | 'fatal';
}

export const REDACTED = '[redacted]';
const MAX_TEXT = 200;
const MAX_FRAMES = 40;
const MAX_TAG = 100;

/**
 * Error classes whose messages are built from constants or step names only. AuthError is not one:
 * callers pass free text (product names, CSV headers); only its code is kept (the auth_code tag).
 */
export const SAFE_MESSAGE_ERRORS: readonly string[] = ['UncertainDispatchError', 'LaneBusyError', 'RetentionStepsFailedError'];

export const ALLOWED_TAGS: Readonly<Record<AllowedTag, RegExp>> = {
  source: /^(web|worker|client)$/,
  route: /^\/[A-Za-z0-9_\-./:[\]()@]{0,99}$/,
  route_type: /^[a-z]{1,20}$/,
  method: /^[A-Z]{3,7}$/,
  job_type: /^[a-z0-9_.]{1,64}$/,
  final: /^(true|false)$/,
  account: /^[0-9a-f]{16}$/,
  error_code: /^[A-Z0-9_]{1,16}$/,
  auth_code: /^[a-z0-9_]{1,40}$/,
  boundary: /^(page|global)$/,
  build: /^[0-9a-f]{7,40}$/,
  digest: /^[A-Za-z0-9]{1,64}$/,
  origin: /^[A-Za-z]{1,40}$/,
};

const SCRUBBERS: RegExp[] = [
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/\S+/gi, // URLs (with query strings)
  /[^\s@]+@[^\s@]+\.[^\s@]+/g, // emails
  /\beyJ[\w-]*\.[\w-]+\.[\w-]*/g, // JWTs
  /\b[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, // JWT-like x.y.z
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // UUIDs
  /\bBearer\s+\S+/gi, // bearer tokens
  /[A-Za-z0-9+/_=-]{20,}/g, // hex / base64 runs
  /\+?\d(?:[\s().-]?\d){6,}/g, // phone numbers and long ids (7+ digits)
];

/** Replaces URLs, emails, tokens, UUIDs and long digit runs with [redacted]; at most 200 characters. */
export function scrubText(value: string): string {
  let text = typeof value === 'string' ? value : '';
  for (const pattern of SCRUBBERS) text = text.replace(pattern, REDACTED);
  return text.slice(0, MAX_TEXT);
}

export function safeName(name: unknown): string {
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
}

/** The same code candidates as src/lib/data/errors.ts, kept only when they look like a code. */
export function errorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const failure = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  const candidates = [failure.code, failure.meta?.code, failure.meta?.driverAdapterError?.cause?.originalCode];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^[A-Z0-9_]{1,16}$/.test(candidate)) return candidate;
  }
  return null;
}

const FRAME = /^at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;
/** A frame file must look like a path or module URL; anything else (free text) drops the frame. */
export const FRAME_FILE = /^(?:node:|file:\/\/|webpack-internal:\/\/\/|[A-Za-z]:[\\/]|\/|\.)[A-Za-z0-9_\-./\\:@()[\]+~%]{1,300}$/;
const FUNCTION_NAME = /^[\w$.<> [\]]{1,120}$/;

/**
 * V8 stack frames, newest first. Everything up to the end of the error's message (when the stack
 * holds it; the stack's header may carry the class name from before a rename) is cut off first,
 * then lines before the first "    at " line are never read. A frame whose file is not a
 * path is dropped, so free text shaped like a frame never leaves as a filename.
 */
export function parseV8Stack(stack: unknown, message?: string): ErrorFrame[] {
  if (typeof stack !== 'string') return [];
  const at = message ? stack.indexOf(message) : -1;
  const body = at >= 0 ? stack.slice(at + (message as string).length) : stack;
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.startsWith('    at '));
  if (start < 0) return [];
  const frames: ErrorFrame[] = [];
  for (const line of lines.slice(start)) {
    if (frames.length >= MAX_FRAMES) break;
    const match = FRAME.exec(line.trim());
    if (!match) continue;
    if (!FRAME_FILE.test(match[2])) continue;
    const file = match[2].replace(/^file:\/\//, '');
    const frame: ErrorFrame = { file, line: Number(match[3]), col: Number(match[4]), inApp: !file.includes('node_modules') };
    if (match[1] && FUNCTION_NAME.test(match[1])) frame.fn = match[1];
    frames.push(frame);
  }
  return frames;
}

/** sha256('error-report:' + account id), first 16 hex characters. */
export function hashAccountId(accountId: string): string {
  return createHash('sha256').update(`error-report:${accountId}`).digest('hex').slice(0, 16);
}

/** Only allowlisted tag keys whose values (clipped to 100 characters) match their pattern. */
export function allowedTags(tags: unknown): Partial<Record<AllowedTag, string>> {
  const result: Partial<Record<AllowedTag, string>> = {};
  if (!tags || typeof tags !== 'object') return result;
  for (const [key, raw] of Object.entries(tags as Record<string, unknown>)) {
    if (!Object.hasOwn(ALLOWED_TAGS, key) || (typeof raw !== 'string' && typeof raw !== 'boolean')) continue;
    const value = String(raw).slice(0, MAX_TAG);
    if (ALLOWED_TAGS[key as AllowedTag].test(value)) result[key as AllowedTag] = value;
  }
  return result;
}

export function buildErrorReport(error: unknown, context: ErrorContext): ErrorReport {
  const isError = error instanceof Error;
  const name = isError ? safeName(error.name) : 'NonError';
  const message = isError && SAFE_MESSAGE_ERRORS.includes(name) ? scrubText(error.message) : REDACTED;
  const authCode = isError && error.name === 'AuthError' ? (error as Error & { code?: unknown }).code : undefined;
  const tags = allowedTags({
    source: context.source,
    route: context.route ?? undefined,
    route_type: context.routeType ?? undefined,
    method: context.method ?? undefined,
    job_type: context.jobType ?? undefined,
    final: context.final === undefined ? undefined : String(context.final),
    account: context.accountId ? hashAccountId(context.accountId) : undefined,
    error_code: errorCode(error) ?? undefined,
    auth_code: typeof authCode === 'string' ? authCode : undefined,
    boundary: context.boundary ?? undefined,
    build: context.build ?? undefined,
    digest: context.digest ?? undefined,
    origin: context.origin ?? undefined,
  });
  return { name, message, frames: isError ? parseV8Stack(error.stack, error.message) : [], level: context.level ?? 'error', tags };
}

export interface SentryEventShape {
  event_id?: string;
  timestamp?: number;
  sdk?: { name: string; version: string };
  platform: 'node' | 'javascript';
  level: 'error' | 'fatal';
  release?: string;
  environment: string;
  exception: { values: { type: string; value: string; stacktrace: { frames: { filename: string; function?: string; lineno?: number; colno?: number; in_app: boolean }[] };
    mechanism: { type: 'generic'; handled: boolean } }[] };
  tags: Partial<Record<AllowedTag, string>>;
}

export function toSentryEvent(report: ErrorReport, env: { release?: string | null; environment: string }): SentryEventShape {
  const frames = report.frames.map((frame) => ({
    filename: frame.file,
    ...(frame.fn ? { function: frame.fn } : {}),
    ...(frame.line !== undefined ? { lineno: frame.line } : {}),
    ...(frame.col !== undefined ? { colno: frame.col } : {}),
    in_app: frame.inApp,
  })).reverse(); // Sentry wants the oldest frame first
  return {
    platform: report.tags.source === 'client' ? 'javascript' : 'node',
    level: report.level,
    ...(env.release ? { release: env.release } : {}),
    environment: env.environment,
    exception: { values: [{ type: report.name, value: report.message, stacktrace: { frames }, mechanism: { type: 'generic', handled: report.level !== 'fatal' } }] },
    tags: report.tags,
  };
}

const str = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value ? value.slice(0, max) : undefined);
const int = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined);

function allowFrame(frame: unknown) {
  const f = (frame ?? {}) as Record<string, unknown>;
  if (typeof f.filename !== 'string' || !FRAME_FILE.test(f.filename)) return null;
  const fn = typeof f.function === 'string' && FUNCTION_NAME.test(f.function) ? f.function : undefined;
  return {
    filename: f.filename,
    ...(fn ? { function: fn } : {}),
    ...(int(f.lineno) !== undefined ? { lineno: int(f.lineno) } : {}),
    ...(int(f.colno) !== undefined ? { colno: int(f.colno) } : {}),
    in_app: f.in_app === true,
  };
}

/**
 * beforeSend (second layer), run by the sink in error-report.ts. Returns a NEW event holding only event_id, timestamp,
 * platform, level, release, environment, exception (type, value, frames' filename / function /
 * lineno / colno / in_app), allowlisted tags and sdk {name, version}. Everything else (request,
 * user, contexts, extra, breadcrumbs, server_name, modules, message, frame vars and context lines)
 * is dropped.
 */
export function allowlistEvent<T extends object>(event: T): T {
  const e = event as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof e.event_id === 'string' && /^[0-9a-f]{32}$/.test(e.event_id)) out.event_id = e.event_id;
  if (typeof e.timestamp === 'number' && Number.isFinite(e.timestamp)) out.timestamp = e.timestamp;
  if (e.platform === 'node' || e.platform === 'javascript') out.platform = e.platform;
  if (e.level === 'error' || e.level === 'fatal' || e.level === 'warning') out.level = e.level;
  for (const key of ['release', 'environment'] as const) {
    const value = str(e[key], 200);
    if (value && /^[A-Za-z0-9_.:@+-]{1,200}$/.test(value)) out[key] = value;
  }
  const values = (e.exception as { values?: unknown } | undefined)?.values;
  if (Array.isArray(values)) {
    out.exception = {
      values: values.slice(0, 5).map((raw) => {
        const v = (raw ?? {}) as Record<string, unknown>;
        const frames = (v.stacktrace as { frames?: unknown } | undefined)?.frames;
        const mechanism = (v.mechanism ?? {}) as Record<string, unknown>;
        return {
          type: safeName(v.type),
          value: typeof v.value === 'string' ? scrubText(v.value) : REDACTED,
          ...(Array.isArray(frames) ? { stacktrace: { frames: frames.slice(-MAX_FRAMES).map(allowFrame).filter((frame) => frame !== null) } } : {}),
          mechanism: { type: 'generic', handled: mechanism.handled !== false },
        };
      }),
    };
  }
  out.tags = allowedTags(e.tags);
  const sdk = (e.sdk ?? {}) as Record<string, unknown>;
  const sdkName = str(sdk.name, 64);
  const sdkVersion = str(sdk.version, 32);
  if (sdkName && sdkVersion) out.sdk = { name: sdkName, version: sdkVersion };
  return out as T;
}
