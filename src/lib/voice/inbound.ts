/**
 * How a call gets its token (ca1-b, design 3.5, 4.4, 4.5 and 5): `inbound` for a call from the phone network, `claim` for
 * a call the app created itself. Server only.
 *
 * The workspace comes from the dialled number and its SIP trunk together, or from the claim; no field of a request names
 * one. Nothing is granted while VOICE_AGENT_ENABLED or AI_ENABLED is off.
 *
 * With VOICE_LINES_ENABLED (ca3-b) a refused caller hears a message or is forwarded (fallback.ts), also while those two are off.
 *
 * Every refusal after the line is known stores one 'missed' call with the code, so the business sees the lost call; a
 * refused browser test, or call of our own (ca3-c), is closed as 'failed'. Those rows must be committed, so the transaction returns the code and the
 * VoiceRefusal is thrown after it.
 *
 * LOCKS: call row, token rows, the calling balance (wallet/hold.ts), live-call lock; for a fallback the live-call lock is given back and the
 * line's own (fallback.ts) comes last. A new call's row is written before the
 * gates, because the insert can wait for rows of its workspace, and nothing may wait while the platform-wide live-call lock is
 * held. Every wait ends with the time the request has left. Numbers, room names and ids of a request are never logged.
 */
import { z } from 'zod';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { getEntitlements } from '@/lib/billing/entitlements';
import { suspensionReason } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { callerSpellings } from '@/lib/voice/caller-number';
import { effectiveMaxCallSeconds, voiceSettingsOrDefault, type VoiceSettings } from '@/lib/voice/config';
import { voiceAgentEnabled, voiceLinesEnabled, voiceWalletEnabled } from '@/lib/voice/flag';
import { nextVoiceState } from '@/lib/voice/state';
import { holdForCall, reserveCheck, type CallHold, type MoneyRefusal } from '@/lib/voice/wallet/hold';
import { rentRefusal } from '@/lib/voice/wallet/rent';
import { applyVoiceEvent } from './apply-event';
import {
  endCallTokens, issueInboundToken, lockCall, redeemClaim, reissueInboundToken, resolveClaim, takeLiveSlot, VOICE_CLAIM_PATTERN, voiceSecretHash,
} from './call-tokens';
import { FALLBACK_LOCK_MS, fallbackTx, repeatedRefusal, type VoiceFallback } from './fallback';
import { enforceVoiceRate, VoiceRefusal } from './internal-http';
import { VOICE_LINE_RATE, VOICE_ROUTE_RATES, voiceLiveCallLimits } from './limits';

const serviceVersion = z.string().regex(/^[A-Za-z0-9._-]{1,40}$/);
const livekitId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const claimSchema = z.strictObject({
  claim: z.string().regex(VOICE_CLAIM_PATTERN),
  service_version: serviceVersion,
});
export type ClaimBody = z.infer<typeof claimSchema>;

export const inboundSchema = z.strictObject({
  livekit_call_id: livekitId,
  provider_call_id: z.string().regex(/^[A-Za-z0-9_.:@-]{1,200}$/).nullable(),
  trunk_id: livekitId,
  dialled_number: z.string().max(20).regex(/^\+?[0-9]{3,20}$/),
  // Any text of 64 characters as Python counts them (two units here at most): a strange caller id never refuses a call.
  caller_number: z.string().max(128).nullable(),
  agent_instance_id: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  attempt: z.int().min(1).max(9),
  service_version: serviceVersion,
});
export type InboundBody = z.infer<typeof inboundSchema>;

export interface VoiceGrant {
  token: string; expires_at_ms: number; max_call_seconds: number; channel: string; direction: string; purpose: string;
  /** Time zero of the turns. */
  started_at_ms: number;
}
export interface ClaimGrant extends VoiceGrant {
  /** voice_calls.id, for the service's log lines (ca3-c). It opens nothing: no request takes it. */
  call_id: string;
}
export interface InboundGrant extends VoiceGrant {
  /** True only when a new agent process took over after a crash. */
  reissued: boolean;
  /** Null while the phone still rings. */
  answered_at_ms: number | null;
  /** The next free turn number. */
  next_seq: number;
}

/** A request held longer than this grants nothing: the service gave it up, and a newer try or agent may have the call. */
export const GRANT_HOLD_MS = 5_000;

type SetupCode = 'line_off' | 'no_agent' | 'plan_off' | 'workspace_suspended';
type GateCode = SetupCode | MoneyRefusal | 'voice_off' | 'line_paused' | 'rent_due' | 'workspace_busy' | 'platform_busy';
interface Refused { refused: GateCode; fallback: VoiceFallback | null }

