import { clientRouteTemplate } from './route-template';

/**
 * Browser render-error reports (v1.1-b). Browser-safe: no node imports, no SDK.
 *
 * Only when NEXT_PUBLIC_ERROR_TRACKING_ENABLED is exactly 'true' at build time; unset, nothing is
 * sent (as before). A report holds the error class name, the digest, the build, the route template
 * (never the raw path: public pages carry tokens in it) and stack frames from our own
 * /_next/static/ bundles (origin stripped). Never the message. At most 5 posts per page load, sent
 * first-party to POST /api/ops/client-error without cookies.
 */
const MAX_POSTS = 5;
const MAX_FRAMES = 30;
let posted = 0;

export interface ClientFrame { f: string; l: number; c: number; fn?: string }

const CHROME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const FIREFOX = /^\s*(?:(.*?)@)?(.+?):(\d+):(\d+)\s*$/;
const FILE = /^\/_next\/static\/[A-Za-z0-9_\-./~%[\]()@]{1,200}$/;
const FUNCTION_NAME = /^[A-Za-z0-9_$.<> [\]]{1,80}$/;

/** Frames from our own static bundles only (Chrome `at fn (url:l:c)`, Firefox/Safari `fn@url:l:c`). */
export function browserFrames(stack: unknown): ClientFrame[] {
  if (typeof stack !== 'string') return [];
  const frames: ClientFrame[] = [];
  for (const line of stack.split('\n')) {
    if (frames.length >= MAX_FRAMES) break;
    const match = CHROME.exec(line) ?? (line.includes('@') || !/^\s*at /.test(line) ? FIREFOX.exec(line) : null);
    if (!match) continue;
    let path: string;
    try { path = new URL(match[2], 'https://invalid.local').pathname; } catch { continue; }
    if (!FILE.test(path)) continue;
    const l = Number(match[3]);
    const c = Number(match[4]);
    if (!(l >= 0 && l <= 1e7 && c >= 0 && c <= 1e7)) continue;
    const frame: ClientFrame = { f: path, l, c };
    if (match[1] && FUNCTION_NAME.test(match[1])) frame.fn = match[1];
    frames.push(frame);
  }
  return frames;
}

const BUILD = /^[0-9a-f]{7,40}$/i.test(process.env.NEXT_PUBLIC_BUILD_SHA ?? '') ? (process.env.NEXT_PUBLIC_BUILD_SHA as string).toLowerCase() : null;

export function reportClientError(error: unknown, boundary: 'page' | 'global'): void {
  if (process.env.NEXT_PUBLIC_ERROR_TRACKING_ENABLED !== 'true') return;
  if (posted >= MAX_POSTS || typeof window === 'undefined' || typeof fetch !== 'function') return;
  try {
    const isError = error instanceof Error;
    const name = isError && /^[A-Z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error';
    const rawDigest = isError ? (error as Error & { digest?: unknown }).digest : undefined;
    const digest = typeof rawDigest === 'string' && /^[A-Za-z0-9]{1,64}$/.test(rawDigest) ? rawDigest : undefined;
    const frames = isError ? browserFrames(error.stack) : [];
    const body = {
      v: 1, boundary, name,
      ...(digest ? { digest } : {}),
      ...(BUILD ? { build: BUILD } : {}),
      route: clientRouteTemplate(window.location.pathname),
      ...(frames.length ? { frames } : {}),
    };
    posted += 1;
    void fetch('/api/ops/client-error', {
      method: 'POST', credentials: 'omit', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => undefined);
  } catch { /* reporting never breaks the error page */ }
}

/** Tests only. */
export function resetClientErrorReportsForTests(): void {
  posted = 0;
}
