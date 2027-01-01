import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', limited: false, config: null as unknown, change: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => {
    if (h.role !== 'admin') { const { ForbiddenError } = await import('@/lib/auth/errors'); throw new ForbiddenError(); }
    return { db: {}, accountId: ACCOUNT, userId: USER, role: h.role };
  },
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: !h.limited }), rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: async () => undefined }));
vi.mock('@/lib/audience/http', async (original) => ({ ...(await original<typeof import('@/lib/audience/http')>()), tenantOf: () => ({}) }));
vi.mock('@/lib/ai/config', async (original) => ({ ...(await original<typeof import('@/lib/ai/config')>()), loadAiConfig: async () => h.config }));
vi.mock('@/lib/ai/shop-changer', async (original) => ({ ...(await original<typeof import('@/lib/ai/shop-changer')>()), changeShop: h.change }));

import { AiMemberLimitError } from '@/lib/ai/member-limits';
import { POST } from './route';

const body = { idea: 'Warmer color', template: 'wellness', theme: { colors: {} }, sections: [], hasMain: false };
const post = (value: unknown) => POST(new Request('http://localhost/api/commerce/store-site/ai-change', { method: 'POST', body: typeof value === 'string' ? value : JSON.stringify(value) }));

beforeEach(() => { h.role = 'admin'; h.limited = false; h.config = null; h.change.mockReset(); });

describe('POST /api/commerce/store-site/ai-change', () => {
  it('refuses an agent, a rate-limited admin and a body that does not fit, before any model call', async () => {
    for (const bad of [{}, null, 'not json', { ...body, idea: 'x' }]) expect((await post(bad)).status).toBe(400);
    h.limited = true;
    expect((await post(body)).status).toBe(429);
    h.limited = false; h.role = 'agent';
    expect((await post(body)).status).toBe(403);
    expect(h.change).not.toHaveBeenCalled();
  });

  it('says when no AI provider is connected', async () => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('ai_not_configured');
    expect(h.change).not.toHaveBeenCalled();
  });

  it("answers a member's own AI limit with its code and the text in their language (backlog 367)", async () => {
    h.config = { provider: 'openai', model: 'm' };
    h.change.mockRejectedValue(new AiMemberLimitError('Your own limit'));
    const res = await post(body);
    expect([res.status, await res.json()]).toEqual([402, { error: 'Your own limit', code: 'member_limit' }]);
  });
});
