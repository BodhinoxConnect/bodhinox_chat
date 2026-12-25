import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(async () => ({ id: 'new' })), save: vi.fn(async () => ({ id: 'old' })) }));
vi.mock('@/lib/auth/account', () => ({ requireRole: vi.fn(async () => ({ accountId: 'a', userId: 'u', role: 'admin' })) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(async () => ({ success: true })), rateLimitResponse: vi.fn(), RATE_LIMITS: { adminAction: {} } }));
vi.mock('@/lib/commerce/shop-posts', async (original) => ({ ...await original<object>(), createPost: h.create, savePost: h.save }));

import { POST } from '@/app/api/commerce/posts/route';
import { PUT } from '@/app/api/commerce/posts/[id]/route';
import { POST_BODY_BYTES } from './shop-post-body';
import { POST_BOUNDS } from './shop-posts';

const ID = '11111111-1111-4111-8111-111111111111';
const at = { params: Promise.resolve({ id: ID }) };
/** Sent in parts, so no content-length gives the size away. */
const request = (text: string) => new Request('https://app.example.test/api/commerce/posts', {
  method: 'POST', duplex: 'half', body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }),
} as RequestInit);
const article = (body: string) => JSON.stringify({ title: 'News', body, version: 1 });

describe('the body of an article', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is refused at its text when it is too large, before anything is saved', async () => {
    for (const send of [(r: Request) => POST(r), (r: Request) => PUT(r, at)]) {
      const response = await send(request(article('x'.repeat(POST_BODY_BYTES))));
      expect([response.status, await response.json()]).toEqual([400, expect.objectContaining({ code: 'invalid', field: 'body' })]);
    }
    expect(h.create).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('can be as long as an article may be, in any script', async () => {
    // A Hindi letter is three bytes.
    for (const letter of ['क', 'x']) expect((await POST(request(article(letter.repeat(POST_BOUNDS.body))))).status).toBe(200);
    expect((await PUT(request(article('क'.repeat(POST_BOUNDS.body))), at)).status).toBe(200);
    expect((await POST(request('not json'))).status).toBe(400);
  });
});
