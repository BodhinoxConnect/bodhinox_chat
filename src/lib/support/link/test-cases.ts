// A Quality Hub test case by id, from the support app (POST <SUPPORT_LINK_URL>/link/v1/test-cases, signed
// with chat's outbound secret; docs/support-link/support-link-v1.md "Test cases"). Only the test id leaves
// the app: no workspace, member, path or note text. The answer is guide content only (id, module, area,
// title), checked field by field. Cached per id in the process: found 10 minutes, unknown 60 seconds;
// unavailable (link off, 404 from an older deploy, 5xx, timeout, a bad answer) is never cached. Logs a
// code only.

import { postSigned, linkConfig } from './sign';
import { TEST_CASE_ID } from '../quality-hub';

export interface TestCaseInfo {
  id: string;
  title: string;
  module: { id: string; title: string };
  area: { id: string; title: string } | null;
}
export type TestCaseLookup = { state: 'found'; testCase: TestCaseInfo } | { state: 'unknown' } | { state: 'unavailable' };

export const FOUND_CACHE_MS = 10 * 60_000;
export const UNKNOWN_CACHE_MS = 60_000;
const MAX_CACHE = 2000;
const cache = new Map<string, { at: number; ttl: number; value: TestCaseLookup }>();

const MODULE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${String.fromCharCode(0x2028, 0x2029)}]+`, 'g');
const line = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  // Control characters and the line and paragraph separators (U+2028, U+2029).
  const s = v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return s && s.length <= max ? s : null;
};
const ref = (v: unknown): { id: string; title: string } | null => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const title = line(o.title, 200);
  return typeof o.id === 'string' && o.id.length <= 40 && MODULE_ID.test(o.id) && title ? { id: o.id, title } : null;
};

/** The support app's answer for `id`, checked field by field; null when it is not one of the two shapes. */
export function parseTestCaseAnswer(v: unknown, id: string): TestCaseLookup | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.found === false) return { state: 'unknown' };
  if (o.found !== true || !o.test_case || typeof o.test_case !== 'object') return null;
  const t = o.test_case as Record<string, unknown>;
  const module = ref(t.module);
  const title = line(t.title, 200);
  // The answer must be about the id asked for.
  if (t.id !== id || !module || !title) return null;
  return { state: 'found', testCase: { id, title, module, area: ref(t.area) } };
}

/** Looks a test case up in the support app. Never throws; an id off the pattern is unknown without a call. */
export async function lookupTestCase(id: string, env: Record<string, string | undefined> = process.env,
  now = Date.now()): Promise<TestCaseLookup> {
  if (!TEST_CASE_ID.test(id)) return { state: 'unknown' };
  const hit = cache.get(id);
  if (hit && now - hit.at < hit.ttl) return hit.value;
  const cfg = linkConfig(env);
  if (!cfg.outbound) {
    console.warn('support-link: test-cases link_off');
    return { state: 'unavailable' };
  }
  let value: TestCaseLookup | null = null;
  try {
    const res = await postSigned(cfg, '/link/v1/test-cases', JSON.stringify({ id }), { timeoutMs: 4000 });
    const length = Number(res.headers.get('content-length'));
    if (res.ok && !(Number.isFinite(length) && length > 64 * 1024)) value = parseTestCaseAnswer(await res.json().catch(() => null), id);
    else await res.arrayBuffer().catch(() => undefined);
    if (!value) console.warn(`support-link: test-cases refused http_${res.status}`);
  } catch {
    console.warn('support-link: test-cases unreachable');
  }
  if (!value) return { state: 'unavailable' };
  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(id, { at: now, ttl: value.state === 'found' ? FOUND_CACHE_MS : UNKNOWN_CACHE_MS, value });
  return value;
}

/** Tests: drop the cached answers. */
export function resetTestCaseCache(): void {
  cache.clear();
}