const refuse = (code: ConstructorParameters<typeof VoiceRefusal>[1]) => new VoiceRefusal(409, code);
const unavailable = () => new VoiceRefusal(503, 'unavailable');

const voiceOn = () => voiceAgentEnabled() && aiDeploymentEnabled();
function requireVoiceOn(): void {
  if (!voiceOn()) throw refuse('voice_off');
}

/** Whether PostgreSQL refused a raw statement with this SQLSTATE. */
export function hasSqlState(error: unknown, state: string): boolean {
  const e = error as { meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null;
  return e?.meta?.code === state || e?.meta?.driverAdapterError?.cause?.originalCode === state;
}

/** No free connection (P2024), a transaction that could not start or ran out of its time (P2028), a lock wait that did (55P03). */
function timedOut(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'P2024' || code === 'P2028' || hasSqlState(error, '55P03');
}

/**
 * No later lock wait of this transaction outlasts the request. Prisma's own timeout is not enough: its ROLLBACK queues
 * behind the statement that is still waiting, which would keep the connection and every lock already held.
 */
async function limitLockWaits(tx: TenantTransaction, deadlineMs: number): Promise<void> {
  const left = deadlineMs - Date.now();
  if (left <= 0) throw unavailable();
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${String(left)}, true)`;
}

/** A granting transaction that ends when the request's time does: 503 unavailable, and nothing is stored. */
async function withinHold<T>(accountId: string, deadlineMs: number, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  const timeoutMs = deadlineMs - Date.now();
  if (timeoutMs <= 0) throw unavailable();
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await limitLockWaits(tx, deadlineMs);
      const result = await work(tx);
      // After the last lock and the last wait. Throwing takes everything back, a new call's row too.
      if (Date.now() > deadlineMs) throw unavailable();
      return result;
    }, getWorkerPrisma(), { timeoutMs, maxWaitMs: timeoutMs });
  } catch (error) {
    if (timedOut(error)) throw unavailable();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------- numbers

/**
 * Digits with the country code, the form voice_lines.phone_number and contacts.phone_normalized use: +91..., 0091..., 91...
 * and 0... (an Indian trunk zero) become 91.... Null when it is not a number. Ten bare digits stay as they are: guessing
 * India would link a caller from a country with short numbers to somebody else's contact.
 */
export function inboundDigits(raw: string): string | null {
  const match = /^(\+|00)?([0-9]+)$/.exec(raw.trim().replace(/[\s().-]/g, ''));
  if (!match || /^0+$/.test(match[2])) return null;
  return !match[1] && /^0[1-9][0-9]{9}$/.test(match[2]) ? `91${match[2].slice(1)}` : match[2];
}

/** The caller's digits when voice_calls.remote_phone can hold them, else null, like a withheld number. */
export function callerDigits(raw: string | null): string | null {
  const digits = raw === null ? null : inboundDigits(raw);
  return digits !== null && /^[0-9]{5,15}$/.test(digits) ? digits : null;
}

// ------------------------------------------------------------------------------------------------------------------ gates

interface AgentVoice { language: string; max_call_seconds: number | null }

interface VoiceSetup { settings: VoiceSettings; agent: AgentVoice | null }

async function voiceSetup(tx: TenantTransaction, accountId: string, agentId: string | null): Promise<VoiceSetup> {
  const [row] = await tx.$queryRaw<VoiceSettings[]>`SELECT enabled, recording_mode, retention_days, default_max_call_seconds
    FROM voice_settings WHERE account_id=${accountId}::uuid`;
  // Both switches: the agent's own, which stops it on every channel, and its voice.
  const [agent] = agentId === null ? [] : await tx.$queryRaw<AgentVoice[]>`SELECT p.language, p.max_call_seconds
    FROM voice_agent_profiles p JOIN ai_agents a ON a.account_id=p.account_id AND a.id=p.agent_id
    WHERE p.account_id=${accountId}::uuid AND p.agent_id=${agentId}::uuid AND p.enabled AND a.enabled`;
  return { settings: voiceSettingsOrDefault(row), agent: agent ?? null };
}

/** The gates of 5.2 step 9 in their order, except the line's own state and the live-call limit. */
async function setupRefusal(tx: TenantTransaction, accountId: string, setup: VoiceSetup): Promise<SetupCode | null> {
  if (!setup.settings.enabled) return 'line_off';
  if (!setup.agent) return 'no_agent';
  if (!(await getEntitlements(tx, accountId)).features.voice_agent) return 'plan_off';
  return await suspensionReason(tx, accountId) ? 'workspace_suspended' : null;
}

/** Why this agent may not take a call now, or null. Takes no lock and does not look at the live-call limit. Not the switches of the deployment. */
export async function voiceGateRefusal(tx: TenantTransaction, accountId: string, agentId: string | null): Promise<SetupCode | null> {
  return setupRefusal(tx, accountId, await voiceSetup(tx, accountId, agentId));
}

/** The last gate and the last lock. A call we make leaves one place free for a caller, in the workspace and on the platform: with a limit of 1 none is made. */
async function liveSlotRefusal(tx: TenantTransaction, deadlineMs: number, outbound = false): Promise<'workspace_busy' | 'platform_busy' | null> {
  await limitLockWaits(tx, deadlineMs);
  const { platform, workspace } = voiceLiveCallLimits(), kept = outbound ? 1 : 0;
  return takeLiveSlot(tx, { platform: platform - kept, workspace: workspace - kept });
}

// ------------------------------------------------------------------------------------------------------------------ claim

/**
 * Swaps the single-use claim of a call the app created for its token. When a gate refuses a browser test or a call we make (ca3-c), the call is
 * closed with the code, so the member learns the reason and nobody is phoned; every other refusal stores nothing. `receivedAt` as in grantInbound.
 *
 * The live-call lock is given back before a call is closed, as in decideInbound: closing may wait for other rows, and no other workspace may wait for that.
 */
export async function claimCall(input: ClaimBody, receivedAt: number): Promise<ClaimGrant> {
  requireVoiceOn();
  const ref = await resolveClaim(voiceSecretHash(input.claim));
  if (!ref) throw refuse('claim_unknown');
  const deadlineMs = receivedAt + GRANT_HOLD_MS;
  const result = await withinHold(ref.accountId, deadlineMs, (tx) => redeemClaim(tx, ref, async (call, agentId) => {
    let refused: SetupCode | 'workspace_busy' | 'platform_busy' | null = await voiceGateRefusal(tx, ref.accountId, agentId);
    if (!refused) {
      await tx.$executeRaw`SAVEPOINT voice_slot`;
      refused = await liveSlotRefusal(tx, deadlineMs, call.direction === 'outbound');
      if (refused) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_slot`;
        await limitLockWaits(tx, deadlineMs);
      }
    }
    if (refused && (call.channel === 'web_test' || call.direction === 'outbound')) {
      await applyVoiceEvent(tx, call, { type: 'failed', at: new Date(), code: refused }, { key: 'app:claim_refused', kind: 'claim_refused', source: 'app' });
      await endCallTokens(tx, call.id);
    }
    return refused;
  }));
  if (!result.ok) throw refuse(result.code);
  const { call } = result;
  return {
    token: result.token, expires_at_ms: result.expiresAtMs, max_call_seconds: call.max_call_seconds,
    channel: call.channel, direction: call.direction, purpose: call.purpose, started_at_ms: call.started_at.getTime(), call_id: call.id,
  };
}

