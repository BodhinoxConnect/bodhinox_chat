import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanLimitError } from '@/lib/billing/entitlements';

// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
const h = vi.hoisted(() => ({
  limits: { ai_messages: null as number | null, ai_tokens_monthly: null as number | null },
  features: { ai_assistant: true } as Record<string, boolean>,
  cap: null as number | null,
  counters: [] as { metric: string; value: bigint }[],
  credit: { usedQuarters: 0, packQuarters: 0 },
  reserve: vi.fn(),
  settle: vi.fn(),
  reserveCredits: vi.fn(),
  settleCredits: vi.fn(),
  release: vi.fn(),
  record: vi.fn(),
  notices: vi.fn(),
  refused: vi.fn(),
  logInserts: 0,
  failSettle: false,
  tokensUsed: 0,
  ownKey: false,
  today: 0,
}));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => {
    if (h.failSettle) throw new Error('db down: secret value');
    return fn({
      $queryRaw: async (sql: TemplateStringsArray) => {
        const text = sql.join('');
        if (text.includes('monthly_token_cap')) return h.cap === null ? [] : [{ cap: BigInt(h.cap) }];
        if (text.includes('FROM usage_counters')) return h.counters;
        if (text.includes('FROM ai_configs')) return [{ own: h.ownKey }];
        if (text.includes('FROM message_translations')) return [{ n: h.today }];
        return [];
      },
      $executeRaw: async () => { h.logInserts++; return 1; },
    });
  },
}));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()),
  getEntitlements: async () => ({ planId: 'free', planName: 'Free', features: h.features, limits: h.limits }),
}));
vi.mock('@/lib/billing/usage-ledger', async (original) => ({
  ...(await original<typeof import('@/lib/billing/usage-ledger')>()),
  reserveUsage: h.reserve, settleUsage: h.settle, releaseUsage: h.release, recordUsage: h.record,
  reserveAiCredits: h.reserveCredits, settleAiCredits: h.settleCredits,
}));
vi.mock('@/lib/billing/usage-notices', () => ({ recordUsageNotices: h.notices, notifyLimitRefused: h.refused }));
vi.mock('@/lib/billing/limits', () => ({
  aiTokensUsed: async () => h.tokensUsed,
  requireAiCreditRoom: async () => {},
  aiCreditState: async () => h.credit,
  aiCreditLimitQuarters: (plan: number, s: { usedQuarters: number; packQuarters: number }) => Math.max(s.usedQuarters, plan * 4) + s.packQuarters,
}));

import { AiWorkspaceCapError, billedOnFailure, failAi, releaseAi, requestMeter, reserveAi, settleAi, translationRoom } from './budget';
import { withTenant } from '@/lib/db/tenant';
import { AiError } from './types';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const log = { conversationId: null, mode: 'draft' as const, provider: 'openai' as const, model: 'm', promptTokens: 3, completionTokens: 4, totalTokens: 7 };

beforeEach(() => {
  h.limits = { ai_messages: null, ai_tokens_monthly: null };
  h.features = { ai_assistant: true };
  h.cap = null;
  h.counters = [];
  h.credit = { usedQuarters: 0, packQuarters: 0 };
  h.logInserts = 0;
  h.failSettle = false;
  h.tokensUsed = 0;
  h.ownKey = false;
  h.today = 0;
  for (const f of [h.reserve, h.settle, h.reserveCredits, h.settleCredits, h.release, h.record, h.notices, h.refused]) f.mockReset();
  h.reserve.mockResolvedValue('reserved');
  h.reserveCredits.mockResolvedValue('reserved');
  h.settle.mockResolvedValue(true);
  h.settleCredits.mockResolvedValue(true);
  h.release.mockResolvedValue(true);
  h.record.mockResolvedValue(true);
});

