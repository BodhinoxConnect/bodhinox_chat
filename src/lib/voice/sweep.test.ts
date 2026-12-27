import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accounts: [] as { account_id: string }[], calls: [] as Record<string, unknown>[], eventExists: false,
  sql: [] as { sql: string; values: unknown[] }[], contexts: [] as unknown[],
  tenantJobs: vi.fn(), job: vi.fn(), release: vi.fn(), lister: vi.fn(),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: async (s: TemplateStringsArray) => { h.lister(s.join('?')); return h.accounts; } }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (context: unknown, fn: (tx: unknown) => unknown) => {
    h.contexts.push(context);
    const note = (s: TemplateStringsArray, values: unknown[]) => { h.sql.push({ sql: s.join('?'), values }); return s.join('?'); };
    return fn({
      $queryRaw: async (s: TemplateStringsArray, ...values: unknown[]) => (note(s, values).includes('FROM voice_call_requests') ? [] : h.calls),
      $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => (note(s, values).includes('INSERT INTO voice_call_events') && h.eventExists ? 0 : 1),
    });
  },
}));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: h.tenantJobs, enqueueJob: h.job }));
vi.mock('./call-tokens', async (original) => ({ ...await original<typeof import('./call-tokens')>(), releaseCallSlot: h.release }));

import { resetVoiceSchedulesForTests, runVoiceCallsSweep, scheduleProviderRecords, scheduleVoiceSweeps } from './sweep';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-23T10:00:30.000Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000);
const call = (id: string, change: object) => ({
  id, account_id: A, channel: 'pstn', direction: 'inbound', status: 'ringing', max_call_seconds: 300, started_at: ago(1_000), answered_at: null,
  ended_at: null, last_event_at: ago(1_000), duration_seconds: null, ended_by: null, end_reason: null, ...change,
});

beforeEach(() => {
  resetVoiceSchedulesForTests();
  Object.assign(h, { accounts: [{ account_id: A }, { account_id: B }], calls: [], eventExists: false, sql: [], contexts: [] });
  vi.stubEnv('PLIVO_AUTH_ID', 'test-id');
  vi.stubEnv('PLIVO_AUTH_TOKEN', 'test-token');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('scheduling (ca1-d)', () => {
  it('queues one sweep per workspace and minute, also with voice turned off', async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    expect(await scheduleVoiceSweeps(NOW)).toBe(2);
    expect(await scheduleVoiceSweeps(NOW + 29_000)).toBe(0);
    expect(h.lister).toHaveBeenCalledTimes(1);
    expect(await scheduleVoiceSweeps(NOW + 30_000)).toBe(2);
    const slot = Math.floor(NOW / 60_000);
    expect(h.tenantJobs.mock.calls[0]).toEqual(['voice.calls_sweep', {},
      [{ tenantId: A, dedupeKey: `voice-sweep:${A}:${slot}` }, { tenantId: B, dedupeKey: `voice-sweep:${B}:${slot}` }], 2]);
  });

  it('queues the records reader every two minutes, without a workspace', async () => {
    expect(await scheduleProviderRecords(NOW)).toBe(1);
    expect(await scheduleProviderRecords(NOW + 60_000)).toBe(0);
    expect(await scheduleProviderRecords(NOW + 120_000)).toBe(1);
    expect(h.job.mock.calls[0]).toEqual(['voice.provider_records', {}, { dedupeKey: `voice-records:${Math.floor(NOW / 120_000)}`, maxAttempts: 2 }]);
  });

  it.each(['PLIVO_AUTH_ID', 'PLIVO_AUTH_TOKEN'])('queues no records reader without %s', async (name) => {
    vi.stubEnv(name, ' ');
    expect(await scheduleProviderRecords(NOW)).toBe(0);
    expect(h.job).not.toHaveBeenCalled();
  });

  it('tries the same slot again when queueing failed', async () => {
    h.tenantJobs.mockRejectedValueOnce(new Error('down'));
    h.job.mockRejectedValueOnce(new Error('down'));
    await expect(scheduleVoiceSweeps(NOW)).rejects.toThrow('down');
    await expect(scheduleProviderRecords(NOW)).rejects.toThrow('down');
    expect(await scheduleVoiceSweeps(NOW + 1_000)).toBe(2);
    expect(await scheduleProviderRecords(NOW + 1_000)).toBe(1);
  });
});

describe('runVoiceCallsSweep (ca1-d)', () => {
  const written = () => h.sql.filter((s) => s.sql.includes('UPDATE voice_calls')).map((s) => s.values);

  it('closes ringing, dialing and answered calls as unknown, never missed, and frees their slots', async () => {
    h.calls = [call('c1', {}), call('c2', { status: 'dialing', direction: 'outbound' }), call('c3', { status: 'in_progress', answered_at: ago(900), channel: 'web_test' })];
    expect(await runVoiceCallsSweep(A, new Date(NOW))).toBe(3);
    expect(h.contexts).toEqual([{ accountId: A, role: 'owner' }]);
    expect(written().map((values) => values[0])).toEqual(['unknown', 'unknown', 'unknown']);
    expect(written()[0]).toEqual(expect.arrayContaining(['sweep', 'no_word']));
    expect(h.release.mock.calls.map(([, id]) => id)).toEqual(['c1', 'c2', 'c3']);
    const event = h.sql.find((s) => s.sql.includes('INSERT INTO voice_call_events'))!;
    expect(event.values).toEqual(expect.arrayContaining([`sweep:timeout:${Math.floor(NOW / 60_000)}`, 'sweep_timeout', 'sweep']));
  });

  it('locks the calls before it decides, skips a locked one and takes at most 200', async () => {
    await runVoiceCallsSweep(A, new Date(NOW));
    const { sql, values } = h.sql[0];
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain('account_id = ?::uuid');
    // The first one is the condition "was never dialled" (outbound-settle.ts).
    expect(values.slice(1)).toEqual([A, ago(90), ago(180), ago(300), 200]);
  });

  it('leaves a call the state machine does not call late, and one already swept in this minute', async () => {
    h.calls = [call('c1', { started_at: ago(89), last_event_at: ago(89) })];
    expect(await runVoiceCallsSweep(A, new Date(NOW))).toBe(0);
    h.calls = [call('c2', {})];
    h.eventExists = true;
    expect(await runVoiceCallsSweep(A, new Date(NOW))).toBe(0);
    expect(written()).toEqual([]);
    expect(h.release).not.toHaveBeenCalled();
  });
});
