// The voice.status job run against a small stand-in for the database, so the real job, ca1-b's applyVoiceEvent and
// endCallTokens and ca1-a's state machine run together. The stand-in answers each statement of provider-status.ts by its
// text; what the SQL itself does (locks, row security, the CHECKs) is proved in provider-status.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tenant: null as string | null,
  tenants: [] as string[],
  receipts: new Map<string, Record<string, unknown>>(),
  calls: new Map<string, Record<string, unknown>>(),
  lines: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
  jobs: [] as Record<string, unknown>[],
  told: [] as { status: unknown; proven: boolean }[],
  tokensEnded: [] as string[],
  tokensRevoked: 0,
  untenanted: [] as string[],
}));

const text = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ');
const ms = (value: unknown) => (value as Date).getTime();

/** A call the fake shows only to its own workspace, like row security does. */
const visible = (id: unknown): Row | undefined => {
  const call = h.calls.get(String(id));
  return call && call.account_id === h.tenant ? call : undefined;
};
const candidate = (c: Row) => ({
  id: c.id, channel: c.channel, status: c.status, started_at: c.started_at, answered_at: c.answered_at, ended_at: c.ended_at, ended_by: c.ended_by,
  provider_confirmed_at: c.provider_confirmed_at, remote_phone: c.remote_phone, has_contact: c.contact_phone !== undefined && c.contact_id !== null,
  contact_phone: c.contact_phone ?? null, posting: c.posting, duration_seconds: c.duration_seconds, fallback: c.fallback ?? null,
});

async function query(strings: TemplateStringsArray, ...v: unknown[]): Promise<Row[]> {
  const sql = text(strings);
  if (sql.includes('FROM voice_calls') && h.tenant === null) h.untenanted.push(sql);
  if (sql.includes('FROM voice_webhook_receipts WHERE id = ?')) { const r = h.receipts.get(String(v[0])); return r ? [{ ...r }] : []; }
  if (sql.includes('crm_voice_line_for_provider')) return h.lines.filter((l) => l.number === v[0]).map((l) => ({ account_id: l.account_id, line_id: l.line_id, line_status: l.line_status }));
  if (sql.includes('SELECT DISTINCT call_id::text FROM voice_webhook_receipts'))
    return [...new Set([...h.receipts.values()].filter((r) => r.call_uuid === v[0] && r.id !== v[1] && r.call_id).map((r) => r.call_id))].map((call_id) => ({ call_id }));
  if (sql.includes('SELECT 1 FROM voice_calls WHERE account_id = ?::uuid AND line_id = ?::uuid'))
    return [...h.calls.values()].filter((c) => c.account_id === h.tenant && c.account_id === v[0] && c.line_id === v[1]).slice(0, 1);
  if (sql.includes('provider_call_id = ?')) return [...h.calls.values()].filter((c) => c.account_id === h.tenant && c.account_id === v[0] && c.provider_call_id === v[1] && c.channel === 'pstn').map((c) => ({ id: c.id }));
  // callEndedTx (ca2-e): the call as it is when webhooks and the CRM are told. The statement's own rule runs in call-ended.integration.test.ts.
  if (sql.includes('emit_domain_event(')) { const c = visible(v[2]); h.told.push({ status: c?.status, proven: !!c?.provider_confirmed_at }); return []; }
  // ca3-c: no request to phone somebody belongs to a call that came in.
  if (sql.includes('FROM voice_call_requests')) return [];
  if (sql.includes('FROM voice_calls c')) {
    const filter = v[1] as { sql: string; values: unknown[] };
    const mine = [...h.calls.values()].filter((c) => c.account_id === h.tenant && c.account_id === v[0]);
    if (filter.sql.includes('c.id =')) return mine.filter((c) => c.id === filter.values[0]).map(candidate);
    const [lineId, uuid, from, to] = filter.values;
    const linked = (c: Row) => [...h.receipts.values()].some((r) => r.call_id === c.id && r.call_uuid !== uuid);
    return mine.filter((c) => !linked(c) && c.line_id === lineId && c.channel === 'pstn' && c.direction === 'inbound' && c.provider_confirmed_at === null && ms(c.started_at) >= ms(from) && ms(c.started_at) <= ms(to)).map(candidate);
  }
  if (sql.includes("WHERE outcome IN ('waiting', 'ambiguous') AND call_id IS NULL"))
    return [...h.receipts.values()].filter((r) => (r.outcome === 'waiting' || r.outcome === 'ambiguous') && !r.call_id && r.direction === 'inbound' && r.line_number === v[0] && r.call_uuid !== v[1]
      && ms(r.initiated_at) >= ms(v[2]) && ms(r.initiated_at) <= ms(v[3])).map((r) => ({ ...r }));
  if (sql.includes('WHERE call_id = ?::uuid AND call_uuid <> ?')) return [...h.receipts.values()].filter((r) => r.call_id === v[0] && r.call_uuid !== v[1]).map((r) => ({ id: r.id }));
  // removedCall: the note a removed call leaves (removed-calls.ts).
  if (sql.includes('t.call_uuid = t.call_id::text')) {
    const [line, from, to, uuid] = v, all = [...h.receipts.values()];
    return all.filter((t) => t.outcome === 'erased' && t.call_uuid === t.call_id && t.line_number === line && ms(t.initiated_at) >= ms(from) && ms(t.initiated_at) <= ms(to)
      && !all.some((o) => o.call_id === t.call_id && o.id !== t.id && o.call_uuid !== uuid)).map((t) => ({ call_id: t.call_id }));
  }
  // No report of a call out is linked here: outbound-dial.integration.test.ts has those.
  if (sql.includes('SET call_id = t.call_id')) return [];
  // The contact of the call, locked before it.
  if (sql.includes('SELECT contact_id::text FROM voice_calls')) { const c = visible(v[1]); return c && c.account_id === v[0] ? [{ contact_id: c.contact_id }] : []; }
  if (sql.includes('SELECT 1 FROM contacts')) return [];
  // lockCall (ca1-b).
  if (sql.includes('FROM voice_calls WHERE id=?::uuid FOR UPDATE')) { const c = visible(v[0]); return c ? [{ ...c }] : []; }
  throw new Error(`the stand-in does not know this query: ${sql.slice(0, 90)}`);
}

