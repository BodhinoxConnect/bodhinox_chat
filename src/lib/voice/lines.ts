// ca1-a: AI calling lines (voice_lines). A line is the phone number the AI answers.
//
// Only this function adds one, and only on the worker role: the app role has no INSERT on voice_lines, because a
// workspace that could claim a number could receive another workspace's calls. It is for our own provisioning
// (ca1-d), never for a member's request as it stands. A new line is 'pending'; a missing voice_lines limit means
// unlimited, so the voice_agent feature is always checked first.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requireFeature } from '@/lib/billing/entitlements';
import { requireItemRoom } from '@/lib/billing/limits';
import { rentGraceOver, takeRent } from './wallet/rent';

/** In every audit row here: the operator command (line-cli.ts) is the only caller of these steps. */
const BY_COMMAND = { via: 'operator_command' };

export type VoiceLineErrorCode = 'invalid_label' | 'invalid_number' | 'invalid_trunk' | 'already_in_use';

/** A refusal that is safe to show; it never says which workspace holds a number. */
export class VoiceLineError extends Error {
  constructor(public code: VoiceLineErrorCode) {
    super(code);
    this.name = 'VoiceLineError';
  }
}

export interface NewVoiceLine {
  label: string;
  /** Digits only, with the country code (as contacts.phone_normalized). */
  phoneNumber: string;
  sipTrunkId?: string | null;
}

/**
 * Adds a pending line and its audit row in one worker transaction. Needs the voice_agent plan feature and room under
 * voice_lines (402 plan_limit otherwise). `already_in_use`: the number or the trunk is on a live line, of any workspace.
 */
export async function createVoiceLine(ctx: { accountId: string; userId?: string }, input: NewVoiceLine): Promise<{ id: string }> {
  const label = input.label.trim(), trunk = input.sipTrunkId ?? null;
  if (!label || [...label].length > 80) throw new VoiceLineError('invalid_label');
  if (!/^[1-9][0-9]{7,14}$/.test(input.phoneNumber)) throw new VoiceLineError('invalid_number');
  if (trunk !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(trunk)) throw new VoiceLineError('invalid_trunk');
  const { accountId, userId } = ctx;
  return withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    await requireFeature(tx, accountId, 'voice_agent');
    await requireItemRoom(tx, accountId, 'voice_lines');
    // Row security hides another workspace's line, but both live keys cross workspaces: a conflict inserts nothing.
    const [line] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, created_by)
      VALUES(${accountId}::uuid, ${label}, ${input.phoneNumber}, ${trunk}, ${userId ?? null}::uuid)
      ON CONFLICT DO NOTHING RETURNING id::text AS id`;
    if (!line) throw new VoiceLineError('already_in_use');
    // Ids and flags only: the number stays on the line.
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId ?? null}::uuid, 'voice.line.created', ${line.id}, ${JSON.stringify({ ...BY_COMMAND, has_trunk: trunk !== null })}::jsonb)`;
    return line;
  }, getWorkerPrisma());
}

// ------------------------------------------------------------------------------------------------- activate, pause, remove (ca1-d)

export type VoiceLineStepCode = 'invalid_test_times' | 'line_not_found' | 'wrong_status' | 'no_trunk' | 'voice_off' | 'agent_not_ready'
  | 'no_unanswered_record' | 'answered_elsewhere' | 'calls_running' | 'rent_unpaid';

/** Why a line was not activated, paused or removed. Never holds a number. */
export class VoiceLineStepError extends Error {
  constructor(public code: VoiceLineStepCode) {
    super(code);
    this.name = 'VoiceLineStepError';
  }
}

/** Both outside tests and the phone company's record must be newer than this. */
const LINE_TEST_MS = 24 * 60 * 60 * 1000;