// ---------------------------------------------------------------------------------------------------------------- inbound

/**
 * What we read changed before our insert: another try stored this call, or the caller's contact or the line's agent is gone
 * (a merge, a deletion). Rolls back; the caller starts again and reads what is there now.
 */
class ReadAgain extends Error {}

type LineRef = { accountId: string; lineId: string; dialled: string };

/** Decides an `inbound` (5.2 steps 5 to 11). `receivedAt` is Date.now() when the request arrived. */
export async function grantInbound(input: InboundBody, receivedAt: number): Promise<InboundGrant> {
  // With the fallback the line is looked up first: its caller hears the message, and the missed call is stored.
  if (!voiceLinesEnabled()) requireVoiceOn();
  const dialled = inboundDigits(input.dialled_number);
  // The only moment without a workspace. The number and the trunk must match the same line.
  const [found] = dialled === null ? [] : await getWorkerPrisma().$queryRaw<{ account_id: string; line_id: string }[]>`
    SELECT account_id::text, line_id::text FROM crm_voice_line_for_inbound(${dialled}, ${input.trunk_id})`;
  if (dialled === null || !found) {
    await enforceVoiceRate('inbound:unknown', VOICE_ROUTE_RATES.inbound);
    throw refuse('line_unknown');
  }
  // The line first: calls it refuses must not use up the platform's count, or one flooded number would shut out every workspace.
  await enforceVoiceRate(`line:${found.line_id}`, VOICE_LINE_RATE);
  await enforceVoiceRate('inbound', VOICE_ROUTE_RATES.inbound);

  const line = { accountId: found.account_id, lineId: found.line_id, dialled };
  const deadlineMs = receivedAt + GRANT_HOLD_MS;
  for (let round = 1; ; round += 1) {
    try {
      const result = await withinHold(line.accountId, deadlineMs, (tx) => decideInbound(tx, line, input, deadlineMs));
      if ('refused' in result) throw new VoiceRefusal(409, result.refused, undefined, result.fallback ?? undefined);
      return result;
    } catch (error) {
      if (!(error instanceof ReadAgain)) throw error;
      if (round === 2) throw unavailable();
    }
  }
}

