// The only way a CRM is called (v2.1-d): https to a host the adapter names, through safeFetch (no redirects, no private addresses, the job
// lease respected). Nothing here logs an address, a body or a header.
import { SAFE_FETCH_MAX_BYTES, safeFetch } from '@/lib/webhooks/safe-fetch';
import { CrmError, type CrmAdapter } from './types';

export const CRM_TIMEOUT_MS = 10_000;
export interface CrmAnswer { status: number; body: string }

export function crmUrlAllowed(adapter: Pick<CrmAdapter, 'hostAllowed'>, raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  // URL drops the default port, so any port left here is another one.
  return url.protocol === 'https:' && !url.username && !url.password && url.port === '' && adapter.hostAllowed(url.hostname);
}

export async function crmFetch(adapter: Pick<CrmAdapter, 'hostAllowed'>, url: string,
  init: { method: 'GET' | 'POST' | 'PATCH' | 'PUT'; headers?: Record<string, string>; body?: string }, maxBytes = SAFE_FETCH_MAX_BYTES): Promise<CrmAnswer> {
  if (!crmUrlAllowed(adapter, url)) throw new CrmError('blocked', 'blocked');
  const headers: Record<string, string> = { Accept: 'application/json', ...init.headers };
  if (init.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(init.body));
  const result = await safeFetch(url, { method: init.method, headers, body: init.body }, { timeoutMs: CRM_TIMEOUT_MS, maxBytes });
  if (result.ok) return { status: result.status, body: result.body };
  if (result.error === 'blocked' || result.error === 'invalid_url') throw new CrmError('blocked', 'blocked');
  throw new CrmError('unavailable', result.error === 'too_large' ? 'bad_answer' : 'unreachable');
}

export function parseObject(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