async function execute(strings: TemplateStringsArray, ...v: unknown[]): Promise<number> {
  const sql = text(strings);
  if (sql.includes('UPDATE voice_webhook_receipts SET outcome = ?')) {
    const [outcome, lineId, callId, id] = v, r = h.receipts.get(String(id));
    if (!r || r.outcome !== 'waiting') return 0;
    Object.assign(r, { outcome, processed_at: new Date(), caller_number: null, line_id: lineId ?? r.line_id, call_id: callId ?? r.call_id });
    return 1;
  }
  if (sql.includes('UPDATE voice_webhook_receipts SET line_id = ?')) {
    const [lineId, expected, id] = v, r = h.receipts.get(String(id));
    if (!r || r.outcome !== 'waiting' || r.row_expected !== null) return 0;
    Object.assign(r, { line_id: lineId, row_expected: expected });
    return 1;
  }
  if (sql.includes('UPDATE voice_webhook_receipts SET looks = ?')) {
    const [looks, callId, id, look] = v, r = h.receipts.get(String(id));
    if (!r || r.outcome !== 'waiting' || r.looks !== look) return 0;
    Object.assign(r, { looks, call_id: callId ?? r.call_id });
    return 1;
  }
  // The calling balance (ca3-a) runs in wallet/settle.integration.test.ts.
  if (sql.includes('voice_wallet')) return 0;
  if (sql.includes('INSERT INTO jobs')) {
    const [type, payload, dedupe_key, max_attempts, lane_key, run_at] = v;
    if (h.jobs.some((j) => j.dedupe_key === dedupe_key)) return 0;
    h.jobs.push({ type, payload: JSON.parse(String(payload)), dedupe_key, max_attempts, lane_key, run_at });
    return 1;
  }
  if (sql.includes('UPDATE voice_calls SET provider_confirmed_at = CASE WHEN ?')) {
    const [proven, duration, accountId, id] = v, c = visible(id);
    if (!c || c.account_id !== accountId) return 0;
    if (proven) c.provider_confirmed_at ??= new Date();
    c.provider_duration_seconds ??= duration;
    return 1;
  }
  // applyVoiceEvent (ca1-b).
  if (sql.includes('INSERT INTO voice_call_events')) {
    const [account_id, call_id, event_key, kind, source, code, , applied, occurred_at] = v;
    if (h.events.some((e) => e.call_id === call_id && e.event_key === event_key)) return 0;
    h.events.push({ account_id, call_id, event_key, kind, source, code, applied, occurred_at });
    return 1;
  }
  if (sql.includes('UPDATE voice_calls SET status = ?')) {
    const [status, started_at, answered_at, ended_at, last_event_at, duration_seconds, ended_by, end_reason, , id] = v, c = visible(id);
    if (!c) return 0;
    Object.assign(c, { status, started_at, answered_at, ended_at, last_event_at, duration_seconds, ended_by, end_reason });
    return 1;
  }
  // endCallTokens / revokeCallTokens (ca1-b).
  if (sql.includes('UPDATE voice_call_tokens SET finished_at')) { h.tokensEnded.push(String(v[0])); return 1; }
  if (sql.includes('UPDATE voice_call_tokens SET revoked_at')) { h.tokensRevoked += 1; return 1; }
  throw new Error(`the stand-in does not know this statement: ${sql.slice(0, 90)}`);
}