describe('reserveAi', () => {
  it("costs no AI credits on the workspace's own key, but still holds and counts its tokens (managed AI PR 5)", async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: 50_000 };
    const r = await reserveAi(ACCOUNT, 'inbound:own', { site: 'auto_reply', tokens: 900, keySource: 'workspace' });
    expect(r.quarters).toBe(0);
    expect(h.reserveCredits).not.toHaveBeenCalled();
    expect(h.reserve).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'inbound:own', 900, 50_000);
    expect(r.held).toEqual({ credits: false, tokens: true });
    await settleAi(r, { tokens: 300, log });
    expect(h.settleCredits).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalledWith(expect.anything(), 'ai_credit_quarters', expect.anything(), expect.anything());
    expect(h.settle).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'inbound:own', 300);
  });

  it('charges credits on the platform key and on an unknown key', async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: null };
    await reserveAi(ACCOUNT, 'inbound:managed', { site: 'auto_reply', tokens: 10, keySource: 'platform' });
    expect(h.reserveCredits).toHaveBeenLastCalledWith(expect.anything(), 'inbound:managed', 4, 400);
    await reserveAi(ACCOUNT, 'inbound:unknown', { site: 'auto_reply', tokens: 10 });
    expect(h.reserveCredits).toHaveBeenLastCalledWith(expect.anything(), 'inbound:unknown', 4, 400);
  });

  it("refuses an own-key call when the plan's tokens are used up (the safety cap still applies)", async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: 1_000 };
    h.reserve.mockResolvedValueOnce('over_limit');
    await expect(reserveAi(ACCOUNT, 'k-own', { site: 'auto_reply', tokens: 5_000, keySource: 'workspace' })).rejects.toBeInstanceOf(PlanLimitError);
    expect(h.reserveCredits).not.toHaveBeenCalled();
  });

  it('refuses a plan without AI before holding anything, with no usage notice', async () => {
    h.features = { ai_assistant: false };
    const refused = reserveAi(ACCOUNT, 'inbound:wamid.0', { site: 'auto_reply', tokens: 10 });
    await expect(refused).rejects.toBeInstanceOf(PlanLimitError);
    await expect(refused).rejects.toThrow(/AI replies and AI agents are not included in the Free plan/);
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.reserveCredits).not.toHaveBeenCalled();
    expect(h.refused).not.toHaveBeenCalled();
  });

  it("reserves nothing on the unlimited fast path; settle records the call's quarter credits once per source event", async () => {
    const r = await reserveAi(ACCOUNT, 'inbound:wamid.1', { site: 'auto_reply', tokens: 500 });
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.reserveCredits).not.toHaveBeenCalled();
    expect(r.held).toEqual({ credits: false, tokens: false });
    await settleAi(r, { tokens: 42, log });
    expect(h.record).toHaveBeenCalledWith(expect.anything(), 'ai_credit_quarters', 'inbound:wamid.1', 4);
    expect(h.record).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'inbound:wamid.1', 42);
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.notices).not.toHaveBeenCalled();
    expect(h.logInserts).toBe(1);
  });

  it('a helper records a quarter credit', async () => {
    const r = await reserveAi(ACCOUNT, 'task:h', { site: 'assistant_task', tokens: 5 });
    await settleAi(r, { tokens: 0 });
    expect(h.record).toHaveBeenCalledWith(expect.anything(), 'ai_credit_quarters', 'task:h', 1);
  });

  it('holds credits and tokens against finite limits, the token limit being the smaller of plan and workspace cap', async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: 50_000 };
    h.cap = 20_000;
    h.credit = { usedQuarters: 40, packQuarters: 400 };
    const r = await reserveAi(ACCOUNT, 'task:1', { site: 'flow_reply', tokens: 900.2, workspaceCap: true });
    expect(h.reserveCredits).toHaveBeenCalledWith(expect.anything(), 'task:1', 4, 400);
    expect(h.reserve).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'task:1', 901, 20_000);
    expect(r.held).toEqual({ credits: true, tokens: true });
    await settleAi(r, { tokens: 300 });
    expect(h.settleCredits).toHaveBeenCalledWith(expect.anything(), 'task:1', 4, 400);
    expect(h.settle).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'task:1', 300);
    // Notices use plan + pack credits, in whole credits.
    expect(h.notices).toHaveBeenCalledWith(expect.anything(), ACCOUNT, expect.objectContaining({ key: 'ai_messages', used: 10, limit: 200 }));
    expect(h.notices).toHaveBeenCalledWith(expect.anything(), ACCOUNT, expect.objectContaining({ key: 'ai_tokens_monthly', limit: 50_000 }));
  });

  it('refuses over the plan credits, the plan tokens, or the workspace cap with the right error', async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: 1_000 };
    h.reserveCredits.mockResolvedValueOnce('over_limit');
    await expect(reserveAi(ACCOUNT, 'k1', { site: 'auto_reply', tokens: 1 })).rejects.toThrow(/AI credits this month/);
    expect(h.refused).toHaveBeenLastCalledWith(ACCOUNT, 'ai_messages');
    h.reserve.mockResolvedValueOnce('over_limit');
    await expect(reserveAi(ACCOUNT, 'k2', { site: 'auto_reply', tokens: 1 })).rejects.toThrow(/AI tokens this month/);
    expect(h.refused).toHaveBeenLastCalledWith(ACCOUNT, 'ai_tokens_monthly');
    h.cap = 500;
    h.refused.mockReset();
    h.reserve.mockResolvedValueOnce('over_limit');
    const capped = reserveAi(ACCOUNT, 'k3', { site: 'auto_reply', tokens: 1, workspaceCap: true });
    await expect(capped).rejects.toBeInstanceOf(AiWorkspaceCapError);
    await expect(capped).rejects.toBeInstanceOf(PlanLimitError);
    // The workspace's own cap sends no plan-limit notice.
    expect(h.refused).not.toHaveBeenCalled();
  });

  it('applies the workspace cap only to the features that pass workspaceCap', async () => {
    h.cap = 500;
    const r = await reserveAi(ACCOUNT, 'inbound:1', { site: 'auto_reply', tokens: 900 });
    expect(h.reserve).not.toHaveBeenCalled();
    expect(r.held).toEqual({ credits: false, tokens: false });
    h.reserve.mockResolvedValueOnce('over_limit');
    await expect(reserveAi(ACCOUNT, 'task:9', { site: 'assistant_task', tokens: 900, workspaceCap: true })).rejects.toBeInstanceOf(AiWorkspaceCapError);
    expect(h.reserve).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'task:9', 900, 500);
  });

  it('treats a replayed (already settled) source event as reserved: the provider may run, the meter does not move twice', async () => {
    h.limits = { ai_messages: 1, ai_tokens_monthly: null };
    h.reserveCredits.mockResolvedValue('replay');
    const r = await reserveAi(ACCOUNT, 'inbound:wamid.1', { site: 'auto_reply', tokens: 1 });
    h.settleCredits.mockResolvedValue(false);
    await settleAi(r, { tokens: 5 });
    expect(h.settleCredits).toHaveBeenCalledWith(expect.anything(), 'inbound:wamid.1', 4, 4);
    expect(h.record).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'inbound:wamid.1', 5);
  });

  it('hashes a source key the ledger cannot store', async () => {
    const r = await reserveAi(ACCOUNT, `flow-ai:${'x'.repeat(250)}`, { site: 'flow_reply', tokens: 1 });
    expect(r.sourceKey).toMatch(/^h:[0-9a-f]{64}$/);
  });
});

