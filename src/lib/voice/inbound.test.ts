// ca1-b, the decisions of `claim` and `inbound` without a database: numbers, the order of the gates, what is stored about a
// refusal, retries that meet, and the 5 s hold. SQL, locks and row security: inbound.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tokens: { end: vi.fn(), issue: vi.fn(), lock: vi.fn(), redeem: vi.fn(), reissue: vi.fn(), resolveClaim: vi.fn(), slot: vi.fn() }, apply: vi.fn(),
  entitlements: vi.fn(), suspension: vi.fn(), rate: vi.fn(), tenant: vi.fn(), lookup: vi.fn(),
}));
vi.mock('./call-tokens', () => ({
  issueInboundToken: h.tokens.issue, redeemClaim: h.tokens.redeem, reissueInboundToken: h.tokens.reissue, resolveClaim: h.tokens.resolveClaim,
  endCallTokens: h.tokens.end, lockCall: h.tokens.lock, takeLiveSlot: h.tokens.slot, VOICE_CLAIM_PATTERN: /^bvc_[A-Za-z0-9_-]{43}$/, voiceSecretHash: (value: string) => `hash of ${value.length}`,
}));
vi.mock('./apply-event', () => ({ applyVoiceEvent: h.apply }));
vi.mock('./internal-http', () => ({
  VoiceRefusal: class extends Error { constructor(readonly status: number, readonly code: string) { super(code); } },
  enforceVoiceRate: h.rate,
}));
vi.mock('@/lib/billing/entitlements', () => ({ getEntitlements: h.entitlements }));
vi.mock('@/lib/billing/suspension', () => ({ suspensionReason: h.suspension }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.lookup }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));

import { callerDigits, claimCall, claimSchema, grantInbound, inboundDigits, inboundSchema, voiceGateRefusal, type InboundBody } from './inbound';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', LINE = '22222222-2222-4222-8222-222222222222', AGENT = '33333333-3333-4333-8333-333333333333';
const body: InboundBody = {
  livekit_call_id: 'SCL_one', provider_call_id: 'plivo-1', trunk_id: 'ST_one', dialled_number: '+918012345678', caller_number: '+919876543210',
  agent_instance_id: 'A'.repeat(22), attempt: 1, service_version: '1.0.0',
};

/** What the database holds. `inserts` answers each INSERT of a call: true stores it, false is a conflict. */
let db: {
  line: { status: string; agent_id: string | null } | null; known: { id: string; line_id: string | null } | null; settings: object | null; profile: object | null;
  contact: string | null; inserts: boolean[]; sameAfterConflict: boolean;
  /** ca3-a, asked for only while the balance is switched on. */
  price: bigint | null; balance: bigint;
};
let calls: unknown[][], events: unknown[][], committed: number, onInsert: () => void;
/** What happened in order: the lock limits, the insert, the live-call lock, the stored refusal. */
let steps: string[], lockLimits: number[];