const db = { $queryRaw: query, $executeRaw: execute };
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => db }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (context: { accountId: string }, work: (tx: unknown) => Promise<unknown>, client: unknown) => {
    if (client !== db) throw new Error('voice.status must use the worker client');
    h.tenant = context.accountId;
    h.tenants.push(context.accountId);
    try { return await work(db); } finally { h.tenant = null; }
  },
}));

import { runVoiceStatus } from './provider-status';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LINE_A = 'a1111111-1111-4111-8111-111111111111', LINE_B = 'b1111111-1111-4111-8111-111111111111';
const NUMBER = '918012345678', CALLER = '919812345678';
const PLIVO_ID = '90b6eb07-796c-4d86-a4fd-44ed11667ddb';
let n = 0;
const id = (prefix: string) => `${prefix}${String(++n).padStart(7, '0')}-0000-4000-8000-000000000000`;
/** Seconds before now. */
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

/** Plivo: a call that rang 30 minutes ago, was answered after 8 s and lasted 60 s. */
function receipt(change: Row = {}): string {
  const row: Row = {
    id: id('e'), source: 'record', call_uuid: PLIVO_ID, direction: 'inbound', line_number: NUMBER, caller_number: CALLER,
    initiated_at: ago(1800), answered_at: ago(1792), ended_at: ago(1732), duration_seconds: 60, hangup_code: 4000, outcome: 'waiting',
    row_expected: null, looks: 0, line_id: null, call_id: null, processed_at: null, ...change,
  };
  h.receipts.set(String(row.id), row);
  return String(row.id);
}
/** Ours: the same call, finished by the caller. */
function call(change: Row = {}): string {
  const row: Row = {
    id: id('c'), account_id: A, channel: 'pstn', direction: 'inbound', purpose: 'inbound', status: 'completed', line_id: LINE_A, agent_id: null, contact_id: null,
    livekit_call_id: 'SCL_x', provider_call_id: null, max_call_seconds: 300, started_at: ago(1797), answered_at: ago(1791), ended_at: ago(1731),
    last_event_at: ago(1731), duration_seconds: 60, ended_by: 'caller', end_reason: 'caller_hung_up', created_at: ago(1797), remote_phone: CALLER,
    provider_confirmed_at: null, provider_duration_seconds: null, posting: false, ...change,
  };
  h.calls.set(String(row.id), row);
  return String(row.id);
}
const R = (receiptId: string) => h.receipts.get(receiptId)!;
const C = (callId: string) => h.calls.get(callId)!;
const run = (receiptId: string, look = 0) => runVoiceStatus({ receiptId, look });
/** Runs every look that was queued for the receipt, as the queue would. */
async function runAllLooks(receiptId: string): Promise<number> {
  let looks = 0;
  for (let look = 0; look <= 4; look += 1) {
    if (look > 0 && !h.jobs.some((j) => j.dedupe_key === `voice-status:${receiptId}:${look}`)) break;
    await run(receiptId, look);
    looks += 1;
  }
  return looks;
}

beforeEach(() => {
  Object.assign(h, { tenant: null, tenants: [], lines: [{ number: NUMBER, account_id: A, line_id: LINE_A, line_status: 'active' }], events: [], jobs: [], told: [], tokensEnded: [], tokensRevoked: 0, untenanted: [] });
  h.receipts.clear();
  h.calls.clear();
  vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
  vi.stubEnv('AI_ENABLED', 'true');
});