async function decideInbound(tx: TenantTransaction, { accountId, lineId, dialled }: LineRef, input: InboundBody, deadlineMs: number,
): Promise<InboundGrant | Refused> {
  const withFallback = voiceLinesEnabled(), caller = callerDigits(input.caller_number);
  // Read again under row security: what the lookup returned is a pointer, not proof.
  const [line] = await tx.$queryRaw<{ status: string; agent_id: string | null }[]>`SELECT status, agent_id::text FROM voice_lines
    WHERE id=${lineId}::uuid AND account_id=${accountId}::uuid AND phone_number=${dialled} AND sip_trunk_id=${input.trunk_id}
      AND deleted_at IS NULL AND status IN ('active', 'paused')`;
  if (!line) throw refuse('line_unknown');

  const [known] = await tx.$queryRaw<{ id: string; line_id: string | null }[]>`SELECT id::text, line_id::text FROM voice_calls
    WHERE account_id=${accountId}::uuid AND livekit_call_id=${input.livekit_call_id}`;
  if (known) {
    const again = withFallback && known.line_id === lineId ? await repeatedRefusal(tx, { accountId, lineId, callId: known.id, caller }) : null;
    if (again) return again;
    requireVoiceOn();
    return repeatInbound(tx, accountId, known, lineId, input, deadlineMs);
  }

  const setup = await voiceSetup(tx, accountId, line.agent_id);
  const maxCallSeconds = effectiveMaxCallSeconds(setup.agent?.max_call_seconds, setup.settings.default_max_call_seconds);
  const call = await insertCall(tx, accountId, { lineId, agentId: line.agent_id, language: setup.agent?.language ?? null, maxCallSeconds }, input);
  // Read again: from here on the new row holds the line (its foreign key), so no pause or removal can come in between
  // (lines.ts). Not locked before the insert: deleting a workspace locks the account first and its lines after it.
  const [held] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM voice_lines
    WHERE id=${lineId}::uuid AND account_id=${accountId}::uuid AND deleted_at IS NULL`;
  if (!held) throw refuse('line_unknown');
  let refused: GateCode | null = !voiceOn() ? 'voice_off' : held.status === 'paused' ? 'line_paused' : await setupRefusal(tx, accountId, setup);
  if (withFallback) refused ??= await rentRefusal(tx, accountId, lineId);
  let hold: CallHold | null = null;
  if (!refused && voiceWalletEnabled()) {
    // The money before the live-call lock, and written after it, so a refusal by any gate leaves no hold.
    await limitLockWaits(tx, deadlineMs);
    const money = await reserveCheck(tx, accountId, maxCallSeconds);
    if (typeof money === 'string') refused = money;
    else hold = money;
  }
  if (!refused) {
    if (withFallback) await tx.$executeRaw`SAVEPOINT voice_slot`;
    refused = await liveSlotRefusal(tx, deadlineMs);
    // Gives the platform-wide lock back: the fallback may wait for its line, and no other workspace may wait for that.
    if (refused && withFallback) await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_slot`;
  }
  if (refused) {
    const stored = await lockCall(tx, call.id);
    if (!stored) throw new Error('voice call lost its row');
    await applyVoiceEvent(tx, stored, { type: 'not_answered', at: new Date(), code: refused }, { key: 'app:not_answered', source: 'app' });
    if (!withFallback) return { refused, fallback: null };
    await limitLockWaits(tx, Math.min(deadlineMs, Date.now() + FALLBACK_LOCK_MS));
    return { refused, fallback: await fallbackTx(tx, { accountId, lineId, callId: call.id, caller }, refused) };
  }

  if (hold) await holdForCall(tx, accountId, call.id, hold);
  const grantedSeconds = hold?.seconds ?? maxCallSeconds;
  const issued = await issueInboundToken(tx, {
    callId: call.id, agentId: line.agent_id, instanceId: input.agent_instance_id, attempt: input.attempt, maxCallSeconds: grantedSeconds,
  });
  return {
    token: issued.token, expires_at_ms: issued.expiresAtMs, max_call_seconds: grantedSeconds, channel: 'pstn', direction: 'inbound', purpose: 'inbound',
    reissued: false, started_at_ms: call.startedAt.getTime(), answered_at_ms: null, next_seq: 0,
  };
}