const tx = {
  $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes("set_config('lock_timeout'")) { steps.push('limit'); lockLimits.push(Number(values[0])); return []; }
    if (sql.includes('INSERT INTO voice_calls')) {
      steps.push('insert');
      onInsert();
      if (!db.inserts.shift()) return [];
      calls.push(values);
      return [{ id: 'call-1' }];
    }
    if (sql.includes('FROM voice_lines')) return db.line ? [db.line] : [];
    if (sql.includes('id::text, line_id::text FROM voice_calls')) return db.known ? [db.known] : [];
    if (sql.includes('SELECT id::text FROM voice_calls')) return db.sameAfterConflict ? [{ id: 'other' }] : [];
    if (sql.includes('FROM voice_settings')) return db.settings ? [db.settings] : [];
    if (sql.includes('FROM voice_agent_profiles')) {
      expect(sql).toMatch(/JOIN ai_agents a [\s\S]*AND p\.enabled AND a\.enabled/);
      return db.profile ? [db.profile] : [];
    }
    if (sql.includes('FROM contacts')) return db.contact ? [{ id: db.contact }] : [];
    if (sql.includes('FROM voice_call_turns')) return [{ next_seq: 7 }];
    if (sql.includes('crm_voice_minute_price') && process.env.VOICE_WALLET_ENABLED === 'true') return [{ paise: db.price }];
    if (sql.includes('FROM voice_wallets')) { steps.push('wallet lock'); return [{ balance_paise: db.balance, daily_cap_paise: null, monthly_cap_paise: null }]; }
    if (sql.includes('FROM voice_wallet_holds')) return [{ held: BigInt(0), day: BigInt(0), month: BigInt(0) }];
    throw new Error(`unexpected query: ${sql}`);
  }),
  $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes('INSERT INTO voice_wallet_holds')) steps.push(`held ${values.slice(2).join(' ')}`);
    else if (sql.includes('SAVEPOINT')) steps.push(sql);
    else if (sql.includes('UPDATE voice_calls SET max_call_seconds')) steps.push(`limit of the call ${values[0]}`);
    else events.push(values);
    return 1;
  }),
};
const kinds = () => events.map((values) => values[3]);
const refusal = (promise: Promise<unknown>) => promise.then(() => 'granted', (error: { code?: string; status?: number }) => `${error.status} ${error.code}`);
const inbound = (change: Partial<InboundBody> = {}, receivedAt = Date.now()) => grantInbound({ ...body, ...change }, receivedAt);
const CLAIM = { claim: `bvc_${'A'.repeat(43)}`, service_version: '1' };

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
  vi.stubEnv('AI_ENABLED', 'true');
  db = {
    line: { status: 'active', agent_id: AGENT }, known: null, contact: null, inserts: [true, true], sameAfterConflict: false,
    price: BigInt(600), balance: BigInt(0),
    settings: { enabled: true, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 240 }, profile: { language: 'te-IN', max_call_seconds: null },
  };
  calls = []; events = []; committed = 0; onInsert = () => {}; steps = []; lockLimits = [];
  h.lookup.mockResolvedValue([{ account_id: ACCOUNT, line_id: LINE }]);
  h.rate.mockResolvedValue(undefined);
  h.entitlements.mockResolvedValue({ features: { voice_agent: true } });
  h.suspension.mockResolvedValue(null);
  h.tokens.slot.mockImplementation(async () => { steps.push('live lock'); return null; });
  h.tokens.lock.mockImplementation(async (_tx: unknown, id: string) => ({ id, status: 'ringing' }));
  h.apply.mockImplementation(async () => { steps.push('refusal stored'); });
  h.tokens.end.mockImplementation(async () => { steps.push('tokens ended'); });
  h.tokens.issue.mockResolvedValue({ token: 'bvt_new', expiresAtMs: 99 });
  h.tenant.mockImplementation(async (_context: unknown, fn: (t: typeof tx) => Promise<unknown>) => {
    const result = await fn(tx);
    committed += 1;
    return result;
  });
});

describe('numbers', () => {
  it('turns +91, 0091, 91 and 0 into digits with the country code, and guesses no country for ten bare digits', () => {
    for (const raw of ['+918012345678', '00918012345678', '918012345678', '08012345678', '+91 80 1234-5678']) expect(inboundDigits(raw)).toBe('918012345678');
    expect(inboundDigits('+14155550123')).toBe('14155550123');
    expect(inboundDigits('8012345678')).toBe('8012345678');
  });
  it('treats a withheld or strange caller id as no number', () => {
    for (const raw of [null, '', 'anonymous', '123', '1'.repeat(20), 'sip:919876543210@host', 'a9876543210', '0000000000', '+', '91\x00987'])
      expect(callerDigits(raw)).toBeNull();
    expect(callerDigits('12345')).toBe('12345');
    expect(callerDigits('09876543210')).toBe('919876543210');
  });
});