describe('step 1: the line', () => {
  it('ends an outbound record without opening a workspace', async () => {
    const r = receipt({ direction: 'outbound', caller_number: null });
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'outbound', caller_number: null });
    expect(h.tenants).toEqual([]);
  });

  it('ends a report for a number that is not ours as no_line, opens no workspace and clears the caller', async () => {
    const other = receipt({ line_number: '918099999999' }), none = receipt({ line_number: null, call_uuid: 'other-call-1' });
    call();
    await run(other);
    await run(none);
    expect(R(other)).toMatchObject({ outcome: 'no_line', caller_number: null, call_id: null });
    expect(R(none)).toMatchObject({ outcome: 'no_line', caller_number: null });
    expect(h.tenants).toEqual([]);
    expect(h.untenanted).toEqual([]);
  });

  it('is ambiguous when two workspaces held the number at that time', async () => {
    h.lines.push({ number: NUMBER, account_id: B, line_id: LINE_B, line_status: 'active' });
    const r = receipt();
    await run(r);
    expect(R(r).outcome).toBe('ambiguous');
    expect(h.tenants).toEqual([]);
  });

  it('ends a call to a pending line as not_active, with the line', async () => {
    h.lines[0].line_status = 'pending';
    const r = receipt();
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'not_active', line_id: LINE_A, caller_number: null });
    // Only to see that it has no calls.
    expect(h.tenants).toEqual([A]);
    expect(h.jobs).toEqual([]);
  });

  it('confirms a call of a line that is pending again because it got another trunk (ca3-b)', async () => {
    h.lines[0].line_status = 'pending';
    const c = call(), r = receipt();
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'matched', call_id: c });
    expect(C(c).provider_confirmed_at).not.toBeNull();
  });

  it('decides row_expected once, at the first look', async () => {
    const answered = receipt(), short = receipt({ call_uuid: 'short-call-1', answered_at: null, duration_seconds: 0, ended_at: ago(1795) });
    const long = receipt({ call_uuid: 'long-call-01', answered_at: null, duration_seconds: 0, ended_at: ago(1780) });
    await run(answered); await run(short); await run(long);
    expect([R(answered).row_expected, R(short).row_expected, R(long).row_expected]).toEqual([true, false, true]);
    expect(R(short).line_id).toBe(LINE_A);
    // Voice is turned off later: what was decided stays.
    vi.stubEnv('VOICE_AGENT_ENABLED', 'false');
    await run(long, 1);
    expect(R(long).row_expected).toBe(true);
  });

  it('expects no row for an unanswered call while voice is off or the line is paused', async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'false');
    const off = receipt({ answered_at: null, duration_seconds: 0, ended_at: ago(1770) });
    await run(off);
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    vi.stubEnv('AI_ENABLED', 'false');
    const aiOff = receipt({ call_uuid: 'ai-off-call1', answered_at: null, duration_seconds: 0, ended_at: ago(1770) });
    await run(aiOff);
    vi.stubEnv('AI_ENABLED', 'true');
    h.lines[0].line_status = 'paused';
    const paused = receipt({ call_uuid: 'paused-call1', answered_at: null, duration_seconds: 0, ended_at: ago(1770) });
    await run(paused);
    expect([R(off).row_expected, R(aiOff).row_expected, R(paused).row_expected]).toEqual([false, false, false]);
  });
});

