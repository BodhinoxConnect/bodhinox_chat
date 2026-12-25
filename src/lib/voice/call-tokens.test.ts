// ca1-b tokens without a database: order of locks and checks, and that a plaintext secret never reaches SQL.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';

const worker = vi.hoisted(() => ({ rows: [] as unknown[], values: [] as unknown[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({
  $queryRaw: async (_: TemplateStringsArray, ...values: unknown[]) => { worker.values.push(...values); return worker.rows; },
}) }));

import {
  createClaim, endCallTokens, issueInboundToken, lockCallAndToken, redeemClaim, reissueInboundToken, releaseCallSlot, renewSlot,
  resolveClaim, resolveToken, revokeCallTokens, takeLiveSlot, VOICE_CLAIM_PATTERN, VOICE_TOKEN_PATTERN, voiceSecretHash,
} from './call-tokens';

const CALL = '11111111-1111-4111-8111-111111111111', TOKEN = '22222222-2222-4222-8222-222222222222', ACCOUNT = '33333333-3333-4333-8333-333333333333';
const ref = { accountId: ACCOUNT, tokenId: TOKEN, hash: 'a'.repeat(64) };
const soon = new Date(Date.now() + 600_000);
const I1 = 'a'.repeat(22), I2 = 'b'.repeat(22);

/** A transaction that answers by what the statement is, and keeps every statement. */
function fake(answers: { call?: object | null; rows?: object[]; live?: object } = {}) {
  const log: { sql: string; values: unknown[] }[] = [];
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?').replace(/\s+/g, ' ').trim();
    log.push({ sql, values });
    if (sql.includes('FROM voice_calls')) return answers.call === null ? [] : [{ id: CALL, status: 'ringing', max_call_seconds: 300, ...answers.call }];
    if (sql.includes('voice_live_calls()')) return [answers.live];
    if (/^(INSERT|UPDATE)/.test(sql)) return [{ id: TOKEN, expires_at: soon, claim_expires_at: soon }];
    if (sql.includes('FOR UPDATE')) return answers.rows ?? [];
    return [{ call_id: CALL }];
  };
  return { tx: { $queryRaw: run, $executeRaw: run } as unknown as TenantTransaction, log,
    writes: () => log.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s.sql)) };
}
const locks = (log: { sql: string }[]) => log.filter((s) => s.sql.includes('FOR UPDATE') || s.sql.includes('pg_advisory'))
  .map((s) => (s.sql.includes('pg_advisory') ? 'live' : s.sql.includes('FROM voice_calls') ? 'call' : 'token'));

const good = { id: TOKEN, call_id: CALL, agent_id: null, issue_no: 1, expires_at: soon, finished_at: null, revoked: false, expired: false,
  actions: ['session', 'knowledge', 'turns', 'metrics', 'recording', 'finish'] };
const claimRow = { agent_id: null, used: false, closed: false, expired: false };
const issue = (o: object = {}) => ({ id: TOKEN, instance_id: I1, attempt: 1, issue_no: 1, revoked: false, closed: false, ...o });
const again = (o: object = {}) => ({ callId: CALL, instanceId: I1, attempt: 2, deadlineMs: Date.now() + 5_000, ...o });

beforeEach(() => { worker.rows = []; worker.values = []; });

describe('secrets', () => {
  it('creates 256-bit codes and gives the database only their hashes', async () => {
    const f = fake({ rows: [claimRow] });
    const { claim } = await createClaim(f.tx, { callId: CALL, agentId: null });
    const { token } = await issueInboundToken(f.tx, { callId: CALL, agentId: null, instanceId: I1, attempt: 1, maxCallSeconds: 300 });
    const redeemed = await redeemClaim(f.tx, ref, async () => null);
    const g = fake({ rows: [issue()] });
    const retried = await reissueInboundToken(g.tx, again());
    if (!redeemed.ok || !retried.ok) throw new Error('refused');
    expect(claim).toMatch(VOICE_CLAIM_PATTERN);
    const tokens = [token, redeemed.token, retried.token];
    for (const value of tokens) expect(value).toMatch(VOICE_TOKEN_PATTERN);
    expect(new Set(tokens).size).toBe(3);
    const sent = JSON.stringify([f.log, g.log]);
    for (const value of [claim, ...tokens]) {
      expect(sent).not.toContain(value);
      expect(sent).toContain(voiceSecretHash(value));
    }
  });

  it('finds a row by hash only, and gives null for an unknown one', async () => {
    expect(await resolveToken(ref.hash)).toBeNull();
    expect(await resolveClaim(ref.hash)).toBeNull();
    worker.rows = [{ account_id: ACCOUNT, token_id: TOKEN }];
    expect(await resolveToken(ref.hash)).toEqual(ref);
    expect(await resolveClaim(ref.hash)).toEqual(ref);
    expect(new Set(worker.values)).toEqual(new Set([ref.hash]));
  });
});