describe('bodies', () => {
  const ok = (change: object) => inboundSchema.safeParse({ ...body, ...change }).success;
  it('takes any caller id, and refuses a field that names a workspace, a call or a room', () => {
    for (const caller_number of [null, '', 'anonymous', '\u{1F600}'.repeat(64)]) expect(ok({ caller_number })).toBe(true);
    for (const extra of ['account_id', 'call_id', 'line_id', 'room_name']) {
      expect(ok({ [extra]: 'x' })).toBe(false);
      expect(claimSchema.safeParse({ claim: `bvc_${'A'.repeat(43)}`, service_version: '1', [extra]: 'x' }).success).toBe(false);
    }
  });
  it('refuses ids, tries and claims of another shape', () => {
    expect(ok({ provider_call_id: null })).toBe(true);
    for (const change of [{ livekit_call_id: 'a b' }, { livekit_call_id: '' }, { provider_call_id: 'a b' }, { trunk_id: 'x'.repeat(129) }, { dialled_number: 'sip:1' },
      { dialled_number: '12' }, { agent_instance_id: 'A'.repeat(21) }, { attempt: 0 }, { attempt: 10 }, { attempt: 1.5 }, { service_version: 'a b' }]) expect(ok(change)).toBe(false);
    expect(claimSchema.safeParse({ claim: `bvt_${'A'.repeat(43)}`, service_version: '1' }).success).toBe(false);
  });
});

describe('inbound: refused before a workspace is known', () => {
  it.each([['VOICE_AGENT_ENABLED', ''], ['VOICE_AGENT_ENABLED', 'TRUE'], ['AI_ENABLED', 'false']])('%s=%s: voice_off, nothing is read', async (name, value) => {
    vi.stubEnv(name, value);
    expect(await refusal(inbound())).toBe('409 voice_off');
    expect(await refusal(claimCall(CLAIM, Date.now()))).toBe('409 voice_off');
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.tokens.resolveClaim).not.toHaveBeenCalled();
  });
  it('an unknown number or another trunk stores nothing', async () => {
    h.lookup.mockResolvedValue([]);
    expect(await refusal(inbound())).toBe('409 line_unknown');
    expect(h.tenant).not.toHaveBeenCalled();
    // Counted apart: strange numbers do not use up the count of real calls.
    expect(h.rate.mock.calls.map(([key]) => key)).toEqual(['inbound:unknown']);
  });
  it('a line that changed since the lookup is unknown: the lookup is no proof', async () => {
    db.line = null;
    expect(await refusal(inbound())).toBe('409 line_unknown');
    expect([calls.length, committed]).toEqual([0, 0]);
  });
  it('the limit per line runs before any work, under the id of the line', async () => {
    h.rate.mockRejectedValue(Object.assign(new Error('x'), { status: 429, code: 'rate_limited' }));
    expect(await refusal(inbound())).toBe('429 rate_limited');
    // A flooded number is refused before it counts for the platform.
    expect(h.rate.mock.calls.map(([key]) => key)).toEqual([`line:${LINE}`]);
    expect(h.tenant).not.toHaveBeenCalled();
  });
  it('then the limit of the platform', async () => {
    h.rate.mockImplementation(async (key: string) => { if (key === 'inbound') throw Object.assign(new Error('x'), { status: 429, code: 'rate_limited' }); });
    expect(await refusal(inbound())).toBe('429 rate_limited');
    expect(h.rate).toHaveBeenLastCalledWith('inbound', { limit: 120, windowMs: 60_000 });
    expect(h.tenant).not.toHaveBeenCalled();
  });
});