describe('a matched call', () => {
  it('rule b: confirms the call that carries Plivo\'s id, once, and stores Plivo\'s duration beside ours', async () => {
    const c = call({ provider_call_id: PLIVO_ID, remote_phone: null }), r = receipt({ duration_seconds: 62 });
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'matched', call_id: c, caller_number: null });
    expect(R(r).processed_at).toBeInstanceOf(Date);
    expect(C(c)).toMatchObject({ status: 'completed', ended_by: 'caller', end_reason: 'caller_hung_up', duration_seconds: 60, provider_duration_seconds: 62 });
    expect(C(c).provider_confirmed_at).toBeInstanceOf(Date);
    expect(h.events).toEqual([expect.objectContaining({ call_id: c, event_key: `plivo:${PLIVO_ID}:ended`, kind: 'ended', source: 'provider', code: 'plivo_4000', applied: false })]);
    expect(h.tokensEnded).toEqual([c]);
    expect(h.tokensRevoked).toBe(0);
    expect(h.tenants).toEqual([A]);
    expect(h.jobs).toEqual([]);
    // ca2-e: the call had ended long before, and is told once its proof is stored.
    expect(h.told).toEqual([{ status: 'completed', proven: true }]);
  });

  it('rule c: confirms by line, caller and time, and never writes provider_call_id', async () => {
    const c = call(), r = receipt();
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'matched', call_id: c });
    expect(C(c).provider_call_id).toBeNull();
    expect(C(c).provider_confirmed_at).toBeInstanceOf(Date);
  });

  it('the same job twice changes nothing more', async () => {
    const c = call(), r = receipt();
    await run(r);
    const confirmedAt = C(c).provider_confirmed_at, before = JSON.stringify([R(r), C(c), h.events, h.jobs]);
    await run(r);
    await run(r, 1);
    expect(JSON.stringify([R(r), C(c), h.events, h.jobs])).toBe(before);
    expect(C(c).provider_confirmed_at).toBe(confirmedAt);
  });

  it('webhook then record, and record then webhook: one confirmation, one event, the same row', async () => {
    for (const order of [['webhook', 'record'], ['record', 'webhook']]) {
      h.receipts.clear(); h.calls.clear(); h.events.length = 0;
      const c = call(), [first, second] = order.map((source) => receipt({ source }));
      await run(first);
      const confirmedAt = C(c).provider_confirmed_at, row = JSON.stringify(C(c));
      await run(second);
      expect([R(first).outcome, R(second).outcome]).toEqual(['matched', 'matched']);
      expect(R(second).call_id).toBe(c);
      expect(C(c).provider_confirmed_at).toBe(confirmedAt);
      expect(JSON.stringify(C(c))).toBe(row);
      expect(h.events).toHaveLength(1);
    }
  });

  it('shows a disagreement instead of changing a final state', async () => {
    const refused = call({ status: 'missed', answered_at: null, ended_at: ago(1796), duration_seconds: null, ended_by: 'app', end_reason: 'line_paused' });
    const r = receipt();
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'disagrees', call_id: refused });
    expect(C(refused)).toMatchObject({ status: 'missed', end_reason: 'line_paused', answered_at: null });
    expect(C(refused).provider_confirmed_at).toBeInstanceOf(Date);
  });

  it('shows a duration gap', async () => {
    const c = call(), r = receipt({ duration_seconds: 75 });
    await run(r);
    expect(R(r).outcome).toBe('duration_gap');
    expect(C(c)).toMatchObject({ duration_seconds: 60, provider_duration_seconds: 75 });
  });

  it('settles a swept call whose finish never came, by rule c, and ends its tokens', async () => {
    const c = call({ status: 'unknown', ended_at: ago(900), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
    const r = receipt();
    await run(r);
    expect(R(r).outcome).toBe('matched');
    expect(C(c)).toMatchObject({ status: 'completed', ended_by: 'provider', end_reason: 'provider_ended', duration_seconds: null, provider_duration_seconds: 60 });
    expect(ms(C(c).ended_at)).toBe(ms(R(r).ended_at));
    expect(h.events[0]).toMatchObject({ applied: true, kind: 'ended' });
    expect(h.tokensEnded).toEqual([c]);
  });

  it('fails a call Plivo blocked for leaving India, with the number only on the event', async () => {
    const c = call({ status: 'unknown', answered_at: null, ended_at: ago(900), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
    const r = receipt({ hangup_code: 4590, answered_at: null, duration_seconds: 0, ended_at: ago(1790) });
    await run(r);
    expect(C(c)).toMatchObject({ status: 'failed', end_reason: 'media_left_india', ended_by: 'provider' });
    expect(h.events[0]).toMatchObject({ kind: 'failed', code: 'plivo_4590', applied: true });
  });
});

describe('a live call', () => {
  const live = { status: 'in_progress', ended_at: null, ended_by: null, end_reason: null, duration_seconds: null };

  it('waits for our own finish while Plivo\'s end is fresh: confirmed and linked now, ended later', async () => {
    const c = call({ ...live, provider_call_id: PLIVO_ID, started_at: ago(100), answered_at: ago(92), posting: true });
    const r = receipt({ initiated_at: ago(103), answered_at: ago(93), ended_at: ago(30) });
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'waiting', call_id: c, looks: 1, caller_number: CALLER });
    expect(C(c)).toMatchObject({ status: 'in_progress', provider_duration_seconds: 60 });
    expect(C(c).provider_confirmed_at).toBeInstanceOf(Date);
    expect(h.events).toEqual([]);
    expect(h.tokensEnded).toEqual([]);
    expect(h.jobs).toEqual([expect.objectContaining({ type: 'voice.status', payload: { receiptId: r, look: 1 }, dedupe_key: `voice-status:${r}:1`, lane_key: `voice:${PLIVO_ID}` })]);
    expect(ms(h.jobs[0].run_at) - Date.now()).toBeGreaterThan(55_000);
  });

  it('keeps the reason of a finish that arrives during the wait, and is confirmed', async () => {
    const c = call({ ...live, provider_call_id: PLIVO_ID, started_at: ago(100), answered_at: ago(92), posting: true });
    const r = receipt({ initiated_at: ago(103), answered_at: ago(93), ended_at: ago(30) });
    await run(r);
    // ca1-b's finish, as its route would store it.
    Object.assign(C(c), { status: 'completed', ended_at: ago(29), ended_by: 'agent', end_reason: 'goodbye', duration_seconds: 63, posting: false });
    await run(r, 1);
    expect(R(r)).toMatchObject({ outcome: 'matched', call_id: c, caller_number: null });
    expect(C(c)).toMatchObject({ status: 'completed', ended_by: 'agent', end_reason: 'goodbye', duration_seconds: 63 });
    expect(h.events).toEqual([expect.objectContaining({ applied: false })]);
  });

  it('completes the call with Plivo\'s end when the finish never comes', async () => {
    const c = call({ ...live, provider_call_id: PLIVO_ID, started_at: ago(400), answered_at: ago(392), posting: false });
    const r = receipt({ initiated_at: ago(403), answered_at: ago(393), ended_at: ago(333) });
    await run(r);
    expect(R(r).outcome).toBe('matched');
    expect(C(c)).toMatchObject({ status: 'completed', ended_by: 'provider', end_reason: 'provider_ended' });
    expect(h.tokensEnded).toEqual([c]);
  });

  it('ids different: waits while our service still posts, then completes the call once it stopped', async () => {
    const c = call({ ...live, started_at: ago(400), answered_at: ago(392), posting: true });
    const r = receipt({ initiated_at: ago(403), answered_at: ago(393), ended_at: ago(333) });
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'waiting', looks: 1, call_id: null });
    expect(C(c).provider_confirmed_at).toBeNull();
    C(c).posting = false;
    await run(r, 1);
    expect(R(r)).toMatchObject({ outcome: 'matched', call_id: c });
    expect(C(c)).toMatchObject({ status: 'completed', ended_by: 'provider' });
  });

  it('Plivo says unanswered while our call is in progress: disagrees, the call, its slot and its tokens stay', async () => {
    const c = call({ ...live, provider_call_id: PLIVO_ID, started_at: ago(400), answered_at: ago(392), posting: true });
    const r = receipt({ initiated_at: ago(403), answered_at: null, duration_seconds: 0, ended_at: ago(380) });
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'disagrees', call_id: c });
    expect(C(c)).toMatchObject({ status: 'in_progress', ended_at: null, posting: true, provider_confirmed_at: null });
    expect(h.events).toEqual([expect.objectContaining({ kind: 'not_answered', applied: false })]);
    expect(h.tokensEnded).toEqual([]);
    expect(h.tokensRevoked).toBe(0);
  });
});

