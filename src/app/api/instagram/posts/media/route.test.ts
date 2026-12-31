// v3.3-d: the upload route of Instagram post files. It runs without src/proxy.ts, so it must check the switch, the session, Origin and
// CSRF, the role and the rate limit itself, before a byte of the body is read; and only this one address may leave the proxy out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const LIBRARY = '55555555-5555-4555-8555-555555555555';
const h = vi.hoisted(() => ({ role: 'admin', signedIn: true, mutationOk: true, sessions: 0, store: vi.fn(), copy: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
  assertMutation: async () => { if (!h.mutationOk) throw new (await import('@/lib/auth/errors')).ForbiddenError('Invalid origin'); },
}));
vi.mock('@/lib/instagram/post-media', async (original) => ({
  ...(await original<typeof import('@/lib/instagram/post-media')>()), storePostMedia: h.store, copyLibraryFileToPost: h.copy,
}));

import { PlanLimitError } from '@/lib/billing/entitlements';
import { PostMediaError } from '@/lib/instagram/post-media';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { config } from '@/proxy';
import { POST } from './route';

const media = { id: LIBRARY, mediaKind: 'picture', contentType: 'image/jpeg', byteSize: 3, width: 1, height: 1 };
const PATH = '/api/instagram/posts/media';
const file = (headers: Record<string, string> = { 'Content-Type': 'image/png', 'Content-Length': '3' }, body: BodyInit | null = 'abc') =>
  new Request(`https://crm.test${PATH}`, { method: 'POST', headers, body });
const copy = (body: string) => file({ 'Content-Type': 'application/json' }, body);
const actor = { accountId: ACCOUNT, userId: USER, role: 'admin' };

beforeEach(() => {
  Object.assign(h, { role: 'admin', signedIn: true, mutationOk: true, sessions: 0 });
  h.store.mockReset().mockResolvedValue(media);
  h.copy.mockReset().mockResolvedValue(media);
  __resetRateLimitForTests();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_PUBLISHING_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/instagram/posts/media', () => {
  it('answers 503 before any session work while the switch is off', async () => {
    vi.stubEnv('IG_PUBLISHING_ENABLED', '');
    const response = await POST(file());
    expect(response.status).toBe(503);
    expect(h.sessions).toBe(0);
  });

  it('answers 503 for a workspace that IG_PUBLISHING_ACCOUNTS leaves out, without reading the file', async () => {
    vi.stubEnv('IG_PUBLISHING_ACCOUNTS', LIBRARY);
    const request = file();
    expect([(await POST(request)).status, request.bodyUsed, h.store.mock.calls.length]).toEqual([503, false, 0]);
    vi.stubEnv('IG_PUBLISHING_ACCOUNTS', ACCOUNT);
    expect((await POST(file())).status).toBe(201);
  });

  it('needs a session, the Origin and CSRF proof and an admin, and never reads the body otherwise', async () => {
    for (const [change, status] of [[{ signedIn: false }, 401], [{ mutationOk: false }, 403], [{ role: 'agent' }, 403], [{ role: 'viewer' }, 403]] as const) {
      Object.assign(h, { signedIn: true, mutationOk: true, role: 'admin' }, change);
      const request = file();
      expect((await POST(request)).status).toBe(status);
      expect(request.bodyUsed).toBe(false);
    }
    expect(h.store).not.toHaveBeenCalled();
  });

  it('hands the body over as a stream with its declared size', async () => {
    const response = await POST(file());
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ media });
    expect(h.store).toHaveBeenCalledWith(actor, { contentType: 'image/png', declaredBytes: 3, body: expect.any(ReadableStream) });
  });

  it('refuses a file without a size or without a body', async () => {
    for (const request of [file({ 'Content-Type': 'image/png' }), file({ 'Content-Type': 'image/png', 'Content-Length': 'x' }), file(undefined, null)]) {
      const response = await POST(request);
      expect([response.status, await response.json()]).toEqual([400, { error: 'size_mismatch' }]);
    }
    expect(h.store).not.toHaveBeenCalled();
  });

  it('copies a library file, and refuses any other JSON', async () => {
    expect((await POST(copy(JSON.stringify({ library_media_id: LIBRARY })))).status).toBe(201);
    expect(h.copy).toHaveBeenCalledWith(actor, LIBRARY);
    for (const body of ['{', '{}', JSON.stringify({ library_media_id: 'x' }), JSON.stringify({ library_media_id: LIBRARY, account_id: ACCOUNT }), JSON.stringify({ library_media_id: LIBRARY }) + ' '.repeat(2000)])
      expect((await POST(copy(body))).status).toBe(400);
    expect(h.copy).toHaveBeenCalledTimes(1);
  });

  it('answers with fixed codes, and a full plan with limit_reached', async () => {
    h.store.mockRejectedValueOnce(new PostMediaError('too_large'));
    const large = await POST(file());
    expect([large.status, await large.json()]).toEqual([413, { error: 'too_large' }]);
    h.store.mockRejectedValueOnce(new PlanLimitError('full'));
    const full = await POST(file());
    expect([full.status, (await full.json()).error]).toEqual([402, 'limit_reached']);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.store.mockRejectedValueOnce(new Error('https://files.example.test/?X-Amz-Signature=secret'));
    const broken = await POST(file());
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain('secret');
  });

  it('reads the rest of a body refused half way, so the browser gets the reason and not a lost connection', async () => {
    let sent = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { if (sent++ < 5) controller.enqueue(new Uint8Array(10)); else controller.close(); },
      cancel() { cancelled = true; },
    });
    h.store.mockImplementation(async (_actor: unknown, input: { body: ReadableStream<Uint8Array> }) => {
      const reader = input.body.getReader();
      await reader.read();
      reader.releaseLock();
      throw new PostMediaError('type_mismatch');
    });
    const response = await POST(new Request(`https://crm.test${PATH}`, { method: 'POST', headers: { 'Content-Type': 'video/mp4', 'Content-Length': '50' }, body, duplex: 'half' } as RequestInit));
    expect([response.status, await response.json()]).toEqual([415, { error: 'type_mismatch' }]);
    await vi.waitFor(() => expect(sent).toBe(6));
    expect(cancelled).toBe(false);
  });

  it('is limited per member', async () => {
    const answers = [];
    for (let i = 0; i < 31; i++) answers.push((await POST(file())).status);
    expect(answers.slice(0, 30).every((status) => status === 201)).toBe(true);
    expect(answers[30]).toBe(429);
  });
});

describe('the proxy', () => {
  it('is left out for the upload only', async () => {
    // Loaded here: at the top it puts Next in a state where the route above cannot run.
    const { unstable_doesMiddlewareMatch: proxyRuns } = await import('next/experimental/testing/server');
    const runs = (url: string) => proxyRuns({ config, nextConfig: {}, url: `https://crm.test${url}` });
    expect(runs(PATH)).toBe(false);
    for (const url of ['/api', '/api/instagram/posts', '/api/instagram/posts/1', '/api/instagram/posts/media/1', '/api/instagram/posts/mediax', '/api/x/instagram/posts/media',
      '/api/contacts', '/api/media/x.png', '/dashboard', '/instagram/posts/media'])
      expect(runs(url), url).toBe(true);
  });
});
