import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock('@/lib/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rate-limit')>();
  return {
    ...actual,
    // The shared count, run here on the per-process counter so the budgets can be exercised.
    checkRateLimit: async (key: string, options: { limit: number; windowMs: number }) => {
      h.keys.push(key);
      return actual.checkLocalRateLimit(key, options);
    },
  };
});

import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit';
import {
  limitBurst, limitConfig, limitDetailsIp, limitDetailsVisitor, limitMessageIp, limitMessageVisitor, limitPoll, limitRead, limitSessionIp, limitSessionVisitor,
} from './limits';

const W = '22222222-2222-4222-8222-222222222222';
const TOKEN_HASH = 'a'.repeat(64);
const req = (ip = '203.0.113.9') => new Request('https://app.test/x', { headers: { 'x-forwarded-for': `1.1.1.1, ${ip}` } });

beforeEach(() => {
  __resetRateLimitForTests();
  h.keys = [];
});

const trips = async (check: () => unknown, budget: number) => {
  for (let i = 0; i < budget; i++) expect(await check(), `call ${i + 1}`).toBeNull();
  const result = await check() as { success: boolean } | null;
  expect(result?.success).toBe(false);
};

describe('website chat rate limits', () => {
  it('each helper trips at its budget', async () => {
    await trips(() => limitBurst(req('10.0.0.1')), RATE_LIMITS.webchatIpBurst.limit);
    await trips(() => limitConfig(req('10.0.0.2'), W), RATE_LIMITS.webchatConfigIp.limit);
    await trips(() => limitSessionVisitor(req('10.0.0.3'), W, TOKEN_HASH, false), RATE_LIMITS.webchatSessionVisitor.limit);
    await trips(() => limitMessageVisitor(W, TOKEN_HASH), RATE_LIMITS.webchatMessageVisitor.limit);
    await trips(() => limitMessageIp(req('10.0.0.4'), W), RATE_LIMITS.webchatMessageIp.limit);
    await trips(() => limitPoll(req('10.0.0.5'), W, TOKEN_HASH), RATE_LIMITS.webchatPollVisitor.limit);
    await trips(() => limitRead(W, TOKEN_HASH), RATE_LIMITS.webchatPollVisitor.limit);
  });

  it('limits new visitors per IP and the session route per IP', async () => {
    await trips(() => limitSessionIp(req('10.0.0.6'), W), RATE_LIMITS.webchatSessionIp.limit);
    await trips(() => limitSessionVisitor(req('10.0.0.8'), W, null, true), RATE_LIMITS.webchatNewVisitorIp.limit);
  });

  it('the IP checks touch only the IP counter (an unknown token never spends visitor or widget budgets)', async () => {
    for (let i = 0; i < 500; i++) await limitMessageIp(req(`10.1.${i % 250}.${i % 7}`), W);
    await limitSessionIp(req('10.0.0.9'), W);
    expect(h.keys.every((k) => k.startsWith(`webchat:message-ip:${W}:`) || k.startsWith(`webchat:session-ip:${W}:`))).toBe(true);
  });

  it('keys carry the widget and the token hash or IP, never a raw token', async () => {
    const token = 'wv_' + 'b'.repeat(43);
    await limitMessageIp(req('10.0.0.7'), W);
    await limitMessageVisitor(W, TOKEN_HASH);
    await limitSessionIp(req('10.0.0.7'), W);
    await limitSessionVisitor(req('10.0.0.7'), W, null, true);
    expect(h.keys).toEqual([
      `webchat:message-ip:${W}:10.0.0.7`,
      `webchat:message-visitor:${W}:${TOKEN_HASH}`, `webchat:message-visitor-day:${W}:${TOKEN_HASH}`, `webchat:message-widget:${W}:widget`,
      `webchat:session-ip:${W}:10.0.0.7`, `webchat:new-visitor-ip:${W}:10.0.0.7`, `webchat:new-visitor:${W}:widget`,
    ]);
    expect(h.keys.join(' ')).not.toContain(token);
  });
});

it('[v1.2-w5] details: 20/min per IP, then 10/hour per visitor, and a budget per widget', async () => {
  __resetRateLimitForTests();
  h.keys.length = 0;
  for (let i = 0; i < RATE_LIMITS.webchatDetailsIp.limit; i += 1) expect(await limitDetailsIp(req(), W)).toBeNull();
  expect((await limitDetailsIp(req(), W))?.success).toBe(false);
  expect(await limitDetailsIp(req('203.0.113.10'), W)).toBeNull();
  for (let i = 0; i < RATE_LIMITS.webchatDetailsVisitor.limit; i += 1) expect(await limitDetailsVisitor(W, TOKEN_HASH)).toBeNull();
  expect((await limitDetailsVisitor(W, TOKEN_HASH))?.success).toBe(false);
  expect(await limitDetailsVisitor(W, 'b'.repeat(64))).toBeNull();
});
