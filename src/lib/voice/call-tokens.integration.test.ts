// ca1-b tokens and slots on PostgreSQL, through the real worker role. The routes, the start pack, the race for the last slot
// and the rights of the app role: internal-api and internal-tenancy.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import {
  createClaim, endCallTokens, issueInboundToken, lockCallAndToken, redeemClaim, reissueInboundToken, releaseCallSlot, renewSlot,
  resolveClaim, resolveToken, revokeCallTokens, takeLiveSlot, voiceSecretHash, type TokenRef, type VoiceAction,
} from './call-tokens';

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const instance = () => randomBytes(16).toString('base64url');
const inTenant = <T>(t: TenantFixture, fn: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: t.accountId, role: 'owner' }, fn, getWorkerPrisma());

describe.skipIf(!fixtureDatabaseUrls())('voice call tokens on PostgreSQL (ca1-b)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicetokens' })); }, 60_000);
  afterEach(() => q('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]));
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  const newCall = async (t: TenantFixture, status = 'ringing') => (await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,livekit_call_id,max_call_seconds,ended_at)
    VALUES($1,'pstn','inbound',$2::text,$3,300,CASE WHEN $2::text IN ('missed','unknown') THEN now() END) RETURNING id::text AS id`, [t.accountId, status, randomUUID()]))[0].id;
  const grant = async (t: TenantFixture, callId: string, instanceId = instance()) => {
    const issued = await inTenant(t, (tx) => issueInboundToken(tx, { callId, agentId: null, instanceId, attempt: 1, maxCallSeconds: 300 }));
    return { ...issued, instanceId, tokenId: (await resolveToken(voiceSecretHash(issued.token)))!.tokenId };
  };
  const check = async (token: string, action: VoiceAction = 'turns') => {
    const ref = await resolveToken(voiceSecretHash(token));
    if (!ref) return 'token_invalid';
    const t = ref.accountId === a.accountId ? a : b;
    const result = await inTenant(t, (tx) => lockCallAndToken(tx, ref, action));
    return result.ok ? result.call.id : result.code;
  };
  const again = (t: TenantFixture, callId: string, instanceId: string, attempt: number) =>
    inTenant(t, (tx) => reissueInboundToken(tx, { callId, instanceId, attempt, deadlineMs: Date.now() + 5_000 }));
  const rows = (callId: string) => q<{ issue_no: number; slot_until: Date | null; expires_at: Date; revoked_reason: string | null; token_hash: string }>(
    'SELECT * FROM voice_call_tokens WHERE call_id=$1 ORDER BY issue_no', [callId]);
  const live = async () => (await getWorkerPrisma().$queryRaw<{ n: number }[]>`SELECT voice_live_calls() AS n`)[0].n;

  it('stores hashes only, and a token opens its own call', async () => {
    const callId = await newCall(a), other = await newCall(a);
    const { token, expiresAtMs } = await grant(a, callId);
    const theirs = await grant(a, other);
    expect(await check(token)).toBe(callId);
    expect(await check(theirs.token)).toBe(other);
    expect(JSON.stringify(await rows(callId))).not.toContain(token);
    expect(expiresAtMs - Date.now()).toBeGreaterThan(590_000);
    expect(expiresAtMs - Date.now()).toBeLessThan(610_000);
    expect(await check(`bvt_${'A'.repeat(43)}`)).toBe('token_invalid');
  });

  it('a workspace cannot use a row of another one, even with its ids', async () => {
    const callId = await newCall(a);
    const { token, tokenId } = await grant(a, callId);
    const ref: TokenRef = { accountId: b.accountId, tokenId, hash: voiceSecretHash(token) };
    expect(await inTenant(b, (tx) => lockCallAndToken(tx, ref, 'turns'))).toMatchObject({ ok: false, code: 'token_invalid' });
    const before = await rows(callId);
    await inTenant(b, async (tx) => { await endCallTokens(tx, callId); await releaseCallSlot(tx, callId); await revokeCallTokens(tx, callId, 'operator'); await renewSlot(tx, tokenId); });
    expect(await rows(callId)).toEqual(before);
    await expect(inTenant(b, (tx) => issueInboundToken(tx, { callId, agentId: null, instanceId: instance(), attempt: 1, maxCallSeconds: 300 }))).rejects.toThrow();
  });

  it('a claim works once, also when two arrive together, and not after it expired', async () => {
    const callId = await newCall(a);
    const { claim } = await inTenant(a, (tx) => createClaim(tx, { callId, agentId: null }));
    expect(await resolveToken(voiceSecretHash(claim))).toBeNull();
    const ref = (await resolveClaim(voiceSecretHash(claim)))!;
    const redeem = () => inTenant(a, (tx) => redeemClaim(tx, ref, () => takeLiveSlot(tx, { platform: 500, workspace: 500 })));
    const both = await Promise.all([redeem(), redeem()]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)).toEqual({ ok: false, code: 'claim_used' });
    const won = both.find((r) => r.ok);
    expect(won?.ok && await check(won.token)).toBe(callId);

    const late = await newCall(a);
    const second = await inTenant(a, (tx) => createClaim(tx, { callId: late, agentId: null }));
    await q("UPDATE voice_call_tokens SET claim_expires_at=now() - interval '1 second' WHERE call_id=$1", [late]);
    const lateRef = (await resolveClaim(voiceSecretHash(second.claim)))!;
    expect(await inTenant(a, (tx) => redeemClaim(tx, lateRef, async () => null))).toEqual({ ok: false, code: 'claim_expired' });
  });

  it('a retry by the same agent replaces the token in one row; the late first try changes nothing', async () => {
    const callId = await newCall(a);
    const first = await grant(a, callId);
    const base = await live();
    const third = await again(a, callId, first.instanceId, 3);
    expect(third).toMatchObject({ ok: true, reissued: false, expiresAtMs: first.expiresAtMs });
    expect(await again(a, callId, first.instanceId, 2)).toEqual({ ok: false, code: 'stale_attempt' });
    expect(await check(first.token)).toBe('token_invalid');
    expect(third.ok && await check(third.token)).toBe(callId);
    // A request that found the row before the retry replaced its token is refused under the lock.
    expect(await inTenant(a, (tx) => lockCallAndToken(tx, { accountId: a.accountId, tokenId: first.tokenId, hash: voiceSecretHash(first.token) }, 'turns')))
      .toMatchObject({ code: 'token_invalid' });
    expect(await rows(callId)).toHaveLength(1);
    expect(await live()).toBe(base);
  });

  it('a new agent takes over at most twice; the expiry stays and the replaced agent cannot come back', async () => {
    const callId = await newCall(a);
    const first = await grant(a, callId), base = await live(), two = instance();
    const second = await again(a, callId, two, 1);
    expect(second).toMatchObject({ ok: true, reissued: true, expiresAtMs: first.expiresAtMs });
    expect(await check(first.token)).toBe('token_revoked');
    expect(await again(a, callId, first.instanceId, 9)).toEqual({ ok: false, code: 'stale_attempt' });
    expect(await again(a, callId, instance(), 1)).toMatchObject({ ok: true, reissued: true });
    expect(await again(a, callId, instance(), 1)).toEqual({ ok: false, code: 'call_closed' });
    expect((await rows(callId)).map((r) => [r.issue_no, r.revoked_reason, r.slot_until !== null])).toEqual([[1, 'reissued', false], [2, 'reissued', false], [3, null, true]]);
    expect(await live()).toBe(base);
  });

  it('is not issued again for a call that ended, was finished or whose token ran out', async () => {
    for (const status of ['missed', 'unknown']) {
      const callId = await newCall(a, status);
      const { instanceId } = await grant(a, callId);
      expect(await again(a, callId, instanceId, 2)).toEqual({ ok: false, code: 'call_closed' });
    }
    const finished = await newCall(a), f = await grant(a, finished);
    await inTenant(a, (tx) => endCallTokens(tx, finished));
    expect(await again(a, finished, instance(), 1)).toEqual({ ok: false, code: 'call_closed' });
    expect(await again(a, finished, f.instanceId, 2)).toEqual({ ok: false, code: 'call_closed' });
    const old = await newCall(a);
    await grant(a, old);
    await q("UPDATE voice_call_tokens SET slot_until=NULL, expires_at=now() - interval '1 second' WHERE call_id=$1", [old]);
    expect(await again(a, old, instance(), 1)).toEqual({ ok: false, code: 'call_closed' });
  });

  it('after the end takes records for five minutes; the sweep only frees the slot; a revoke ends all', async () => {
    const callId = await newCall(a), { token } = await grant(a, callId);
    const base = await live();
    await inTenant(a, (tx) => releaseCallSlot(tx, callId));
    expect(await live()).toBe(base - 1);
    expect(await check(token, 'session')).toBe(callId);
    await inTenant(a, (tx) => endCallTokens(tx, callId));
    expect(await check(token, 'session')).toBe('action_not_allowed');
    expect(await check(token, 'turns')).toBe(callId);
    const [{ finished_at: at }] = await q<{ finished_at: Date }>("UPDATE voice_call_tokens SET finished_at=now() - interval '290 seconds' WHERE call_id=$1 RETURNING finished_at", [callId]);
    await inTenant(a, (tx) => endCallTokens(tx, callId));
    expect((await q<{ finished_at: Date }>('SELECT finished_at FROM voice_call_tokens WHERE call_id=$1', [callId]))[0].finished_at).toEqual(at);
    expect(await check(token, 'finish')).toBe(callId);
    await q("UPDATE voice_call_tokens SET finished_at=now() - interval '310 seconds' WHERE call_id=$1", [callId]);
    expect(await check(token, 'finish')).toBe('token_expired');
    await inTenant(a, (tx) => revokeCallTokens(tx, callId, 'operator'));
    expect(await check(token, 'finish')).toBe('token_revoked');
  });

  it('releaseCallSlot and endCallTokens may run twice, and for a call without a token', async () => {
    const callId = await newCall(a), bare = await newCall(a), { token } = await grant(a, callId);
    const state = () => q('SELECT slot_until, finished_at FROM voice_call_tokens WHERE call_id=$1', [callId]);
    for (const end of [releaseCallSlot, endCallTokens]) {
      await inTenant(a, (tx) => end(tx, callId));
      const once = await state();
      await inTenant(a, (tx) => end(tx, callId));
      expect(await state()).toEqual(once);
      await inTenant(a, (tx) => end(tx, bare));
      expect(await rows(bare)).toEqual([]);
    }
    expect(await check(token)).toBe(callId);
  });

  it('erasing a call erases its tokens, and erasure and a post at the same moment both end', async () => {
    for (let i = 0; i < 10; i++) {
      const callId = await newCall(a), { token } = await grant(a, callId);
      const results = await Promise.allSettled([check(token), inTenant(a, (tx) => tx.$executeRaw`DELETE FROM voice_calls WHERE id=${callId}::uuid`)]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(await check(token)).toBe('token_invalid');
      expect(await rows(callId)).toEqual([]);
    }
  });

  it('counts live calls of every workspace; a slot ends by itself and a post takes it back', async () => {
    const base = await live();
    const mine = await grant(a, await newCall(a)), callB = await newCall(b), theirs = await grant(b, callB);
    // 0 here means the owner policy of the look-up functions is missing, and the limit would be off.
    expect(await live()).toBe(base + 2);
    await q("UPDATE voice_call_tokens SET slot_until=now() - interval '1 second' WHERE id=ANY($1::uuid[])", [[mine.tokenId, theirs.tokenId]]);
    expect(await live()).toBe(base);
    await inTenant(b, (tx) => renewSlot(tx, theirs.tokenId));
    expect(await live()).toBe(base + 1);
    await inTenant(b, (tx) => endCallTokens(tx, callB));
    await inTenant(b, (tx) => renewSlot(tx, theirs.tokenId));
    expect(await live()).toBe(base);
  });
});
