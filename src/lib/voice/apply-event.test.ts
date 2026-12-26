// One event, stored once, with its change to the call. The SQL itself runs in internal-api.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { VoiceEvent } from '@/lib/voice/state';
import { applyVoiceEvent } from './apply-event';
import type { LockedCall } from './call-tokens';

const now = new Date('2026-12-23T10:05:00Z'), start = new Date('2026-12-23T10:00:00Z');
const call: LockedCall = {
  id: 'call', account_id: 'acc', channel: 'web_test', purpose: 'inbound', line_id: null, agent_id: null, contact_id: null, livekit_call_id: 'app_x',
  created_at: start, direction: 'inbound', max_call_seconds: 300, status: 'ringing', started_at: start, answered_at: null, ended_at: null,
  last_event_at: start, duration_seconds: null, ended_by: null, end_reason: null,
};
let writes: { sql: string; values: unknown[] }[], isNew: boolean, told: number;
const tx = { $queryRaw: async (sql: TemplateStringsArray) => {
  if (sql.join('').includes('emit_domain_event(')) told += 1;
  return [];
}, $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
  writes.push({ sql: sql.join('?'), values });
  return isNew ? 1 : 0;
} } as unknown as TenantTransaction;
const apply = (event: VoiceEvent, options: object = {}, from = call) => applyVoiceEvent(tx, from, event, { key: 'app:x', source: 'app', now, ...options });

beforeEach(() => { writes = []; isNew = true; told = 0; });
afterEach(() => vi.unstubAllEnvs());

describe('applyVoiceEvent', () => {
  it('stores the event, writes the new state and returns the call as it is now', async () => {
    const result = await apply({ type: 'failed', at: now, code: 'plan_off' }, { key: 'app:claim_refused', kind: 'claim_refused' });
    expect(result).toMatchObject({ stored: true, transition: { becameFinal: true }, call: { id: 'call', channel: 'web_test', status: 'failed', end_reason: 'plan_off', ended_at: now } });
    // The last three: the money held for an ended call (ca3-a), in a savepoint.
    expect(writes.map((w) => w.sql.slice(0, 18))).toEqual(['INSERT INTO voice_', 'UPDATE voice_calls', 'SAVEPOINT voice_wa', 'INSERT INTO jobs(t', 'RELEASE SAVEPOINT ']);
    expect(writes[0].values).toEqual(['acc', 'call', 'app:claim_refused', 'claim_refused', 'app', 'plan_off', null, true, now]);
    expect(writes[1].values.slice(-2)).toEqual(['acc', 'call']);
  });
  it('writes all eight columns of the state', async () => {
    const { transition } = await apply({ type: 'ended', at: now, by: 'caller', reason: 'silence', answeredAt: start, durationSeconds: 40 });
    const set = /SET ([\s\S]*?)\s+WHERE/.exec(writes[1].sql)![1];
    const columns = [...set.matchAll(/(\w+) = \?/g)].map((m) => m[1]);
    expect(Object.fromEntries(columns.map((name, i) => [name, writes[1].values[i]]))).toEqual(transition!.patch);
    expect(columns).toHaveLength(8);
  });
  it('tells webhooks and the CRM of an end only, and nothing while AI calling is off (ca2-e)', async () => {
    const end = { type: 'ended', at: now, by: 'caller', reason: 'silence', answeredAt: start, durationSeconds: 40 } as const;
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    await apply(end);
    expect(told).toBe(0);
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    await apply({ type: 'answered', at: now });
    expect(told).toBe(0);
    await apply(end);
    expect(told).toBe(1);
  });
  it('changes nothing for a key the call already has, whatever the repeat says', async () => {
    isNew = false;
    expect(await apply({ type: 'answered', at: now })).toEqual({ stored: false, transition: null, call });
    expect(writes).toHaveLength(1);
  });
  it('stores an event that changes nothing as not applied, and leaves the call alone', async () => {
    const done = { ...call, status: 'missed' as const, ended_at: now };
    expect(await apply({ type: 'answered', at: now }, { code: 'late', valueMs: 7 }, done)).toEqual({ stored: true, transition: null, call: done });
    expect(writes).toHaveLength(1);
    expect(writes[0].values.slice(3)).toEqual(['answered', 'app', 'late', 7, false, now]);
  });
  it('takes the code of an end from its reason', async () => {
    await apply({ type: 'ended', at: now, by: 'caller', reason: 'silence', answeredAt: null, durationSeconds: null });
    expect(writes[0].values[5]).toBe('silence');
  });
});