describe('inbound: the gates', () => {
  it('refuse in the fixed order; each refusal commits one missed call with the code and gives no token', async () => {
    db.line!.status = 'paused';
    db.settings = null;
    const profile = db.profile;
    db.profile = null;
    h.entitlements.mockResolvedValue({ features: {} });
    h.suspension.mockResolvedValue('billing');
    h.tokens.slot.mockResolvedValue('platform_busy');
    const repairs: [string, () => void][] = [
      ['line_paused', () => { db.line!.status = 'active'; }],
      ['line_off', () => { db.settings = { enabled: true, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 300 }; }],
      ['no_agent', () => { db.profile = profile; }],
      ['plan_off', () => h.entitlements.mockResolvedValue({ features: { voice_agent: true } })],
      ['workspace_suspended', () => h.suspension.mockResolvedValue(null)],
      ['platform_busy', () => h.tokens.slot.mockResolvedValue(null)],
    ];
    for (const [code, repair] of repairs) {
      calls = []; events = []; committed = 0; db.inserts = [true]; h.apply.mockClear();
      if (code !== 'platform_busy') h.tokens.slot.mockClear();
      expect(await refusal(inbound())).toBe(`409 ${code}`);
      expect([calls.length, committed], code).toEqual([1, 1]);
      expect(calls[0], code).toContain('ringing');
      expect(kinds(), code).toEqual(['arrived']);
      expect(h.apply, code).toHaveBeenCalledExactlyOnceWith(tx, { id: 'call-1', status: 'ringing' }, { type: 'not_answered', at: expect.any(Date), code }, { key: 'app:not_answered', source: 'app' });
      // The platform-wide lock is taken only when nothing else refuses.
      expect(h.tokens.slot.mock.calls.length, code).toBe(code === 'platform_busy' ? 1 : 0);
      repair();
    }
    expect(h.tokens.issue).not.toHaveBeenCalled();
    db.inserts = [true];
    expect(await refusal(inbound())).toBe('granted');
  });
  it('a line without an agent is no_agent', async () => {
    db.line!.agent_id = null;
    expect(await refusal(inbound())).toBe('409 no_agent');
  });
});

describe('the locks', () => {
  it('a new call is stored before the platform-wide lock is taken, which is the last one; every wait has the time that is left', async () => {
    await inbound({}, Date.now() - 2_000);
    expect(steps).toEqual(['limit', 'insert', 'limit', 'live lock']);
    for (const limit of lockLimits) { expect(limit).toBeGreaterThan(0); expect(limit).toBeLessThanOrEqual(3_000); }
  });
  it.each([
    ['as the driver reports it', { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '55P03' } } } }],
    ['as Prisma reports it', { code: 'P2010', meta: { code: '55P03' } }],
  ])('a lock that was not free in time is 503 unavailable, %s', async (_name, shape) => {
    h.tokens.slot.mockRejectedValue(Object.assign(new Error('x'), shape));
    expect(await refusal(inbound())).toBe('503 unavailable');
    expect(committed).toBe(0);
  });
});

describe('the calling balance (ca3-a)', () => {
  beforeEach(() => vi.stubEnv('VOICE_WALLET_ENABLED', 'true'));
  it('is locked before the platform-wide lock and written after it; a short balance limits the call and its token', async () => {
    db.balance = BigInt(1_500);
    expect((await inbound()).max_call_seconds).toBe(150);
    expect(steps).toEqual(['limit', 'insert', 'limit', 'wallet lock', 'limit', 'live lock', 'held 1500 600 150', 'limit of the call 150']);
    expect(h.tokens.issue).toHaveBeenCalledWith(tx, expect.objectContaining({ maxCallSeconds: 150 }));
  });
  it('too little money refuses the call before the platform-wide lock, and a refusal after it holds nothing', async () => {
    db.balance = BigInt(1_199);
    expect(await refusal(inbound())).toBe('409 no_balance');
    expect(steps).toEqual(['limit', 'insert', 'limit', 'wallet lock', 'refusal stored']);
    db.balance = BigInt(100_000); db.inserts = [true]; steps = [];
    h.tokens.slot.mockResolvedValue('platform_busy');
    expect(await refusal(inbound())).toBe('409 platform_busy');
    expect(steps).toEqual(['limit', 'insert', 'limit', 'wallet lock', 'limit', 'refusal stored']);
  });
  it('without a price it asks for no money, and a repeat never asks at all', async () => {
    db.price = null;
    expect((await inbound()).max_call_seconds).toBe(240);
    expect(steps).not.toContain('wallet lock');
    db.price = BigInt(600); steps = [];
    db.known = { id: 'call-1', line_id: LINE };
    h.tokens.reissue.mockResolvedValue({ ok: false, code: 'stale_attempt' });
    expect(await refusal(inbound())).toBe('409 stale_attempt');
    expect(steps).toEqual(['limit']);
  });
});

