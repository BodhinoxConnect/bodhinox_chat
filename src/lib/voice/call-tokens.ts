/**
 * Claims, per-call tokens and live-call slots of the AI voice service (ca1-b, design sections 3 and 7). Server only.
 *
 * A claim (bvc_) is swapped once for a token (bvt_). Both are 256 random bits, returned once and stored only as SHA-256.
 * A token names one call of one workspace; nothing here takes a call or a workspace from a request.
 *
 * ONE LOCK ORDER everywhere: the voice_calls row, then its voice_call_tokens rows, then the live-call lock (takeLiveSlot).
 * Erasure deletes the call row first and its tokens after it, the same order. The live-call lock is shared by every
 * workspace, so it is the LAST lock of a transaction: a new call's row is inserted before it, because that insert waits
 * for the contact, line, agent and workspace rows it points to.
 *
 * `tx` is always a worker transaction of withTenant for the token's or the line's workspace, so RLS scopes every query.
 * An expected "no" is returned as { ok: false, code }, never thrown.
 */
import { createHash, randomBytes } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { VoiceCallState } from '@/lib/voice/state';

export const VOICE_ACTIONS = ['session', 'knowledge', 'turns', 'metrics', 'recording', 'finish', 'actions'] as const;
export type VoiceAction = (typeof VOICE_ACTIONS)[number];

export const VOICE_CLAIM_PATTERN = /^bvc_[A-Za-z0-9_-]{43}$/;
export const VOICE_TOKEN_PATTERN = /^bvt_[A-Za-z0-9_-]{43}$/;

/** Less than the 90 s after which a ringing call is swept, so a claim never outlives its call. */
export const CLAIM_SECONDS = 60;
/** Added to the longest call; also how long records are still accepted after the end. */
export const TOKEN_GRACE_SECONDS = 300;
/** A slot after a grant, and after each accepted turns or metrics post. */
export const GRANT_SLOT_SECONDS = 90;
export const POST_SLOT_SECONDS = 120;
/** Token rows per call: the first agent and two restarts. */
export const MAX_TOKEN_ISSUES = 3;

/** Where a token (or claim) row is. `hash` is compared again under the lock: a retry replaces the hash in the same row. */
export interface TokenRef { accountId: string; tokenId: string; hash: string }

/** The voice_calls row, locked. Holds everything nextVoiceState() reads. */
export interface LockedCall extends VoiceCallState {
  id: string; account_id: string; channel: string; purpose: string; line_id: string | null; agent_id: string | null;
  contact_id: string | null; livekit_call_id: string; created_at: Date;
}
/** What the locked token row says. `agent_id` is what the token was issued for; it can be a deleted agent. */
export interface LockedToken { agent_id: string | null; issue_no: number }

/** The only place a plaintext token exists. Return it to the voice service; never log it. */
export interface IssuedToken { token: string; expiresAtMs: number }

export type TokenRefusal =
  | { ok: false; status: 401; code: 'token_invalid' | 'token_expired' | 'token_revoked' }
  | { ok: false; status: 403; code: 'action_not_allowed' };
export type ClaimRefusalCode = 'claim_unknown' | 'claim_expired' | 'claim_used' | 'call_closed';

export function voiceSecretHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
const newSecret = (prefix: 'bvc_' | 'bvt_') => prefix + randomBytes(32).toString('base64url');

/** The call row, locked until the transaction ends, or null. Take it before any other lock of the call. */
export async function lockCall(tx: TenantTransaction, callId: string): Promise<LockedCall | null> {
  const [call] = await tx.$queryRaw<LockedCall[]>`SELECT id::text, account_id::text, channel, direction, purpose, status, line_id::text, agent_id::text,
      contact_id::text, livekit_call_id, max_call_seconds, started_at, answered_at, ended_at, last_event_at, duration_seconds, ended_by, end_reason, created_at
    FROM voice_calls WHERE id=${callId}::uuid FOR UPDATE`;
  return call ?? null;
}

// ---------------------------------------------------------------------------------------------------------------- look-up

/** The row a presented token belongs to, or null. No workspace is known yet; expiry and actions are checked under the lock. */
export async function resolveToken(tokenHash: string): Promise<TokenRef | null> {
  const [row] = await getWorkerPrisma().$queryRaw<{ account_id: string; token_id: string }[]>`
    SELECT account_id::text, token_id::text FROM resolve_voice_call_token(${tokenHash})`;
  return row ? { accountId: row.account_id, tokenId: row.token_id, hash: tokenHash } : null;
}