/** A second `inbound` for a stored call: a retry of the same agent, or a new agent after a crash (3.5). No gate runs again, and the hold stays as it is. */
async function repeatInbound(tx: TenantTransaction, accountId: string, known: { id: string; line_id: string | null }, lineId: string,
  input: InboundBody, deadlineMs: number): Promise<InboundGrant> {
  // The same LiveKit id on another line is not a repeat of this call.
  if (known.line_id !== lineId) throw refuse('call_closed');
  const result = await reissueInboundToken(tx, { callId: known.id, instanceId: input.agent_instance_id, attempt: input.attempt, deadlineMs });
  if (!result.ok) throw result.code === 'too_late' ? unavailable() : refuse(result.code);
  const { call } = result;
  const [turns] = await tx.$queryRaw<{ next_seq: number }[]>`SELECT (COALESCE(max(seq), -1) + 1)::int AS next_seq FROM voice_call_turns
    WHERE account_id=${accountId}::uuid AND call_id=${call.id}::uuid`;
  return {
    token: result.token, expires_at_ms: result.expiresAtMs, max_call_seconds: call.max_call_seconds,
    channel: call.channel, direction: call.direction, purpose: call.purpose,
    reissued: result.reissued, started_at_ms: call.started_at.getTime(), answered_at_ms: call.answered_at?.getTime() ?? null,
    next_seq: turns.next_seq,
  };
}

interface NewCall { lineId: string; agentId: string | null; language: string | null; maxCallSeconds: number }

/** The 'ringing' voice_calls row and its first events. */
async function insertCall(tx: TenantTransaction, accountId: string, call: NewCall, input: InboundBody): Promise<{ id: string; startedAt: Date }> {
  const now = new Date();
  const arrived = nextVoiceState(null, { type: 'arrived', at: now }, now);
  if (!arrived) throw new Error('voice state refused a new call');
  const row = arrived.patch;

  const phone = callerDigits(input.caller_number);
  const contactId = phone === null ? null : await contactOf(tx, accountId, phone);
  // No key is named on purpose: LiveKit's id and the provider's id are both unique in a workspace.
  const insert = (providerCallId: string | null) => tx.$queryRaw<{ id: string }[]>`
    INSERT INTO voice_calls(account_id, channel, direction, purpose, status, line_id, agent_id, contact_id, remote_phone, livekit_call_id, provider_call_id,
      language, max_call_seconds, started_at, last_event_at)
    VALUES(${accountId}::uuid, 'pstn', 'inbound', 'inbound', ${row.status}, ${call.lineId}::uuid, ${call.agentId}::uuid, ${contactId}::uuid,
      ${contactId === null ? phone : null}::text, ${input.livekit_call_id}, ${providerCallId}::text, ${call.language}::text, ${call.maxCallSeconds}::int,
      ${row.started_at}::timestamptz, ${row.last_event_at}::timestamptz)
    ON CONFLICT DO NOTHING RETURNING id::text`.catch((error: unknown) => { throw hasSqlState(error, '23503') ? new ReadAgain() : error; });

  let [stored] = await insert(input.provider_call_id);
  let clash = false;
  if (!stored) {
    const [same] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_calls
      WHERE account_id=${accountId}::uuid AND livekit_call_id=${input.livekit_call_id}`;
    if (same) throw new ReadAgain();
    // Another call already has this provider id. The caller is still served.
    [stored] = await insert(null);
    if (!stored) throw new ReadAgain();
    clash = true;
  }

  const event = (kind: string, applied: boolean) => tx.$executeRaw`
    INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
    VALUES(${accountId}::uuid, ${stored.id}::uuid, ${`app:${kind}`}, ${kind}, 'app', ${applied}::boolean, ${now}::timestamptz)`;
  await event('arrived', true);
  if (clash) await event('provider_id_clash', false);
  return { id: stored.id, startedAt: row.started_at };
}

/** The contact with the caller's number; the exact number before its other spelling (caller-number.ts). Never creates one. */
async function contactOf(tx: TenantTransaction, accountId: string, phone: string): Promise<string | null> {
  const [contact] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM contacts
    WHERE account_id=${accountId}::uuid AND phone_normalized = ANY(${callerSpellings(phone)}::text[])
    ORDER BY (phone_normalized = ${phone}) DESC, created_at, id LIMIT 1`;
  return contact?.id ?? null;
}