describe('an invented conversation on top of a real ring', () => {
  // Whoever holds the voice service's secret rings the line, hangs up, and posts a conversation nobody had.
  const rang = { initiated_at: ago(1800), answered_at: null, duration_seconds: 0, ended_at: ago(1792) };

  it.each([['Plivo\'s id', { provider_call_id: PLIVO_ID }], ['line, caller and time', {}]])('matched by %s: disagrees, and is not confirmed', async (_name, how) => {
    const c = call({ started_at: ago(1799), answered_at: ago(1794), ended_at: ago(1780), duration_seconds: 14, ...how }), r = receipt(rang);
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'disagrees', call_id: c, caller_number: null });
    expect(C(c)).toMatchObject({ status: 'completed', provider_confirmed_at: null, provider_duration_seconds: 0 });
    // The webhook of the same Plivo call says the same.
    await run(receipt({ ...rang, source: 'webhook' }));
    expect(C(c).provider_confirmed_at).toBeNull();
  });

  it('is not confirmed either when it is posted after the first look found the call still ringing', async () => {
    const c = call({ status: 'ringing', provider_call_id: PLIVO_ID, started_at: ago(40), answered_at: null, ended_at: null, ended_by: null, end_reason: null, duration_seconds: null, posting: true });
    const r = receipt({ ...rang, initiated_at: ago(41), ended_at: ago(33) });
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'waiting', call_id: c });
    expect(C(c).provider_confirmed_at).toBeNull();
    Object.assign(C(c), { status: 'completed', answered_at: ago(34), ended_at: ago(5), ended_by: 'caller', duration_seconds: 29, posting: false });
    await run(r, 1);
    expect(R(r).outcome).toBe('disagrees');
    expect(C(c).provider_confirmed_at).toBeNull();
  });

  it('a call that really ended without an answer is confirmed', async () => {
    const swept = call({ status: 'unknown', answered_at: null, ended_at: ago(1700), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
    await run(receipt(rang));
    expect(C(swept)).toMatchObject({ status: 'missed', end_reason: 'provider_not_answered' });
    expect(C(swept).provider_confirmed_at).toBeInstanceOf(Date);
  });

  it('stays linked to its own report: another Plivo call never confirms it', async () => {
    const c = call({ started_at: ago(1799), answered_at: ago(1794), ended_at: ago(1780), duration_seconds: 14 });
    const first = receipt(rang);
    await run(first);
    expect(R(first).call_id).toBe(c);
    const other = receipt({ call_uuid: 'the-other-call', ended_at: ago(1770), duration_seconds: 22 });
    await run(other);
    expect(R(other)).toMatchObject({ outcome: 'waiting', call_id: null });
    expect(C(c).provider_confirmed_at).toBeNull();
  });
});