/** The same for a claim code's hash. */
export async function resolveClaim(claimHash: string): Promise<TokenRef | null> {
  const [row] = await getWorkerPrisma().$queryRaw<{ account_id: string; token_id: string }[]>`
    SELECT account_id::text, token_id::text FROM resolve_voice_call_claim(${claimHash})`;
  return row ? { accountId: row.account_id, tokenId: row.token_id, hash: claimHash } : null;
}

// ----------------------------------------------------------------------------------------------------------------- claims

/** A 60 s single-use code for a call the app creates itself. Call it in the transaction that inserts the voice_calls row. */
export async function createClaim(tx: TenantTransaction, input: { callId: string; agentId: string | null }): Promise<{ claim: string; expiresAtMs: number }> {
  const claim = newSecret('bvc_');
  const [row] = await tx.$queryRaw<{ claim_expires_at: Date }[]>`INSERT INTO voice_call_tokens(account_id, call_id, agent_id, actions, claim_hash, claim_expires_at)
    VALUES(app_account_id(), ${input.callId}::uuid, ${input.agentId}::uuid, ${[...VOICE_ACTIONS]}::text[], ${voiceSecretHash(claim)},
      now() + make_interval(secs => ${CLAIM_SECONDS}::int)) RETURNING claim_expires_at`;
  return { claim, expiresAtMs: row.claim_expires_at.getTime() };
}

/**
 * Swaps a claim for its token, once. `gates` runs after the claim proved good and with both rows locked; it returns a
 * refusal code or null, and must end with takeLiveSlot(). A refusal by a gate writes nothing here; `gates` itself closes
 * a browser test and a call we make.
 */
export async function redeemClaim<Code extends string>(tx: TenantTransaction, ref: TokenRef,
  gates: (call: LockedCall, agentId: string | null) => Promise<Code | null>,
): Promise<({ ok: true; call: LockedCall } & IssuedToken) | { ok: false; code: ClaimRefusalCode | Code }> {
  const [found] = await tx.$queryRaw<{ call_id: string }[]>`SELECT call_id::text FROM voice_call_tokens WHERE id=${ref.tokenId}::uuid`;
  const call = found ? await lockCall(tx, found.call_id) : null;
  if (!call) return { ok: false, code: 'claim_unknown' };
  const [row] = await tx.$queryRaw<{ agent_id: string | null; used: boolean; closed: boolean; expired: boolean }[]>`
    SELECT agent_id::text, claimed_at IS NOT NULL AS used, (revoked_at IS NOT NULL OR finished_at IS NOT NULL) AS closed,
      claim_expires_at <= clock_timestamp() AS expired
    FROM voice_call_tokens WHERE id=${ref.tokenId}::uuid AND call_id=${call.id}::uuid AND claim_hash=${ref.hash} FOR UPDATE`;
  if (!row) return { ok: false, code: 'claim_unknown' };
  if (row.used) return { ok: false, code: 'claim_used' };
  if (row.closed || (call.status !== 'dialing' && call.status !== 'ringing')) return { ok: false, code: 'call_closed' };
  if (row.expired) return { ok: false, code: 'claim_expired' };
  const refused = await gates(call, row.agent_id);
  if (refused) return { ok: false, code: refused };
  const token = newSecret('bvt_');
  const [issued] = await tx.$queryRaw<{ expires_at: Date }[]>`UPDATE voice_call_tokens SET claimed_at=now(), token_hash=${voiceSecretHash(token)}, issued_at=now(),
      expires_at=now() + make_interval(secs => ${call.max_call_seconds + TOKEN_GRACE_SECONDS}::int), slot_until=now() + make_interval(secs => ${GRANT_SLOT_SECONDS}::int)
    WHERE id=${ref.tokenId}::uuid AND call_id=${call.id}::uuid AND claimed_at IS NULL RETURNING expires_at`;
  if (!issued) return { ok: false, code: 'claim_used' };
  return { ok: true, call, token, expiresAtMs: issued.expires_at.getTime() };
}

// ---------------------------------------------------------------------------------------------------------------- inbound