/** The workspace first, as a purge does: the audit row, and the rent, need it after the line. */
async function lockLine(tx: import('@/lib/db/tenant').TenantTransaction, accountId: string, lineId: string) {
  await tx.$queryRaw`SELECT 1 FROM accounts WHERE id=${accountId}::uuid FOR KEY SHARE`;
  const [line] = await tx.$queryRaw<{ status: 'pending' | 'active' | 'paused'; has_trunk: boolean; rent_paid_to: string | null; requested: boolean }[]>`
    SELECT status, sip_trunk_id IS NOT NULL AS has_trunk, rent_paid_to::text,
      EXISTS (SELECT 1 FROM voice_line_requests r WHERE r.account_id=voice_lines.account_id AND r.line_id=voice_lines.id) AS requested FROM voice_lines
    WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  if (!line) throw new VoiceLineStepError('line_not_found');
  return line;
}

export interface VoiceLineActivation {
  lineId: string;
  /** The agent that answers. */
  agentId: string;
  /** When a direct SIP call without the password was refused (docs/runbooks/voice-line.md, step 7). */
  directSipRefusedAt: Date;
  /** When a normal phone call reached the right trunk and was not answered (step 8). */
  callRangAt: Date;
}

/**
 * Lets a line take calls. An operator step (line-cli.ts), never a member's request: both outside tests of the runbook are the
 * operator's word. The phone company's own record of an unanswered call on this line is proof that records are read and that
 * the number has the right form. Throws VoiceLineStepError, or 402 plan_limit without the voice_agent feature; a refusal
 * writes nothing.
 *
 * A line that a workspace asked for (ca3-b) pays its first month here, or is not activated; our own line pays none. One that was paused pays what is
 * due, and without money comes back only within its days of grace.
 */
export async function activateVoiceLine(ctx: { accountId: string; userId?: string }, input: VoiceLineActivation): Promise<void> {
  const { accountId, userId } = ctx, { lineId, agentId, directSipRefusedAt, callRangAt } = input;
  const now = Date.now(), oldest = new Date(now - LINE_TEST_MS);
  // Written so that an invalid date fails too.
  if (![directSipRefusedAt, callRangAt].every((at) => at.getTime() > oldest.getTime() && at.getTime() <= now)) {
    throw new VoiceLineStepError('invalid_test_times');
  }
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.status !== 'pending' && line.status !== 'paused') throw new VoiceLineStepError('wrong_status');
    if (!line.has_trunk) throw new VoiceLineStepError('no_trunk');
    await requireFeature(tx, accountId, 'voice_agent');
    const [settings] = await tx.$queryRaw<{ enabled: boolean }[]>`SELECT enabled FROM voice_settings WHERE account_id=${accountId}::uuid`;
    if (!settings?.enabled) throw new VoiceLineStepError('voice_off');
    // Both switches, as when a call arrives (inbound.ts): the agent's own and its voice.
    const agents = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_agent_profiles p
      JOIN ai_agents a ON a.account_id=p.account_id AND a.id=p.agent_id
      WHERE p.account_id=${accountId}::uuid AND p.agent_id=${agentId}::uuid AND p.enabled AND a.enabled`;
    if (!agents.length) throw new VoiceLineStepError('agent_not_ready');
    // Receipts carry no workspace and the worker sees all of them: the line is this workspace's own, locked above.
    // A webhook does not count: it would not show that the records are read.
    const records = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_webhook_receipts
      WHERE line_id=${lineId}::uuid AND source='record' AND direction='inbound' AND ended_at > ${oldest}
        AND answered_at IS NULL AND COALESCE(duration_seconds, 0)=0 LIMIT 1`;
    if (!records.length) throw new VoiceLineStepError('no_unanswered_record');
    // Answered at the phone company, while we took no such call, or not decided yet ('waiting', at most 15 minutes). The
    // calls our agent answered end as matched or duration_gap and do not count, so a line that was in use can be paused and
    // activated again.
    const elsewhere = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_webhook_receipts
      WHERE line_id=${lineId}::uuid AND source='record' AND direction='inbound' AND ended_at > ${oldest}
        AND (answered_at IS NOT NULL OR duration_seconds > 0) AND outcome IN ('not_active', 'unseen', 'disagrees', 'waiting') LIMIT 1`;
    if (elsewhere.length) throw new VoiceLineStepError('answered_elsewhere');
    if ((line.requested || line.rent_paid_to !== null) && (await takeRent(tx, accountId, lineId, line.rent_paid_to)) === 'unpaid'
      && (line.rent_paid_to === null || rentGraceOver(line.rent_paid_to))) throw new VoiceLineStepError('rent_unpaid');
    await tx.$executeRaw`UPDATE voice_lines SET status='active', agent_id=${agentId}::uuid
      WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    const tests = { ...BY_COMMAND, direct_sip_refused_at: directSipRefusedAt.toISOString(), call_rang_at: callRangAt.toISOString() };
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId ?? null}::uuid, 'voice.line.activated', ${lineId}, ${JSON.stringify(tests)}::jsonb)`;
  }, getWorkerPrisma());
}

/**
 * Stops new calls on a line (they are refused with line_paused); running calls go on. The plan and the settings do not
 * matter, so a line can always be stopped. A line that is already paused stays as it is, without a second audit row.
 */
export async function pauseVoiceLine(ctx: { accountId: string; userId?: string }, lineId: string): Promise<void> {
  const { accountId, userId } = ctx;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.status === 'paused') return;
    // A pending line takes no calls and has not passed its tests: it is not "paused".
    if (line.status !== 'active') throw new VoiceLineStepError('wrong_status');
    await tx.$executeRaw`UPDATE voice_lines SET status='paused' WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId ?? null}::uuid, 'voice.line.paused', ${lineId}, ${JSON.stringify(BY_COMMAND)}::jsonb)`;
  }, getWorkerPrisma());
}

/**
 * Takes a line out of use: its number, its trunk and its place under voice_lines are free again. An active line must be
 * paused first, and its running calls must have ended. The row stays, because its calls and late records of the phone company still belong to it. Like a pause it
 * works whatever the plan or the settings say.
 */
export async function removeVoiceLine(ctx: { accountId: string; userId?: string }, lineId: string): Promise<void> {
  const { accountId, userId } = ctx;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.status !== 'pending' && line.status !== 'paused') throw new VoiceLineStepError('wrong_status');
    // A new call holds the line's row (its foreign key) until it is stored, so it is either seen here or sees the removal (inbound.ts).
    const live = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls WHERE account_id=${accountId}::uuid AND line_id=${lineId}::uuid
      AND status IN ('ringing', 'dialing', 'in_progress') LIMIT 1`;
    if (live.length) throw new VoiceLineStepError('calls_running');
    await tx.$executeRaw`UPDATE voice_lines SET deleted_at=now() WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId ?? null}::uuid, 'voice.line.removed', ${lineId}, ${JSON.stringify(BY_COMMAND)}::jsonb)`;
  }, getWorkerPrisma());
}