describe('settle, release and failure', () => {
  it('releases what was held, and settles tokens but no credits after a billable failure', async () => {
    h.limits = { ai_messages: 10, ai_tokens_monthly: 10_000 };
    const r = await reserveAi(ACCOUNT, 'req:1', { site: 'draft', tokens: 100 });
    await releaseAi(r);
    expect(h.release).toHaveBeenCalledWith(expect.anything(), 'ai_credit_quarters', 'req:1');
    expect(h.release).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'req:1');

    h.release.mockClear();
    await failAi(r, new AiError('timed out', { code: 'timeout', status: 504 }), 400);
    expect(h.release).toHaveBeenCalledWith(expect.anything(), 'ai_credit_quarters', 'req:1');
    expect(h.settleCredits).not.toHaveBeenCalled();
    expect(h.settle).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', 'req:1', 100);

    h.release.mockClear();
    h.settle.mockClear();
    await failAi(r, new AiError('bad key', { code: 'auth', status: 401 }), 400);
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(2);
  });

  it('decides what a failed call may have cost', () => {
    expect(billedOnFailure(new AiError('t', { code: 'timeout', status: 504 }))).toBe(true);
    expect(billedOnFailure(new AiError('x', { status: 503 }))).toBe(true);
    expect(billedOnFailure(new AiError('x', { code: 'ai_disabled', status: 503 }))).toBe(false);
    expect(billedOnFailure(new AiError('x', { status: 429 }))).toBe(false);
    expect(billedOnFailure(new Error('network'))).toBe(false);
  });

  it('never throws and never logs the error text when accounting fails', async () => {
    const r = await reserveAi(ACCOUNT, 'req:2', { site: 'draft', tokens: 1 });
    h.failSettle = true;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(settleAi(r, { tokens: 3, log })).resolves.toBeUndefined();
    await expect(releaseAi({ ...r, held: { credits: true, tokens: false } })).resolves.toBeUndefined();
    expect(JSON.stringify([...info.mock.calls, ...error.mock.calls, ...warn.mock.calls])).not.toContain('secret value');
    for (const s of [info, error, warn]) s.mockRestore();
  });
});

