// v2.4-f: the anonymous web form routes, with the database parts mocked: switch off 404, Origin, size cap,
// honeypot, invalid bodies, limits, and logs without keys, tokens or answers. Real database: drafts.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  resolve: vi.fn(), tenant: vi.fn(), load: vi.fn(), open: vi.fn(), save: vi.fn(), limit: vi.fn(), durable: vi.fn(),
}));
vi.mock('@/lib/web-forms/drafts', async (original) => ({
  ...(await original<typeof import('@/lib/web-forms/drafts')>()),
  resolveLiveForm: h.resolve, inPublicFormTenant: h.tenant, loadLiveForm: h.load, openDraft: h.open, saveStep: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/auth/service', () => ({ enforceAuthRateLimit: h.durable }));

import { AuthError } from '@/lib/auth/errors';
import { PublicFormError } from '@/lib/web-forms/drafts';
import { GET } from './route';
import { POST as draft } from './draft/route';
import { POST as step } from './step/route';

const ORIGIN = 'https://app.example.test';
const KEY = 'abcdefghijkl';
const TOKEN = 'T'.repeat(43);
const params = { params: Promise.resolve({ key: KEY }) };
const FORM = { accountId: 'a', formId: 'f', name: 'Form', definition: { version: 1, screens: [{ id: 'S', title: 'S', button_label: 'Go', fields: [] }], success_message: 'Thanks' } };
const post = (fn: typeof draft, body: unknown, headers: Record<string, string> = {}) => fn(new Request(`${ORIGIN}/api/public/forms/${KEY}/x`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
}), params);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEB_FORMS_ENABLED', 'true');
  vi.stubEnv('APP_URL', ORIGIN);
  h.limit.mockResolvedValue({ success: true, limit: 120, remaining: 119, reset: 0 });
  h.resolve.mockResolvedValue({ accountId: 'a', formId: 'f' });
  h.tenant.mockImplementation(async (_account: string, work: (tx: unknown) => Promise<unknown>) => work({}));
  h.load.mockResolvedValue(FORM);
  h.open.mockResolvedValue({ token: TOKEN, linked: false, step: 0, answers: {}, finished: false, created: true });
  h.save.mockResolvedValue({ step: 1, finished: false });
});
afterEach(() => vi.unstubAllEnvs());