/** The first token of a new inbound call. Call it in the transaction that inserted the call, right after takeLiveSlot(). */
export async function issueInboundToken(tx: TenantTransaction,
  input: { callId: string; agentId: string | null; instanceId: string; attempt: number; maxCallSeconds: number }): Promise<IssuedToken> {
  const token = newSecret('bvt_');
  const [row] = await tx.$queryRaw<{ expires_at: Date }[]>`INSERT INTO voice_call_tokens(account_id, call_id, agent_id, instance_id, attempt, actions,
      token_hash, issued_at, expires_at, slot_until)
    VALUES(app_account_id(), ${input.callId}::uuid, ${input.agentId}::uuid, ${input.instanceId}, ${input.attempt}::int, ${[...VOICE_ACTIONS]}::text[],
      ${voiceSecretHash(token)}, now(), now() + make_interval(secs => ${input.maxCallSeconds + TOKEN_GRACE_SECONDS}::int),
      now() + make_interval(secs => ${GRANT_SLOT_SECONDS}::int))
    RETURNING expires_at`;
  return { token, expiresAtMs: row.expires_at.getTime() };
}

/**
 * A second `inbound` for a call that exists (3.5). The same agent with a higher attempt gets a new token in the same row;
 * a new agent (crash) gets a new row and the old token is revoked, at most three rows per call. The expiry never moves
 * and the slot is taken over without a limit check. `deadlineMs` is the app's clock 5 s after the request arrived: a try
 * held longer must not win over its successor, so it is checked after the last lock and before anything is written.
 */
export async function reissueInboundToken(tx: TenantTransaction,
  input: { callId: string; instanceId: string; attempt: number; deadlineMs: number },
): Promise<({ ok: true; reissued: boolean; call: LockedCall } & IssuedToken) | { ok: false; code: 'stale_attempt' | 'call_closed' | 'too_late' }> {
  const call = await lockCall(tx, input.callId);
  if (!call || (call.status !== 'ringing' && call.status !== 'in_progress')) return { ok: false, code: 'call_closed' };
  const rows = await tx.$queryRaw<{ id: string; instance_id: string | null; attempt: number | null; issue_no: number; revoked: boolean; closed: boolean }[]>`
    SELECT id::text, instance_id, attempt::int, issue_no::int, revoked_at IS NOT NULL AS revoked,
      (finished_at IS NOT NULL OR expires_at IS NULL OR expires_at <= clock_timestamp()) AS closed
    FROM voice_call_tokens WHERE call_id=${call.id}::uuid ORDER BY issue_no FOR UPDATE`;
  const current = rows.find((row) => !row.revoked);
  // A row without an instance is a claim: that call never came in by phone.
  if (!current || current.closed || current.instance_id === null || current.attempt === null) return { ok: false, code: 'call_closed' };
  const sameAgent = current.instance_id === input.instanceId;
  if (sameAgent ? input.attempt <= current.attempt : rows.some((row) => row.instance_id === input.instanceId)) return { ok: false, code: 'stale_attempt' };
  if (!sameAgent && current.issue_no >= MAX_TOKEN_ISSUES) return { ok: false, code: 'call_closed' };
  if (Date.now() > input.deadlineMs) return { ok: false, code: 'too_late' };

  const token = newSecret('bvt_');
  const hash = voiceSecretHash(token);
  if (sameAgent) {
    const [row] = await tx.$queryRaw<{ expires_at: Date }[]>`UPDATE voice_call_tokens SET token_hash=${hash}, attempt=${input.attempt}::int,
        slot_until=LEAST(now() + make_interval(secs => ${GRANT_SLOT_SECONDS}::int), expires_at)
      WHERE id=${current.id}::uuid AND call_id=${call.id}::uuid RETURNING expires_at`;
    return { ok: true, reissued: false, call, token, expiresAtMs: row.expires_at.getTime() };
  }
  await revokeCallTokens(tx, call.id, 'reissued');
  const [row] = await tx.$queryRaw<{ expires_at: Date }[]>`INSERT INTO voice_call_tokens(account_id, call_id, agent_id, issue_no, instance_id, attempt, actions,
      token_hash, issued_at, expires_at, slot_until)
    SELECT account_id, call_id, agent_id, ${current.issue_no + 1}::int, ${input.instanceId}::text, ${input.attempt}::int, actions, ${hash}::text, now(), expires_at,
      LEAST(now() + make_interval(secs => ${GRANT_SLOT_SECONDS}::int), expires_at)
    FROM voice_call_tokens WHERE id=${current.id}::uuid RETURNING expires_at`;
  return { ok: true, reissued: true, call, token, expiresAtMs: row.expires_at.getTime() };
}

// ------------------------------------------------------------------------------------------------------------- token check