describe('requestMeter', () => {
  it('reserves on the first attempt only and settles every attempt once at the end, at the helper price', async () => {
    h.limits = { ai_messages: 5, ai_tokens_monthly: null };
    const meter = requestMeter(ACCOUNT, 1000, { memberId: '22222222-2222-4222-8222-222222222222', conversationId: null, mode: 'draft', provider: 'openai', model: 'm' });
    await meter.hooks.beforeAttempt();
    meter.hooks.afterAttempt({ promptTokens: 1, completionTokens: 2, totalTokens: 3 }, { promptChars: 0, outputChars: 0 });
    await meter.hooks.beforeAttempt();
    meter.hooks.afterAttempt(null, { promptChars: 40, outputChars: 8 });
    await meter.finish();
    expect(h.reserveCredits).toHaveBeenCalledTimes(1);
    const key = h.reserveCredits.mock.calls[0][1];
    expect(key).toMatch(/^req:/);
    expect(h.settleCredits).toHaveBeenCalledWith(expect.anything(), key, 1, 20);
    // 3 reported + 12 + 2 estimated (characters / 4).
    expect(h.record).toHaveBeenCalledWith(expect.anything(), 'ai_tokens', key, 15);
    // Two usage rows, then who asked on the ledger entry and on the usage rows.
    expect(h.logInserts).toBe(4);
  });

  it('releases the hold when the first call failed before any usage', async () => {
    h.limits = { ai_messages: 5, ai_tokens_monthly: null };
    const meter = requestMeter(ACCOUNT, 1000, { memberId: '22222222-2222-4222-8222-222222222222', conversationId: null, mode: 'draft', provider: 'openai', model: 'm' });
    await meter.hooks.beforeAttempt();
    await meter.finish(new AiError('bad request', { status: 400 }));
    expect(h.release).toHaveBeenCalledWith(expect.anything(), 'ai_credit_quarters', expect.stringMatching(/^req:/));
    expect(h.settleCredits).not.toHaveBeenCalled();
  });
});

describe('automatic translation stops first (v3.4-c)', () => {
  const room = (dailyLimit = 500) => withTenant({ accountId: ACCOUNT }, (tx) => translationRoom(tx, ACCOUNT, dailyLimit));

  it('runs at 79% of the plan credits and stops at 80%, whatever packs there are', async () => {
    h.limits.ai_messages = 100;
    h.credit = { usedQuarters: 319, packQuarters: 4_000 };
    expect(await room()).toBeNull();
    h.credit = { usedQuarters: 320, packQuarters: 4_000 };
    expect(await room()).toBe('credits');
  });

  it('counts only tokens on the workspace key', async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: 1_000 };
    h.credit.usedQuarters = 400;
    h.ownKey = true;
    h.tokensUsed = 799;
    expect(await room()).toBeNull();
    h.tokensUsed = 800;
    expect(await room()).toBe('tokens');
  });

  it('stops at 80% of the smaller token limit, the plan or the workspace cap', async () => {
    h.limits.ai_tokens_monthly = 10_000;
    h.cap = 1_000;
    h.tokensUsed = 800;
    expect(await room()).toBe('tokens');
    h.cap = 1_001;
    expect(await room()).toBeNull();
  });

  it('has only the daily limit on an unlimited plan', async () => {
    h.credit.usedQuarters = 1_000_000;
    h.tokensUsed = 1_000_000_000;
    h.today = 499;
    expect(await room()).toBeNull();
    h.today = 500;
    expect(await room()).toBe('daily');
    expect(await room(501)).toBeNull();
  });

  it('holds the plan credits without packs, and causes no notice when it is refused or settled', async () => {
    h.limits = { ai_messages: 100, ai_tokens_monthly: 1_000 };
    const input = { site: 'assistant_task' as const, tokens: 10, workspaceCap: true, stopsFirst: true };
    const r = await reserveAi(ACCOUNT, 'auto-translate:1', input);
    expect(h.reserveCredits).not.toHaveBeenCalled();
    // Both inside 80% of the limit, so what it holds during the call never takes the room of a reply.
    expect(h.reserve).toHaveBeenNthCalledWith(1, expect.anything(), 'ai_credit_quarters', 'auto-translate:1', 1, 320);
    expect(h.reserve).toHaveBeenNthCalledWith(2, expect.anything(), 'ai_tokens', 'auto-translate:1', 10, 800);
    await settleAi(r, { tokens: 10, log });
    expect(h.settleCredits).toHaveBeenCalledOnce();
    h.reserve.mockResolvedValue('over_limit');
    await expect(reserveAi(ACCOUNT, 'auto-translate:2', input)).rejects.toBeInstanceOf(PlanLimitError);
    expect(h.notices).not.toHaveBeenCalled();
    expect(h.refused).not.toHaveBeenCalled();
  });
});