describe('lock order: call, token, live calls', () => {
  it('holds for the token check, a claim, a re-issue and the end of a call', async () => {
    const check = fake({ rows: [good] });
    await lockCallAndToken(check.tx, ref, 'turns');
    expect(locks(check.log)).toEqual(['call', 'token']);
    const claim = fake({ rows: [claimRow], live: { platform: 0, workspace: 0 } });
    await redeemClaim(claim.tx, ref, () => takeLiveSlot(claim.tx, { platform: 5, workspace: 3 }));
    expect(locks(claim.log)).toEqual(['call', 'token', 'live']);
    const crash = fake({ rows: [issue()] });
    await reissueInboundToken(crash.tx, again({ instanceId: I2, attempt: 1 }));
    expect(locks(crash.log).slice(0, 2)).toEqual(['call', 'token']);
    for (const end of [releaseCallSlot, endCallTokens, (tx: TenantTransaction, id: string) => revokeCallTokens(tx, id, 'operator')]) {
      const f = fake();
      await end(f.tx, CALL);
      expect(f.log[0].sql).toMatch(/FROM voice_calls .* FOR UPDATE$/);
      expect(f.log[1].sql).toMatch(/^UPDATE voice_call_tokens/);
    }
  });
});

describe('lockCallAndToken', () => {
  const check = async (row: object | null, action: Parameters<typeof lockCallAndToken>[2] = 'turns', call?: null) =>
    lockCallAndToken(fake({ rows: row ? [{ ...good, ...row }] : [], call }).tx, ref, action);

  it('compares the hash again under the lock, so a token replaced meanwhile is refused', async () => {
    const f = fake({ rows: [good] });
    expect(await lockCallAndToken(f.tx, ref, 'turns')).toMatchObject({ ok: true, call: { id: CALL }, token: { agent_id: null, issue_no: 1 } });
    const locked = f.log.find((s) => s.sql.includes('FROM voice_call_tokens') && s.sql.includes('FOR UPDATE'))!;
    expect(locked.sql).toContain('token_hash=?');
    expect(locked.values).toEqual(expect.arrayContaining([TOKEN, CALL, ref.hash]));
  });

  it('gives each problem its code', async () => {
    expect(await check(null)).toEqual({ ok: false, status: 401, code: 'token_invalid' });
    expect(await check({}, 'turns', null)).toEqual({ ok: false, status: 401, code: 'token_invalid' });
    expect(await check({ revoked: true, expired: true })).toEqual({ ok: false, status: 401, code: 'token_revoked' });
    expect(await check({ expired: true, finished_at: new Date() }, 'session')).toEqual({ ok: false, status: 401, code: 'token_expired' });
    expect(await check({ actions: ['turns'] }, 'finish')).toEqual({ ok: false, status: 403, code: 'action_not_allowed' });
  });

  it('after finish refuses session and knowledge and still takes records', async () => {
    const finished = { finished_at: new Date() };
    for (const action of ['session', 'knowledge'] as const) expect(await check(finished, action)).toMatchObject({ status: 403, code: 'action_not_allowed' });
    for (const action of ['turns', 'metrics', 'recording', 'finish'] as const) expect(await check(finished, action)).toMatchObject({ ok: true });
  });
});

