// The test case lookup in the support app (link/test-cases.ts): only the id is sent, signed; the answer
// is checked field by field; found is cached 10 minutes and unknown 60 seconds; a 404 (older deploy), a
// 5xx, a timeout, a bad answer or the link being off is "unavailable" and never cached. Logs carry a code.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOUND_CACHE_MS, lookupTestCase, parseTestCaseAnswer, resetTestCaseCache, UNKNOWN_CACHE_MS } from './test-cases';
import { SIGNATURE_HEADER } from './sign';

const env = { SUPPORT_LINK_URL: 'https://support.example.invalid', SUPPORT_LINK_SECRET_OUT: 'o'.repeat(40) };
const FOUND = { found: true, test_case: { id: 'CON-PPL-01', module: { id: 'contacts', title: 'Contacts' }, area: { id: 'people', title: 'People' }, title: 'Table loads' } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetTestCaseCache();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('parseTestCaseAnswer', () => {
  it('reads found and not found', () => {
    expect(parseTestCaseAnswer(FOUND, 'CON-PPL-01')).toEqual({ state: 'found', testCase: {
      id: 'CON-PPL-01', title: 'Table loads', module: { id: 'contacts', title: 'Contacts' }, area: { id: 'people', title: 'People' } } });
    expect(parseTestCaseAnswer({ found: false }, 'CON-PPL-01')).toEqual({ state: 'unknown' });
  });
  it('refuses another id, a bad module or missing fields', () => {
    expect(parseTestCaseAnswer(FOUND, 'CON-PPL-02')).toBeNull();
    expect(parseTestCaseAnswer({ ...FOUND, test_case: { ...FOUND.test_case, module: { id: 'Bad Id', title: 'x' } } }, 'CON-PPL-01')).toBeNull();
    expect(parseTestCaseAnswer({ found: true }, 'CON-PPL-01')).toBeNull();
    expect(parseTestCaseAnswer([], 'CON-PPL-01')).toBeNull();
    expect(parseTestCaseAnswer({ ...FOUND, test_case: { ...FOUND.test_case, title: '' } }, 'CON-PPL-01')).toBeNull();
  });
});

describe('lookupTestCase', () => {
  it('sends only the id, signed, and caches a found answer for 10 minutes', async () => {
    fetchMock.mockResolvedValue(json(FOUND));
    const now = 1_000_000;
    expect((await lookupTestCase('CON-PPL-01', env, now)).state).toBe('found');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://support.example.invalid/link/v1/test-cases');
    expect(init.body).toBe('{"id":"CON-PPL-01"}');
    expect(init.headers[SIGNATURE_HEADER]).toMatch(/^t=\d+,kid=k[0-9a-f]{12},v1=[0-9a-f]{64}$/);
    await lookupTestCase('CON-PPL-01', env, now + FOUND_CACHE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await lookupTestCase('CON-PPL-01', env, now + FOUND_CACHE_MS + 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('caches unknown for 60 seconds', async () => {
    fetchMock.mockImplementation(async () => json({ found: false }));
    expect(await lookupTestCase('CON-XXX-99', env, 0)).toEqual({ state: 'unknown' });
    await lookupTestCase('CON-XXX-99', env, UNKNOWN_CACHE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await lookupTestCase('CON-XXX-99', env, UNKNOWN_CACHE_MS + 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['a 404 (older deploy)', () => json({ error: 'not_found' }, 404)],
    ['a 5xx', () => json({}, 503)],
    ['a bad answer', () => json({ found: 'yes' })],
  ])('is unavailable, uncached, on %s', async (_name, answer) => {
    fetchMock.mockImplementation(async () => answer());
    expect(await lookupTestCase('CON-PPL-01', env, 0)).toEqual({ state: 'unavailable' });
    await lookupTestCase('CON-PPL-01', env, 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('is unavailable on a timeout or network error', async () => {
    fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    expect(await lookupTestCase('CON-PPL-01', env, 0)).toEqual({ state: 'unavailable' });
    expect(String((console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0])).toBe('support-link: test-cases unreachable');
  });
  it('is unavailable without calling when the link is off', async () => {
    expect(await lookupTestCase('CON-PPL-01', {}, 0)).toEqual({ state: 'unavailable' });
    expect(await lookupTestCase('CON-PPL-01', { ...env, SUPPORT_LINK_ENABLED: 'false' }, 0)).toEqual({ state: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('never calls for an id off the pattern', async () => {
    expect(await lookupTestCase('con-ppl-01', env, 0)).toEqual({ state: 'unknown' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('shared vectors (docs/support-link/test-vectors.json test_case_lookup)', () => {
  it('signs the same request and reads both answers', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { signatureHeader } = await import('./sign');
    const v = JSON.parse(readFileSync(join(process.cwd(), 'docs/support-link/test-vectors.json'), 'utf8')) as {
      secret: string; now: number; test_case_lookup: { raw_body: string; signature: string; found: unknown; unknown: unknown; unknown_raw_body: string };
    };
    const l = v.test_case_lookup;
    expect(JSON.stringify({ id: 'CON-PPL-01' })).toBe(l.raw_body);
    expect(signatureHeader(l.raw_body, v.secret, v.now)).toBe(l.signature);
    expect(parseTestCaseAnswer(l.found, 'CON-PPL-01')).toMatchObject({ state: 'found', testCase: { id: 'CON-PPL-01', module: { id: 'contacts' } } });
    expect(parseTestCaseAnswer(l.unknown, JSON.parse(l.unknown_raw_body).id)).toEqual({ state: 'unknown' });
  });
});
