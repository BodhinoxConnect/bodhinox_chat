// v2.4-d, v3.3-e: GET /api/instagram/flows/{id}/caption-code. While its switches are off it answers 503 before any session or
// database work; then session, role and id, and only then the service (mocked here; caption-codes.integration.test.ts
// runs it on PostgreSQL).
import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const FLOW = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'viewer', signedIn: true, sessions: 0, calls: [] as unknown[] }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions++;
    if (!h.signedIn) throw new (await import('@/lib/auth/errors')).UnauthorizedError();
    return { userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' };
  },
}));
vi.mock('@/lib/instagram/caption-codes', () => ({
  listCaptionCodeBindings: async (actor: { accountId: string }, flowId: string) => {
    h.calls.push([actor.accountId, flowId]);
    return [{ triggerIndex: 0, code: 'bx4k2p', mediaId: '178', permalink: 'https://www.instagram.com/p/abc/', boundAt: '2026-12-19T00:00:00.000Z' }];
  },
  listFlowPosts: async () => [{ code: 'bx4k2p', postId: FLOW, status: 'scheduled', scheduledAt: '2027-05-12T10:00:00.000Z' }],
}));

import { GET } from './flows/[id]/caption-code/route';

const get = (id = FLOW) => GET(new Request(`https://app.example.test/api/instagram/flows/${id}/caption-code`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_CAPTION_CODE_ENABLED', 'true');
  vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
  vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-ig-secret');
  vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  Object.assign(h, { role: 'viewer', signedIn: true, sessions: 0, calls: [] });
});

it.each(['IG_CAPTION_CODE_ENABLED', 'INSTAGRAM_ENABLED'])('answers 503 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  const res = await get();
  expect(res.status).toBe(503);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(h.sessions).toBe(0);
  expect(h.calls).toEqual([]);
});

it('needs a session and a uuid flow id', async () => {
  h.signedIn = false;
  expect((await get()).status).toBe(401);
  h.signedIn = true;
  expect((await get('not-a-uuid')).status).toBe(404);
  expect(h.calls).toEqual([]);
});

it('answers any member who can view flows with the bindings only, private and uncached', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = await res.json();
  expect(body).toEqual({ bindings: [{ triggerIndex: 0, code: 'bx4k2p', mediaId: '178', permalink: 'https://www.instagram.com/p/abc/', boundAt: '2026-12-19T00:00:00.000Z' }] });
  expect(JSON.stringify(body)).not.toMatch(/token|caption/i);
  expect(h.calls).toEqual([[ACCOUNT, FLOW]]);
});

it('with posting on, also without caption codes, adds the posts made here; only for a workspace that may post (v3.3-e)', async () => {
  vi.stubEnv('IG_CAPTION_CODE_ENABLED', '');
  vi.stubEnv('IG_PUBLISHING_ENABLED', 'true');
  expect(await (await get()).json()).toMatchObject({ bindings: [{ code: 'bx4k2p' }], posts: [{ postId: FLOW, status: 'scheduled' }] });
  vi.stubEnv('IG_PUBLISHING_ACCOUNTS', FLOW);
  expect(await (await get()).json()).not.toHaveProperty('posts');
});