/** Locks the call, then the token, and only then decides whether the token may do `action` (3.4). */
export async function lockCallAndToken(tx: TenantTransaction, ref: TokenRef, action: VoiceAction,
): Promise<{ ok: true; call: LockedCall; token: LockedToken } | TokenRefusal> {
  const invalid = { ok: false, status: 401, code: 'token_invalid' } as const;
  const [found] = await tx.$queryRaw<{ call_id: string }[]>`SELECT call_id::text FROM voice_call_tokens WHERE id=${ref.tokenId}::uuid`;
  const call = found ? await lockCall(tx, found.call_id) : null;
  if (!call) return invalid;
  const [row] = await tx.$queryRaw<(LockedToken & { finished_at: Date | null; actions: string[]; revoked: boolean; expired: boolean })[]>`
    SELECT agent_id::text, issue_no::int, finished_at, actions, revoked_at IS NOT NULL AS revoked,
      (expires_at <= clock_timestamp() OR COALESCE(finished_at + make_interval(secs => ${TOKEN_GRACE_SECONDS}::int) <= clock_timestamp(), false)) AS expired
    FROM voice_call_tokens WHERE id=${ref.tokenId}::uuid AND call_id=${call.id}::uuid AND token_hash=${ref.hash} FOR UPDATE`;
  if (!row) return invalid;
  if (row.revoked) return { ok: false, status: 401, code: 'token_revoked' };
  if (row.expired) return { ok: false, status: 401, code: 'token_expired' };
  const afterFinish = row.finished_at !== null && (action === 'session' || action === 'knowledge' || action === 'actions');
  if (afterFinish || !row.actions.includes(action)) return { ok: false, status: 403, code: 'action_not_allowed' };
  return { ok: true, call, token: { agent_id: row.agent_id, issue_no: row.issue_no } };
}

// ------------------------------------------------------------------------------------------------------------------- slots

/**
 * The last gate of a grant: is there room for one more live call? Holds the live-call lock until the transaction ends, so
 * two grants never both take the last slot. The slot itself is taken by writing the token row in the same transaction.
 */
export async function takeLiveSlot(tx: TenantTransaction, limits: { platform: number; workspace: number }): Promise<'workspace_busy' | 'platform_busy' | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('voice_live_calls'))`;
  // A statement of its own: it must see what the last holder of the lock committed.
  const [live] = await tx.$queryRaw<{ platform: number; workspace: number }[]>`SELECT voice_live_calls() AS platform,
    (SELECT count(*)::int FROM voice_call_tokens WHERE account_id=app_account_id() AND slot_until > now()) AS workspace`;
  if (live.workspace >= limits.workspace) return 'workspace_busy';
  return live.platform >= limits.platform ? 'platform_busy' : null;
}

/** After an accepted turns or metrics post, with the locks of lockCallAndToken() held. Does nothing after the end of the call. */
export async function renewSlot(tx: TenantTransaction, tokenId: string): Promise<void> {
  await tx.$executeRaw`UPDATE voice_call_tokens SET slot_until=LEAST(now() + make_interval(secs => ${POST_SLOT_SECONDS}::int), expires_at)
    WHERE id=${tokenId}::uuid AND token_hash IS NOT NULL AND finished_at IS NULL AND revoked_at IS NULL`;
}

// ------------------------------------------------------------------------------------------------------------ end of a call

/** For the sweep, when it writes 'unknown': frees the slot and leaves the token valid, so a late finish may still prove the end. */
export async function releaseCallSlot(tx: TenantTransaction, callId: string): Promise<void> {
  await lockCall(tx, callId);
  await tx.$executeRaw`UPDATE voice_call_tokens SET slot_until=NULL WHERE call_id=${callId}::uuid AND slot_until IS NOT NULL`;
}

/** The call is proven over (the first finish, or Plivo's status): frees the slot; records are accepted for five more minutes. */
export async function endCallTokens(tx: TenantTransaction, callId: string): Promise<void> {
  await lockCall(tx, callId);
  await tx.$executeRaw`UPDATE voice_call_tokens SET finished_at=COALESCE(finished_at, now()), slot_until=NULL
    WHERE call_id=${callId}::uuid AND revoked_at IS NULL`;
}

/** Dead at once, open claims included. For re-issue and for an operator in an emergency; never for a normal end. */
export async function revokeCallTokens(tx: TenantTransaction, callId: string, reason: 'reissued' | 'operator'): Promise<void> {
  await lockCall(tx, callId);
  await tx.$executeRaw`UPDATE voice_call_tokens SET revoked_at=now(), revoked_reason=${reason}, slot_until=NULL
    WHERE call_id=${callId}::uuid AND revoked_at IS NULL`;
}