describe('calls only one side knows, and calls that compete', () => {
  it('an unknown call: five looks with five jobs in all, then unseen, no call row, no number', async () => {
    const r = receipt();
    h.jobs.push({ dedupe_key: `voice-status:${r}:0` });
    expect(await runAllLooks(r)).toBe(5);
    expect(h.jobs.map((j) => j.dedupe_key)).toEqual([0, 1, 2, 3, 4].map((look) => `voice-status:${r}:${look}`));
    expect(R(r)).toMatchObject({ outcome: 'unseen', caller_number: null, call_id: null, looks: 4, row_expected: true });
    expect(h.calls.size).toBe(0);
    expect(h.events).toEqual([]);
  });

  it('the same look run twice adds one next look', async () => {
    const r = receipt();
    await run(r); await run(r); await run(r);
    expect(h.jobs).toHaveLength(1);
    expect(R(r).looks).toBe(1);
    // A stale job of an earlier look, after a later one ran, adds nothing either.
    await run(r, 1); await run(r, 0); await run(r, 1);
    expect(h.jobs.map((j) => j.dedupe_key)).toEqual([`voice-status:${r}:1`, `voice-status:${r}:2`]);
    expect(R(r).looks).toBe(2);
  });

  it('redial: the record of the missed first call never touches the second call', async () => {
    // First call: rang 0 to 20 s, nobody answered, and we have no row for it. Second call 25 s later, live.
    const second = call({ status: 'in_progress', started_at: ago(175), answered_at: ago(170), ended_at: null, ended_by: null, end_reason: null, duration_seconds: null, posting: true });
    const first = receipt({ initiated_at: ago(200), answered_at: null, duration_seconds: 0, ended_at: ago(180) });
    expect(await runAllLooks(first)).toBe(5);
    expect(R(first)).toMatchObject({ outcome: 'unseen', call_id: null });
    expect(C(second)).toMatchObject({ status: 'in_progress', provider_confirmed_at: null, provider_duration_seconds: null });
    expect(h.events).toEqual([]);
    expect(h.tokensEnded).toEqual([]);
    // Later the second call ends and gets its own record.
    Object.assign(C(second), { status: 'completed', ended_at: ago(100), ended_by: 'caller', duration_seconds: 70, posting: false });
    const own = receipt({ call_uuid: 'second-call-1', initiated_at: ago(176), answered_at: ago(171), ended_at: ago(101), duration_seconds: 70 });
    await run(own);
    expect(R(own)).toMatchObject({ outcome: 'matched', call_id: second });
  });

  it('two calls of ours fit one report: ambiguous, and neither is confirmed', async () => {
    const one = call(), two = call({ livekit_call_id: 'SCL_y' });
    const r = receipt();
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'ambiguous', call_id: null, caller_number: null });
    expect([C(one).provider_confirmed_at, C(two).provider_confirmed_at]).toEqual([null, null]);
  });

  it('two reports fit one call: neither confirms it, and both end as ambiguous', async () => {
    const c = call({ status: 'unknown', ended_at: ago(900), ended_by: 'sweep', end_reason: 'no_word', duration_seconds: null });
    const one = receipt(), two = receipt({ call_uuid: 'the-other-call' });
    h.jobs.push({ dedupe_key: `voice-status:${one}:0` }, { dedupe_key: `voice-status:${two}:0` });
    // As the queue runs them: look by look, one after the other.
    for (let look = 0; look <= 4; look += 1) { await run(one, look); await run(two, look); }
    expect([R(one).outcome, R(two).outcome]).toEqual(['ambiguous', 'ambiguous']);
    expect([R(one).caller_number, R(two).caller_number]).toEqual([null, null]);
    expect(C(c)).toMatchObject({ status: 'unknown', provider_confirmed_at: null });
    expect(h.events).toEqual([]);
  });

  it('one call is never confirmed twice: a second Plivo call that points at a confirmed call is ambiguous', async () => {
    const c = call({ provider_call_id: 'the-other-call' });
    const byFit = receipt();
    await run(byFit);
    expect(R(byFit)).toMatchObject({ outcome: 'matched', call_id: c });
    const confirmedAt = C(c).provider_confirmed_at;
    const byId = receipt({ call_uuid: 'the-other-call' });
    await run(byId);
    expect(R(byId)).toMatchObject({ outcome: 'ambiguous', caller_number: null });
    expect(C(c).provider_confirmed_at).toBe(confirmedAt);
    expect(h.events).toHaveLength(1);
  });

  it('the two rules point at different calls: ambiguous', async () => {
    const linked = call(), byId = call({ provider_call_id: PLIVO_ID, livekit_call_id: 'SCL_y', remote_phone: '919000000000' });
    receipt({ source: 'webhook', outcome: 'matched', processed_at: new Date(), caller_number: null, call_id: linked });
    const r = receipt();
    await run(r);
    expect(R(r).outcome).toBe('ambiguous');
    expect(C(byId).provider_confirmed_at).toBeNull();
  });

  it('a hidden number on both sides matches only a call with a proven end', async () => {
    const swept = call({ remote_phone: null, status: 'unknown', ended_at: ago(900), ended_by: 'sweep', duration_seconds: null });
    const r = receipt({ caller_number: null });
    h.jobs.push({ dedupe_key: `voice-status:${r}:0` });
    await runAllLooks(r);
    expect(R(r).outcome).toBe('unseen');
    expect(C(swept).provider_confirmed_at).toBeNull();
    const proven = call({ remote_phone: null, livekit_call_id: 'SCL_y' }), again = receipt({ caller_number: null, call_uuid: 'hidden-call-2' });
    await run(again);
    expect(R(again)).toMatchObject({ outcome: 'matched', call_id: proven });
  });

  it('never matches a browser test or a WhatsApp call, by id or by fit', async () => {
    const test = call({ channel: 'web_test', provider_call_id: PLIVO_ID }), wa = call({ channel: 'whatsapp', livekit_call_id: 'SCL_y' });
    const r = receipt();
    h.jobs.push({ dedupe_key: `voice-status:${r}:0` });
    await runAllLooks(r);
    expect(R(r).outcome).toBe('unseen');
    expect([C(test).provider_confirmed_at, C(wa).provider_confirmed_at]).toEqual([null, null]);
  });
});