describe('public web form routes', () => {
  it('answer 404 with the switch off, before anything else', async () => {
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    for (const res of [await GET(new Request(`${ORIGIN}/api/public/forms/${KEY}`), params), await post(draft, {}), await post(step, {})]) {
      expect(res.status).toBe(404);
    }
    expect(h.limit).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('GET returns the public form, and the same 404 for an unknown or not-live form', async () => {
    const res = await GET(new Request(`${ORIGIN}/api/public/forms/${KEY}`), params);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ name: 'Form', definition: FORM.definition, success_message: 'Thanks' });
    h.resolve.mockResolvedValueOnce(null);
    expect((await GET(new Request(`${ORIGIN}/api/public/forms/${KEY}`), params)).status).toBe(404);
    h.load.mockResolvedValueOnce(null);
    expect((await GET(new Request(`${ORIGIN}/api/public/forms/${KEY}`), params)).status).toBe(404);
  });

  it('refuse a bad Origin or a cross-site request with 403', async () => {
    for (const fn of [draft, step]) {
      expect((await post(fn, {}, { origin: 'https://evil.example' })).status).toBe(403);
      expect((await post(fn, {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    }
    expect(h.open).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('refuse a body over 32 KB with 413 and malformed bodies with 400', async () => {
    const big = JSON.stringify({ answers: { a: 'x'.repeat(33_000) }, screen: 0 });
    expect((await post(step, big)).status).toBe(413);
    expect((await post(draft, big)).status).toBe(413);
    for (const body of ['nope', '[]', { token: 5 }, { ref: {} }]) expect((await post(draft, body)).status).toBe(400);
    for (const body of [{ screen: '0', answers: {} }, { screen: 0 }, { screen: 0, answers: [] }, { screen: 0, answers: {}, finish: 'yes' }]) {
      expect((await post(step, body)).status).toBe(400);
    }
    expect(h.save).not.toHaveBeenCalled();
  });

  it('answer a filled honeypot like a success and write nothing', async () => {
    const opened = await post(draft, { website: 'http://spam' });
    expect(opened.status).toBe(201);
    expect(await opened.json()).toEqual({ linked: false, step: 0, answers: {} });
    const saved = await post(step, { website: 'x', screen: 0, answers: {}, finish: true });
    expect(await saved.json()).toEqual({ step: 1, finished: true });
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('open a new anonymous draft with its token once (201) and resume one without a token (200)', async () => {
    const res = await post(draft, {});
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ token: TOKEN, linked: false, step: 0, answers: {} });
    h.open.mockResolvedValueOnce({ linked: false, step: 1, answers: { a: 'x' }, finished: false, created: false });
    const again = await post(draft, { token: TOKEN });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ linked: false, step: 1, answers: { a: 'x' } });
    // A ref the server did not accept: an anonymous draft and its token come back, linked false.
    const fallback = await post(draft, { ref: 'old.ref' });
    expect(await fallback.json()).toEqual({ token: TOKEN, linked: false, step: 0, answers: {} });
    h.open.mockResolvedValueOnce({ linked: true, step: 0, answers: {}, finished: false, created: true });
    expect(await (await post(draft, { ref: 'good.ref' })).json()).toEqual({ linked: true, step: 0, answers: {} });
    h.open.mockResolvedValueOnce(null);
    expect((await post(draft, { token: TOKEN })).status).toBe(410);
  });

  it('pass the durable per-IP limit to openDraft and map its 429', async () => {
    h.open.mockImplementationOnce(async (_tx: unknown, _form: unknown, _cred: unknown, options: { beforeAnonymous: () => Promise<void> }) => {
      await options.beforeAnonymous();
      return null;
    });
    h.durable.mockRejectedValueOnce(new AuthError('Too many requests', 429));
    expect((await post(draft, {}, { 'x-forwarded-for': '198.51.100.7' })).status).toBe(429);
    expect(h.durable).toHaveBeenCalledWith('webforms:draft:ip', expect.any(String), 30, 3600);
  });

  it('answer 429 from the burst limiter', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 120, remaining: 0, reset: 0 });
    expect((await GET(new Request(`${ORIGIN}/api/public/forms/${KEY}`), params)).status).toBe(429);
    expect((await post(draft, {})).status).toBe(429);
    expect((await post(step, { screen: 0, answers: {} })).status).toBe(429);
  });

  it('answer 429 from the per-form limit before any tenant work, counted by the resolved form id', async () => {
    h.limit.mockImplementation(async (key: string) => ({ success: !key.startsWith('webforms:form:'), limit: 1, remaining: 0, reset: 0 }));
    const get = () => GET(new Request(`${ORIGIN}/api/public/forms/${KEY}`), params);
    for (const res of [await get(), await post(draft, {}), await post(step, { screen: 0, answers: {} })]) {
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ code: 'too_many' });
    }
    const formKeys = () => h.limit.mock.calls.map(([key]) => key as string).filter((key) => key.startsWith('webforms:form:'));
    expect(formKeys()).toEqual(['webforms:form:read:f', 'webforms:form:write:f', 'webforms:form:write:f']);
    expect(h.tenant).not.toHaveBeenCalled();
    // An unknown key and a filled honeypot never reach (or create) a form's counter.
    h.limit.mockClear();
    h.resolve.mockResolvedValue(null);
    for (const res of [await get(), await post(draft, {}), await post(step, { screen: 0, answers: {} })]) expect(res.status).toBe(404);
    expect((await post(draft, { website: 'x' })).status).toBe(201);
    expect(formKeys()).toEqual([]);
  });

  it('save a step and map draft errors to codes (save_to is queued inside saveStep)', async () => {
    expect(await (await post(step, { token: TOKEN, screen: 0, answers: { a: 'x' } })).json()).toEqual({ step: 1, finished: false });
    h.save.mockResolvedValueOnce({ step: 1, finished: true });
    expect(await (await post(step, { ref: 'r.s', screen: 0, answers: {}, finish: true })).json()).toEqual({ step: 1, finished: true });
    // Backlog 189: what the form gives once it is sent.
    const after = { type: 'url', url: 'https://example.com/next' };
    h.save.mockResolvedValueOnce({ step: 1, finished: true, after });
    expect(await (await post(step, { token: TOKEN, screen: 0, answers: {}, finish: true })).json()).toEqual({ step: 1, finished: true, after });
    for (const [error, status, code] of [[new PublicFormError('draft_gone', 410), 410, 'draft_gone'], [new PublicFormError('finished', 409), 409, 'finished'],
      [new PublicFormError('invalid', 400, [{ field: 'a', code: 'required' }]), 400, 'invalid']] as const) {
      h.save.mockRejectedValueOnce(error);
      const res = await post(step, { token: TOKEN, screen: 0, answers: {} });
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(code);
    }
  });

  it('log no key, token, ref or answer on an unexpected error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.save.mockRejectedValueOnce(new TypeError(`boom ${TOKEN} secret-answer`));
    const res = await post(step, { token: TOKEN, ref: 'my.ref', screen: 0, answers: { a: 'secret-answer' } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ code: 'error' });
    const logged = JSON.stringify(log.mock.calls);
    for (const secret of [TOKEN, KEY, 'my.ref', 'secret-answer']) expect(logged).not.toContain(secret);
    log.mockRestore();
  });
});
