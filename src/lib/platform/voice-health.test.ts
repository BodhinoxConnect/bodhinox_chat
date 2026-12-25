// Voice health: how far Plivo's word can be trusted (judged by read_to, not by the last good check), what counts as
// "no calls", and the fixed columns the two database functions may hand on (nothing else ever reaches the page).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ summary: {} as Record<string, unknown>, problems: [] as Record<string, unknown>[], limits: [] as unknown[] }));
vi.mock('@/lib/db/prisma', () => ({
  getPrisma: vi.fn(), platformDatabaseConfigured: () => true,
  getPlatformPrisma: () => ({ $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (strings.join('').includes('crm_platform_voice_summary')) return [{ summary: h.summary }];
    h.limits.push(...values);
    return h.problems;
  } }),
}));

import { loadVoiceHealth, voiceCheckState } from './voice-health';

const NOW = new Date('2026-12-23T10:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const WINDOW = { completed: 0, missed: 0, failed: 0, unknown: 0, confirmed: 0, not_confirmed: 0, cannot_check: 0, unseen_expected: 0, unseen_other: 0,
  ambiguous: 0, settled_late: 0, disagrees: 0, duration_gap: 0, busy: 0, india_block: 0 };
const EMPTY = { read_to: null, last_ok_at: null, last_error: null, last_error_at: null, last_webhook_at: null,
  lines: { pending: 0, active: 0, paused: 0 }, live_calls: 0, last_24h: WINDOW, last_7d: WINDOW, reply_7d: { calls: 0, p50_ms: null, p95_ms: null } };
const CALL = '11111111-1111-4111-8111-111111111111';
const problem = (over: Record<string, unknown> = {}) => ({ at: new Date(ago(30)), account_id: CALL, account_name: 'Acme', kind: 'not_confirmed',
  provider_code: null, call_status: 'completed', call_id: CALL, call_uuid: null, answered: null, row_expected: null, ...over });

beforeEach(() => { h.summary = EMPTY; h.problems = []; h.limits = []; });

describe('voiceCheckState', () => {
  const state = (readTo: number | null, ok: number | null, error?: [string, number]) => voiceCheckState({
    readTo: readTo === null ? null : ago(readTo), lastOkAt: ok === null ? null : ago(ok),
    lastError: error?.[0] ?? null, lastErrorAt: error ? ago(error[1]) : null }, NOW);
  it('is not connected before the first check', () => expect(state(null, null)).toBe('not_connected'));
  it('is an error while the newest check failed, also before any good one', () => {
    expect(state(null, null, ['sign_in_failed', 1])).toBe('error');
    expect(state(3, 3, ['unavailable', 1])).toBe('error');
  });
  it('forgets an error that is older than the last good check', () => expect(state(1, 1, ['unavailable', 3])).toBe('ok'));
  it('is late when the records are over 15 minutes behind, however new the last good check is', () => {
    expect(state(15, 1)).toBe('ok');
    expect(state(16, 1)).toBe('late');
    expect(state(null, 1)).toBe('late');
  });
});

describe('loadVoiceHealth', () => {
  it('says so when there is nothing: not connected, no calls', async () => {
    expect(await loadVoiceHealth(NOW)).toMatchObject({ check: 'not_connected', hasCalls: false, problems: [], truncated: false });
  });

  it.each([
    ['a live call', { ...EMPTY, live_calls: 1 }],
    ['a call this week', { ...EMPTY, last_7d: { ...WINDOW, missed: 1 } }],
    ['a call we missed', { ...EMPTY, last_7d: { ...WINDOW, unseen_other: 1 } }],
  ])('has calls with %s', async (_name, summary) => {
    h.summary = summary;
    expect((await loadVoiceHealth(NOW)).hasCalls).toBe(true);
  });

  it('maps every count of the summary to its own field, and times to ISO', async () => {
    const counts = Object.fromEntries(Object.keys(WINDOW).map((key, i) => [key, i + 1]));
    h.summary = { ...EMPTY, read_to: '2026-12-23T09:58:00.123456+00:00', last_ok_at: '2026-12-23T15:29:00+05:30', lines: { pending: 1, active: 2, paused: 3 },
      last_24h: counts, reply_7d: { calls: 4, p50_ms: 850, p95_ms: 2100 } };
    const { summary, check } = await loadVoiceHealth(NOW);
    expect(check).toBe('ok');
    expect(summary).toMatchObject({ readTo: '2026-12-23T09:58:00.123Z', lastOkAt: '2026-12-23T09:59:00.000Z', lines: { pending: 1, active: 2, paused: 3 },
      reply: { calls: 4, p50Ms: 850, p95Ms: 2100 } });
    expect(summary.day).toEqual({ completed: 1, missed: 2, failed: 3, unknown: 4, confirmed: 5, notConfirmed: 6, cannotCheck: 7, unseenExpected: 8,
      unseenOther: 9, ambiguous: 10, settledLater: 11, disagrees: 12, durationGap: 13, busy: 14, indiaBlock: 15 });
  });

  it('hands on fixed columns only: an unexpected column or kind never reaches the reply', async () => {
    h.problems = [problem({ caller_number: '919800000001', line_number: '918000000002' }), problem({ kind: 'something_new' }),
      problem({ kind: 'unseen', call_id: null, call_status: null, call_uuid: 'abcd-1234', provider_code: 4000, answered: true, row_expected: true })];
    const result = await loadVoiceHealth(NOW);
    expect(result.problems.map((p) => p.kind)).toEqual(['not_confirmed', 'unseen']);
    expect(result.problems[1]).toEqual({ at: ago(30), accountId: CALL, accountName: 'Acme', kind: 'unseen', providerCode: 4000, callUuid: 'abcd-1234',
      answered: true, rowExpected: true, callStatus: null, callId: null });
    expect(JSON.stringify(result)).not.toMatch(/9198|9180|number/i);
    expect(result.hasCalls).toBe(true);
  });

  it('asks for 100 problems and says when the list is full', async () => {
    h.problems = Array.from({ length: 100 }, () => problem());
    expect((await loadVoiceHealth(NOW)).truncated).toBe(true);
    expect(h.limits).toEqual([100]);
  });
});
