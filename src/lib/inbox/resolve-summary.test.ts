// v3.0-a: the summary note job without a database: its id, its text, and that a switched-off or failed run writes
// nothing and logs no customer text.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ queries: [] as string[], runAiTask: vi.fn(), loadTranscript: vi.fn() }));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, run: (tx: unknown) => unknown) => run({
    $queryRaw: async (parts: TemplateStringsArray) => {
      const sql = parts.join('?');
      h.queries.push(sql);
      if (sql.includes('default_language')) return [{ default_language: 'es' }];
      return [{ current: true, wanted: true, written: false, user_id: '22222222-2222-4222-8222-222222222222', role: 'agent' }];
    },
    $executeRaw: async (parts: TemplateStringsArray) => { h.queries.push(parts.join('?')); return 1; },
  }),
}));
vi.mock('@/lib/ai/task', () => ({ runAiTask: h.runAiTask }));
vi.mock('@/lib/ai/context-providers', () => ({ loadContext: async () => ({ blocks: [] }) }));
vi.mock('@/lib/ai/context-providers/conversation', () => ({
  loadTranscript: h.loadTranscript,
  transcriptBlock: () => ({ source: 'customer', label: 'transcript', text: 'SECRET-TRANSCRIPT' }),
}));

import { NOTE_BODY_MAX } from './notes';
import { handleResolveSummaryJob, promptLanguage, summaryNoteBody, summaryNoteId } from './resolve-summary';

const A = '11111111-1111-4111-8111-111111111111', C = '33333333-3333-4333-8333-333333333333', D = '44444444-4444-4444-8444-444444444444';
const messages = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `m${i}`, sender: 'customer', text: 'SECRET-TRANSCRIPT', at: '' }));
const inserts = () => h.queries.filter((sql) => sql.includes('INSERT INTO conversation_notes'));

describe('summaryNoteId', () => {
  it('is a valid uuid, the same for the same resolve and another for any other', () => {
    const id = summaryNoteId(A, C, 0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(summaryNoteId(A, C, 0)).toBe(id);
    expect(new Set([id, summaryNoteId(A, C, 1), summaryNoteId(A, D, 0), summaryNoteId(D, C, 0)]).size).toBe(4);
  });
});

describe('summaryNoteBody', () => {
  it('starts with the heading, keeps three steps and never passes the note limit', () => {
    expect(summaryNoteBody('AI summary', { summary: 'Asked for a refund.', nextSteps: ['a', 'b', 'c', 'd'] }))
      .toBe('AI summary\nAsked for a refund.\n- a\n- b\n- c');
    expect(summaryNoteBody('AI summary', { summary: 'Done.', nextSteps: [] })).toBe('AI summary\nDone.');
    expect(summaryNoteBody('AI summary', { summary: 'x'.repeat(NOTE_BODY_MAX), nextSteps: ['a'] })).toHaveLength(NOTE_BODY_MAX);
  });
  it('names the workspace language for the prompt', () => {
    expect([promptLanguage('en'), promptLanguage('pt'), promptLanguage('hi')]).toEqual(['English', 'Portuguese', 'Hindi']);
  });
});

describe('handleResolveSummaryJob', () => {
  const logs: unknown[][] = [];
  beforeEach(() => {
    h.queries.length = 0;
    logs.length = 0;
    h.runAiTask.mockReset().mockResolvedValue({ ok: true, value: { summary: 'SECRET-SUMMARY', nextSteps: [] } });
    h.loadTranscript.mockReset().mockResolvedValue({ messages: messages(6) });
    vi.stubEnv('RESOLVE_SUMMARY_ENABLED', 'true');
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args); });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    expect(JSON.stringify(logs)).not.toContain('SECRET');
  });

  it('asks once, in the workspace language, metered per resolve, and writes the note', async () => {
    await handleResolveSummaryJob(A, { conversationId: C, cycle: 2 });
    expect(h.runAiTask).toHaveBeenCalledTimes(1);
    expect(h.runAiTask.mock.calls[0][0]).toMatchObject({ feature: 'summary', audience: 'staff', sourceKey: `resolve-summary:${C}:2` });
    expect(h.runAiTask.mock.calls[0][0].system).toContain('Write in Spanish.');
    expect(inserts()).toHaveLength(1);
  });
  it('does nothing at all while the switch is off', async () => {
    vi.stubEnv('RESOLVE_SUMMARY_ENABLED', '');
    await handleResolveSummaryJob(A, { conversationId: C, cycle: 0 });
    expect(h.queries).toEqual([]);
    expect(h.runAiTask).not.toHaveBeenCalled();
  });
  it('writes no note and does not throw when the AI cannot answer', async () => {
    h.runAiTask.mockResolvedValue({ ok: false, reason: 'quota', guardFlags: [] });
    await handleResolveSummaryJob(A, { conversationId: C, cycle: 0 });
    expect(inserts()).toEqual([]);
  });
  it.each([['short', { messages: messages(5) }], ['no longer visible', null]])('does not ask for a chat that is %s', async (_name, transcript) => {
    h.loadTranscript.mockResolvedValue(transcript);
    await handleResolveSummaryJob(A, { conversationId: C, cycle: 0 });
    expect(h.runAiTask).not.toHaveBeenCalled();
    expect(inserts()).toEqual([]);
  });
});