describe('tenancy', () => {
  it('a record for workspace A\'s number never changes workspace B\'s call, even with the same caller, time and Plivo id', async () => {
    const theirs = call({ account_id: B, line_id: LINE_B, provider_call_id: PLIVO_ID });
    const before = JSON.stringify(C(theirs));
    const r = receipt();
    h.jobs.push({ dedupe_key: `voice-status:${r}:0` });
    await runAllLooks(r);
    expect(R(r)).toMatchObject({ outcome: 'unseen', call_id: null, line_id: LINE_A });
    expect(JSON.stringify(C(theirs))).toBe(before);
    expect(new Set(h.tenants)).toEqual(new Set([A]));
    expect(h.events).toEqual([]);
    expect(h.tokensEnded).toEqual([]);
  });

  it('a receipt linked to a call of another workspace finds nothing there and changes nothing', async () => {
    const theirs = call({ account_id: B, line_id: LINE_B });
    const before = JSON.stringify(C(theirs));
    const r = receipt({ call_id: theirs, looks: 1 });
    await run(r, 1);
    expect(R(r).outcome).toBe('matched');
    expect(JSON.stringify(C(theirs))).toBe(before);
    expect(h.events).toEqual([]);
  });

  it('reads no call before the workspace is known from our own line', async () => {
    call({ provider_call_id: PLIVO_ID });
    await run(receipt());
    expect(h.untenanted).toEqual([]);
  });

  it('a number that moved from A to B: the old record goes to the workspace the lookup names for that time', async () => {
    // crm_voice_line_for_provider answers by time; here it names A for the old call.
    const old = call({ account_id: A, line_id: LINE_A }), fresh = call({ account_id: B, line_id: LINE_B, livekit_call_id: 'SCL_y' });
    const r = receipt();
    await run(r);
    expect(R(r)).toMatchObject({ outcome: 'matched', call_id: old });
    expect(C(fresh).provider_confirmed_at).toBeNull();
  });
});

describe('receipts that are no longer open', () => {
  it('does nothing for a finished, erased or deleted receipt', async () => {
    const c = call({ provider_call_id: PLIVO_ID });
    for (const outcome of ['matched', 'erased', 'unseen', 'ambiguous']) {
      const r = receipt({ outcome, processed_at: new Date(), caller_number: null });
      await run(r);
      expect(R(r).outcome).toBe(outcome);
    }
    await run('99999999-9999-4999-8999-999999999999');
    expect(C(c).provider_confirmed_at).toBeNull();
    expect(h.tenants).toEqual([]);
  });

  it('a linked call that a person deleted since: matched, and never looks for another call', async () => {
    const other = call();
    const r = receipt({ call_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', looks: 1 });
    await run(r, 1);
    expect(R(r)).toMatchObject({ outcome: 'matched', caller_number: null });
    expect(C(other).provider_confirmed_at).toBeNull();
    expect(h.jobs).toEqual([]);
  });

  it('checks the lease before the first read and before the workspace is opened', async () => {
    const assertLease = vi.fn();
    call();
    await runVoiceStatus({ receiptId: receipt(), look: 0 }, assertLease);
    expect(assertLease).toHaveBeenCalledTimes(2);
    const lost = () => { throw new Error('lease lost'); };
    const r = receipt({ call_uuid: 'lease-call-1' });
    await expect(runVoiceStatus({ receiptId: r, look: 0 }, lost)).rejects.toThrow('lease lost');
    expect(R(r).outcome).toBe('waiting');
  });
});