describe('voiceGateRefusal, for a call that is not made yet', () => {
  const gate = () => voiceGateRefusal(tx as never, ACCOUNT, AGENT);
  it('gives the reason without touching the live-call lock', async () => {
    expect(await gate()).toBeNull();
    h.suspension.mockResolvedValue('billing');
    expect(await gate()).toBe('workspace_suspended');
    db.profile = null;
    expect(await gate()).toBe('no_agent');
    expect([h.tokens.slot.mock.calls.length, steps]).toEqual([0, []]);
  });
});

describe('inbound: a grant', () => {
  it('stores a ringing call and returns its token; the workspace default limits it when the profile has none', async () => {
    expect(await inbound()).toEqual({
      token: 'bvt_new', expires_at_ms: 99, max_call_seconds: 240, channel: 'pstn', direction: 'inbound', purpose: 'inbound',
      reissued: false, started_at_ms: expect.any(Number), answered_at_ms: null, next_seq: 0,
    });
    expect(calls[0]).toEqual(expect.arrayContaining(['ringing', 'plivo-1', 'SCL_one', 'te-IN', '919876543210']));
    expect(h.tokens.issue).toHaveBeenCalledWith(tx, { callId: 'call-1', agentId: AGENT, instanceId: body.agent_instance_id, attempt: 1, maxCallSeconds: 240 });
    expect(kinds()).toEqual(['arrived']);
    expect(JSON.stringify(events)).not.toMatch(/919876543210|918012345678/);
  });
  it('a known caller is stored as a contact without the number', async () => {
    db.contact = 'contact-1';
    await inbound();
    expect(calls[0]).toContain('contact-1');
    expect(calls[0]).not.toContain('919876543210');
  });
  it('a provider id another call has is dropped and noted; the caller is still served', async () => {
    db.inserts = [false, true];
    expect(await refusal(inbound())).toBe('granted');
    expect(calls[0]).not.toContain('plivo-1');
    expect(kinds()).toEqual(['arrived', 'provider_id_clash']);
  });
  it('two tries that meet: the loser rolls back, starts again once and follows the repeat rule', async () => {
    db.inserts = [false];
    db.sameAfterConflict = true;
    onInsert = () => { db.known = { id: 'call-1', line_id: LINE }; };
    h.tokens.reissue.mockResolvedValue({ ok: false, code: 'stale_attempt' });
    expect(await refusal(inbound())).toBe('409 stale_attempt');
    expect([h.tenant.mock.calls.length, committed, calls.length]).toEqual([2, 0, 0]);
  });
  it('never starts again more than once', async () => {
    db.inserts = [];
    db.sameAfterConflict = true;
    expect(await refusal(inbound())).toBe('503 unavailable');
    expect(h.tenant).toHaveBeenCalledTimes(2);
  });
});

describe('inbound: a line that changes while the call is stored', () => {
  it('removed: nothing is kept and no token is issued', async () => {
    onInsert = () => { db.line = null; };
    expect(await refusal(inbound())).toMatch(/line_unknown$/);
    expect([committed, h.tokens.issue.mock.calls.length]).toEqual([0, 0]);
  });
  it('paused: refused like a call to a paused line', async () => {
    onInsert = () => { db.line!.status = 'paused'; };
    expect(await refusal(inbound())).toMatch(/line_paused$/);
    expect([committed, h.tokens.issue.mock.calls.length]).toEqual([1, 0]);
  });
});

