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
  limitBurst, limitConfig, limitDetailsIp, limitDetailsVisitor, limitMessageIp, limitMessageVisitor, limitPoll, limitPopupCodeIp, limitPopupCodeWidget, limitPopups, limitRead, limitSessionIp, limitSessionVisitor,
  limitWebchatAi,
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

  it('[v2.2-f] pop-ups: the list per IP, codes per IP a minute and a day, and per widget an hour', async () => {
    expect([RATE_LIMITS.webchatPopupCodeIp, RATE_LIMITS.webchatPopupCodeIpDay, RATE_LIMITS.webchatPopupCodeWidget])
      .toEqual([{ limit: 10, windowMs: 60_000 }, { limit: 40, windowMs: 86_400_000 }, { limit: 2_000, windowMs: 3_600_000 }]);
    await trips(() => limitPopups(req('10.2.0.1'), W), RATE_LIMITS.webchatPopupsIp.limit);
    await trips(() => limitPopupCodeIp(req('10.2.0.2'), W), RATE_LIMITS.webchatPopupCodeIp.limit);
    await trips(() => limitPopupCodeWidget(W), RATE_LIMITS.webchatPopupCodeWidget.limit);
    vi.useFakeTimers();
    try {
      for (let minute = 0; minute < 4; minute++) {
        vi.advanceTimersByTime(61_000);
        for (let i = 0; i < 10; i++) expect(await limitPopupCodeIp(req('10.2.0.3'), W)).toBeNull();
      }
      vi.advanceTimersByTime(61_000);
      expect((await limitPopupCodeIp(req('10.2.0.3'), W))?.success).toBe(false);
    } finally { vi.useRealTimers(); }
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

it('[v1.5-i] AI replies: visitor chat, widget and the widget\'s own daily cap, in that order', async () => {
  __resetRateLimitForTests();
  h.keys.length = 0;
  const C1 = '33333333-3333-4333-8333-333333333333';
  const C2 = '44444444-4444-4444-8444-444444444444';
  expect(await limitWebchatAi(W, C1, 3)).toBeNull();
  // Ids only (hashed again before storage, rateLimitStorageKey); never a token or text.
  expect(h.keys).toEqual([`webchat:ai-visitor:${W}:${C1}`, `webchat:ai-widget:${W}:widget`, `webchat:ai-day:${W}:widget`]);
  expect(await limitWebchatAi(W, C2, 3)).toBeNull();
  expect(await limitWebchatAi(W, C2, 3)).toBeNull();
  // The daily cap of 3 is used up across the widget's visitors.
  expect((await limitWebchatAi(W, C1, 3))?.success).toBe(false);
  // Per visitor chat: 20 an hour.
  __resetRateLimitForTests();
  for (let i = 0; i < RATE_LIMITS.webchatAiVisitor.limit; i += 1) expect(await limitWebchatAi(W, C1, 5000)).toBeNull();
  expect((await limitWebchatAi(W, C1, 5000))?.success).toBe(false);
  expect(await limitWebchatAi(W, C2, 5000)).toBeNull();
});