describe('redeemClaim', () => {
  it('refuses a used, expired, unknown or ended one before any gate runs, and writes nothing', async () => {
    const cases: [object | null, object | null | undefined, string][] = [
      [{ used: true, expired: true }, undefined, 'claim_used'], [{ expired: true }, undefined, 'claim_expired'], [null, undefined, 'claim_unknown'],
      [{}, null, 'claim_unknown'], [{}, { status: 'unknown' }, 'call_closed'], [{}, { status: 'in_progress' }, 'call_closed'], [{ closed: true }, undefined, 'call_closed']];
    for (const [row, call, code] of cases) {
      const f = fake({ rows: row ? [{ ...claimRow, ...row }] : [], call });
      const gates = vi.fn(async () => null);
      expect(await redeemClaim(f.tx, ref, gates), code).toEqual({ ok: false, code });
      expect(gates).not.toHaveBeenCalled();
      expect(f.writes()).toEqual([]);
    }
  });

  it('writes nothing itself when a gate refuses', async () => {
    const f = fake({ rows: [claimRow] });
    expect(await redeemClaim(f.tx, ref, async () => 'platform_busy')).toEqual({ ok: false, code: 'platform_busy' });
    expect(f.writes()).toEqual([]);
  });
});

describe('reissueInboundToken', () => {
  it('replaces the token in the same row for a higher try of the same agent', async () => {
    const f = fake({ rows: [issue()] });
    expect(await reissueInboundToken(f.tx, again())).toMatchObject({ ok: true, reissued: false });
    expect(f.writes().map((s) => s.sql.split(' ')[0])).toEqual(['UPDATE']);
    expect(f.writes()[0].sql).not.toMatch(/SET[^W]*expires_at=/);
  });

  it('revokes the old row and adds one for a new agent', async () => {
    const f = fake({ rows: [issue()] });
    expect(await reissueInboundToken(f.tx, again({ instanceId: I2, attempt: 1 }))).toMatchObject({ ok: true, reissued: true });
    expect(f.writes().map((s) => s.sql.split(' ')[0])).toEqual(['UPDATE', 'INSERT']);
    expect(f.writes()[0].values).toContain('reissued');
    expect(f.writes()[1].values).toContain(2);
  });

  it('refuses everything else without a write', async () => {
    const cases: [object[], object, object | null | undefined, string][] = [
      [[issue({ attempt: 2 })], {}, undefined, 'stale_attempt'],
      [[issue({ attempt: 3 })], {}, undefined, 'stale_attempt'],
      [[issue({ revoked: true }), issue({ instance_id: I2, issue_no: 2 })], { attempt: 9 }, undefined, 'stale_attempt'],
      [[issue({ issue_no: 3 })], { instanceId: I2 }, undefined, 'call_closed'],
      [[issue({ closed: true })], {}, undefined, 'call_closed'],
      [[issue({ revoked: true })], { instanceId: I2 }, undefined, 'call_closed'],
      [[issue({ instance_id: null, attempt: null })], {}, undefined, 'call_closed'],
      [[], {}, undefined, 'call_closed'],
      [[issue()], {}, null, 'call_closed'],
      [[issue()], {}, { status: 'unknown' }, 'call_closed'],
      [[issue()], {}, { status: 'missed' }, 'call_closed'],
      [[issue()], { deadlineMs: Date.now() - 1 }, undefined, 'too_late'],
      [[issue()], { instanceId: I2, deadlineMs: Date.now() - 1 }, undefined, 'too_late'],
    ];
    for (const [rows, input, call, code] of cases) {
      const f = fake({ rows, call });
      expect(await reissueInboundToken(f.tx, again(input)), code).toEqual({ ok: false, code });
      expect(f.writes()).toEqual([]);
    }
  });
});

describe('live-call slots', () => {
  it('counts in a statement of its own after the lock, and refuses at the limit', async () => {
    const limits = { platform: 5, workspace: 3 };
    const f = fake({ live: { platform: 4, workspace: 2 } });
    expect(await takeLiveSlot(f.tx, limits)).toBeNull();
    expect(f.log).toHaveLength(2);
    expect(f.log[0].sql).toContain('pg_advisory_xact_lock');
    expect(f.log[0].sql).not.toContain('voice_live_calls()');
    expect(await takeLiveSlot(fake({ live: { platform: 5, workspace: 0 } }).tx, limits)).toBe('platform_busy');
    expect(await takeLiveSlot(fake({ live: { platform: 4, workspace: 3 } }).tx, limits)).toBe('workspace_busy');
  });

  it('is never renewed after the end, and never past the token', async () => {
    const f = fake();
    await renewSlot(f.tx, TOKEN);
    expect(f.log[0].sql).toContain('finished_at IS NULL AND revoked_at IS NULL');
    expect(f.log[0].sql).toMatch(/LEAST\(.*expires_at\)/);
  });
});