describe('inbound: held for more than 5 s', () => {
  it('grants nothing when it is late before the transaction, or becomes late inside it', async () => {
    expect(await refusal(inbound({}, Date.now() - 5_001))).toBe('503 unavailable');
    expect(h.tenant).not.toHaveBeenCalled();
    const start = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    onInsert = () => clock.mockReturnValue(start + 5_001);
    expect(await refusal(inbound({}, start))).toBe('503 unavailable');
    clock.mockRestore();
    expect([committed, h.tokens.issue.mock.calls.length]).toEqual([0, 0]);
  });
  it('gives the transaction only the time that is left, and reads its end as unavailable', async () => {
    h.tenant.mockRejectedValue(Object.assign(new Error('x'), { code: 'P2028' }));
    expect(await refusal(inbound({}, Date.now() - 3_000))).toBe('503 unavailable');
    expect(h.tenant.mock.calls[0][3].timeoutMs).toBeLessThanOrEqual(2_000);
    // The wait for a free connection comes on top of the transaction's own time.
    expect(h.tenant.mock.calls[0][3].maxWaitMs).toBeLessThanOrEqual(2_000);
  });
  it('another error stays an error', async () => {
    h.tenant.mockRejectedValue(new Error('broken'));
    await expect(inbound()).rejects.toThrow('broken');
  });
});

describe('inbound: a call that exists', () => {
  const call = { max_call_seconds: 300, channel: 'pstn', direction: 'inbound', purpose: 'inbound', started_at: new Date(1_000), answered_at: new Date(2_000) };
  beforeEach(() => {
    db.known = { id: 'call-1', line_id: LINE };
    h.tokens.reissue.mockResolvedValue({ ok: true, reissued: true, call, token: 'bvt_again', expiresAtMs: 50 });
  });
  it('gets its next turn number and answer time, runs no gate and stores no second call', async () => {
    db.settings = null;
    h.tokens.slot.mockResolvedValue('platform_busy');
    const now = Date.now();
    expect(await inbound({ attempt: 2 }, now)).toMatchObject({ token: 'bvt_again', reissued: true, started_at_ms: 1_000, answered_at_ms: 2_000, next_seq: 7, expires_at_ms: 50 });
    expect(h.tokens.reissue).toHaveBeenCalledWith(tx, { callId: 'call-1', instanceId: body.agent_instance_id, attempt: 2, deadlineMs: now + 5_000 });
    expect([calls.length, h.tokens.slot.mock.calls.length]).toEqual([0, 0]);
  });
  it.each([['stale_attempt', '409 stale_attempt'], ['call_closed', '409 call_closed'], ['too_late', '503 unavailable']])('%s gives %s', async (code, reply) => {
    h.tokens.reissue.mockResolvedValue({ ok: false, code });
    expect(await refusal(inbound())).toBe(reply);
  });
  it('the same id on another line of the workspace is no repeat', async () => {
    db.known = { id: 'call-1', line_id: 'another' };
    expect(await refusal(inbound())).toBe('409 call_closed');
    expect(h.tokens.reissue).not.toHaveBeenCalled();
  });
});

describe('claim', () => {
  const claim = (receivedAt = Date.now()) => claimCall(CLAIM, receivedAt);
  const call = { id: 'call-1', max_call_seconds: 120, channel: 'web_test', direction: 'inbound', purpose: 'inbound', started_at: new Date(1_000) };
  const ours = { channel: 'pstn', direction: 'outbound', purpose: 'service' };
  let kind: object;
  beforeEach(() => {
    kind = {};
    h.tokens.resolveClaim.mockResolvedValue({ accountId: ACCOUNT, tokenId: 't', hash: 'h' });
    h.tokens.redeem.mockImplementation(async (_tx: unknown, _ref: unknown, gates: (c: object, agentId: string | null) => Promise<string | null>) => {
      const code = await gates({ ...call, ...kind }, AGENT);
      return code ? { ok: false, code } : { ok: true, call: { ...call, ...kind }, token: 'bvt_c', expiresAtMs: 5 };
    });
  });
  it('returns the token with the facts of the stored call', async () => {
    expect(await claim()).toEqual({
      token: 'bvt_c', expires_at_ms: 5, max_call_seconds: 120, channel: 'web_test', direction: 'inbound', purpose: 'inbound', started_at_ms: 1_000, call_id: 'call-1',
    });
    expect(steps).toEqual(['limit', 'SAVEPOINT voice_slot', 'limit', 'live lock']);
    kind = ours;
    const reply = await claim();
    expect(reply).toMatchObject({ channel: 'pstn', direction: 'outbound', purpose: 'service', max_call_seconds: 120 });
    // The shared vector has exactly the fields we send.
    const vectors = JSON.parse(readFileSync(join(process.cwd(), 'docs/voice-internal/test-vectors.json'), 'utf8')) as { claim_reply: object };
    expect(Object.keys(reply).sort()).toEqual(Object.keys(vectors.claim_reply).sort());
  });
  it.each([['a browser test', {}], ['a call we make (ca3-c)', ours]])('a gate refusal closes %s with the code, and commits before it answers', async (_name, what) => {
    kind = what;
    h.tokens.slot.mockResolvedValue('workspace_busy');
    expect(await refusal(claim())).toBe('409 workspace_busy');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith(tx, { ...call, ...what }, { type: 'failed', at: expect.any(Date), code: 'workspace_busy' },
      { key: 'app:claim_refused', kind: 'claim_refused', source: 'app' });
    expect(h.tokens.end).toHaveBeenCalledExactlyOnceWith(tx, 'call-1');
    // The platform-wide lock is given back before the call is closed.
    expect(steps).toEqual(['limit', 'SAVEPOINT voice_slot', 'limit', 'ROLLBACK TO SAVEPOINT voice_slot', 'limit', 'refusal stored', 'tokens ended']);
    expect(committed).toBe(1);
  });
  it('a call we make leaves the last place free, in the workspace and on the platform; a browser test and a call in do not', async () => {
    vi.stubEnv('VOICE_MAX_LIVE_CALLS', '5');
    vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '1');
    await claim();
    await inbound();
    kind = ours;
    await claim();
    expect(h.tokens.slot.mock.calls.map(([, limits]) => limits)).toEqual([{ platform: 5, workspace: 1 }, { platform: 5, workspace: 1 }, { platform: 4, workspace: 0 }]);
  });
  it('a gate refusal changes nothing for a call in of another channel', async () => {
    kind = { channel: 'pstn' };
    h.tokens.slot.mockResolvedValue('workspace_busy');
    expect(await refusal(claim())).toBe('409 workspace_busy');
    expect([h.apply.mock.calls.length, h.tokens.end.mock.calls.length]).toEqual([0, 0]);
  });
  it('held for more than 5 s it grants and closes nothing: the service gave it up', async () => {
    expect(await refusal(claim(Date.now() - 5_001))).toBe('503 unavailable');
    expect(h.tenant).not.toHaveBeenCalled();
    const start = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    h.tokens.slot.mockImplementation(async () => { clock.mockReturnValue(start + 5_001); return 'platform_busy'; });
    expect(await refusal(claim(start))).toBe('503 unavailable');
    clock.mockRestore();
    expect(committed).toBe(0);
  });
  it('passes the same gates as a phone call, the live-call limit included', async () => {
    h.tokens.slot.mockResolvedValue('workspace_busy');
    expect(await refusal(claim())).toBe('409 workspace_busy');
    h.suspension.mockResolvedValue('closing');
    expect(await refusal(claim())).toBe('409 workspace_suspended');
    h.entitlements.mockResolvedValue({ features: {} });
    expect(await refusal(claim())).toBe('409 plan_off');
    db.profile = null;
    expect(await refusal(claim())).toBe('409 no_agent');
    db.settings = null;
    expect(await refusal(claim())).toBe('409 line_off');
  });
  it('says when the claim is unknown or used', async () => {
    h.tokens.redeem.mockResolvedValue({ ok: false, code: 'claim_used' });
    expect(await refusal(claim())).toBe('409 claim_used');
    h.tokens.resolveClaim.mockResolvedValue(null);
    expect(await refusal(claim())).toBe('409 claim_unknown');
  });
});
