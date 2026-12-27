// ca1-a: AI calling lines (voice_lines). A line is the phone number the AI answers.
//
// Only the two functions here add one, and only on the worker role: the app role has no INSERT on voice_lines, because a
// workspace that could claim a number could receive another workspace's calls. createVoiceLine is for our own line (ca1-d),
// addRequestedVoiceLine for a line a workspace asked for (ca3-b): the phone company must say that the number is in the very sub-account
// that is linked to that workspace. A new line is 'pending'; a missing voice_lines limit means unlimited, so the voice_agent
// feature is always checked first.
//
// A requested line: pending, connectVoiceLine (calls hear the fallback), activateVoiceLine (the agent answers). Our own may skip the middle step.
//
// The phone company is asked before the transaction, so staff can change the link meanwhile: confirmLink() compares it again under a lock.
// LOCKS: the workspace, voice_provider_accounts, the request or the line, the wallet; as the line check, the rent, a purge and the staff functions.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { requireFeature } from '@/lib/billing/entitlements';
import { requireItemRoom } from '@/lib/billing/limits';
import { dataError } from '@/lib/data/errors';
import { voiceLinesEnabled, voiceWalletEnabled } from './flag';
import { endReleaseItems, lockLineCheck, numberInUseAgain, openLineLeft } from './line-check';
import { plivoNumbers } from './telephony/plivo';
import type { NumberProvider } from './telephony/provider';
import { voiceTermsRefusal } from './terms';
import { rentGraceOver, takeRent } from './wallet/rent';

/** In every audit row here: the operator command (line-cli.ts) is the only caller of these steps. */
const BY_COMMAND = { via: 'operator_command' };

export type VoiceLineErrorCode = 'invalid_label' | 'invalid_number' | 'invalid_trunk' | 'already_in_use'
  | 'request_needed' | 'request_not_found' | 'request_not_approved';

/** A refusal that is safe to show; it never says which workspace holds a number. */
export class VoiceLineError extends Error {
  /** `openRequest`: with request_needed, the request to add the line for, when one is open. */
  constructor(public code: VoiceLineErrorCode, public openRequest?: string) {
    super(code);
    this.name = 'VoiceLineError';
  }
}

export type LineStatus = 'pending' | 'active' | 'paused';
type Ctx = { accountId: string; userId?: string };
const PHONE = /^[1-9][0-9]{7,14}$/, TRUNK = /^[A-Za-z0-9_-]{1,128}$/;

const workspaceLock = (tx: TenantTransaction, accountId: string) => tx.$queryRaw`SELECT 1 FROM accounts WHERE id=${accountId}::uuid FOR KEY SHARE`;
/** The same, for a step that brings a line into use: not while the workspace is being deleted. A line can always be stopped and removed. */
async function lockOpenWorkspace(tx: TenantTransaction, accountId: string): Promise<void> {
  await workspaceLock(tx, accountId);
  const closing = await tx.$queryRaw<unknown[]>`SELECT 1 FROM account_lifecycle WHERE account_id=${accountId}::uuid AND status='closing'`;
  if (closing.length) throw new VoiceLineStepError('workspace_closing');
}
/** Ids, codes and times only: a number stays on the line. */
const audit = (tx: TenantTransaction, { accountId, userId }: Ctx, action: string, lineId: string, more: object = {}) => tx.$executeRaw`
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
  VALUES(${accountId}::uuid, ${userId ?? null}::uuid, ${action}, ${lineId}, ${JSON.stringify({ ...BY_COMMAND, ...more })}::jsonb)`;

export interface NewVoiceLine {
  label: string;
  /** Digits only, with the country code (as contacts.phone_normalized). */
  phoneNumber: string;
  sipTrunkId?: string | null;
}

/** A trunk is for calls in or for calls out. Only the lines of this workspace can be seen here; the live keys stop the same use twice in all of them. */
async function checkTrunkUse(tx: TenantTransaction, accountId: string, trunk: string, use: 'in' | 'out'): Promise<void> {
  const other = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_lines WHERE account_id=${accountId}::uuid AND deleted_at IS NULL
    AND CASE WHEN ${use === 'in'} THEN sip_outbound_trunk_id ELSE sip_trunk_id END = ${trunk} LIMIT 1`;
  if (other.length) throw new VoiceLineError('already_in_use');
}

/** The plan feature and room, the line, and its audit row. The caller holds the workspace. */
async function insertLine(tx: TenantTransaction, ctx: Ctx, line: { label: string; phoneNumber: string; trunk: string | null }, more: object = {}): Promise<{ id: string }> {
  const { accountId, userId } = ctx, { label, phoneNumber, trunk } = line;
  await requireFeature(tx, accountId, 'voice_agent');
  await requireItemRoom(tx, accountId, 'voice_lines');
  if (trunk !== null) await checkTrunkUse(tx, accountId, trunk, 'in');
  // Row security hides another workspace's line, but both live keys cross workspaces: a conflict inserts nothing.
  const [added] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, created_by)
    VALUES(${accountId}::uuid, ${label}, ${phoneNumber}, ${trunk}, ${userId ?? null}::uuid)
    ON CONFLICT DO NOTHING RETURNING id::text AS id`;
  if (!added) throw new VoiceLineError('already_in_use');
  await audit(tx, ctx, 'voice.line.created', added.id, { has_trunk: trunk !== null, ...more });
  await numberInUseAgain(tx, accountId, phoneNumber);
  return added;
}

/** A line of our own: this workspace is no customer, and the phone company has the number in our main account. */
async function checkOwnLine(tx: TenantTransaction, accountId: string, place: Place): Promise<void> {
  const [outside] = await tx.$queryRaw<{ open: string | null; customer: boolean }[]>`SELECT
    (SELECT id::text FROM voice_line_requests WHERE account_id=${accountId}::uuid AND closed_at IS NULL) AS open,
    EXISTS (SELECT 1 FROM voice_line_requests WHERE account_id=${accountId}::uuid AND status='connected')
      OR EXISTS (SELECT 1 FROM voice_provider_accounts WHERE account_id=${accountId}::uuid AND subaccount_id IS NOT NULL) AS customer`;
  if (outside.open || outside.customer) throw new VoiceLineError('request_needed', outside.open ?? undefined);
  // After the request, whose refusal says more.
  if (place === 'not_checked') throw new VoiceLineStepError('provider_not_checked');
  if (place === 'not_ours' || place.subaccountId !== null) throw new VoiceLineStepError('number_not_in_main_account');
}

/**
 * Adds a pending line of our own and its audit row in one worker transaction. Needs the voice_agent plan feature and room under
 * voice_lines (402 plan_limit otherwise). `already_in_use`: the number or the trunk is on a live line, of any workspace.
 * `request_needed`: this workspace is a customer that asked for numbers, or is linked at the phone company: addRequestedVoiceLine
 * checks whose number it is, and only its line pays the monthly price.
 *
 * While VOICE_LINES_ENABLED is on, the phone company must say that the number is in our main account: a customer's number, in a sub-account, is never
 * ours, whatever this workspace has asked for. No clear answer is a refusal. With the switch off nobody is asked.
 */
export async function createVoiceLine(ctx: Ctx, input: NewVoiceLine, provider: NumberProvider | null = plivoNumbers()): Promise<{ id: string }> {
  const label = input.label.trim(), trunk = input.sipTrunkId ?? null, { accountId, userId } = ctx;
  if (!label || [...label].length > 80) throw new VoiceLineError('invalid_label');
  if (!PHONE.test(input.phoneNumber)) throw new VoiceLineError('invalid_number');
  if (trunk !== null && !TRUNK.test(trunk)) throw new VoiceLineError('invalid_trunk');
  const place = voiceLinesEnabled() ? await holderOf(provider, input.phoneNumber) : { subaccountId: null };
  return withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    await lockOpenWorkspace(tx, accountId);
    await lockLineCheck(tx, accountId);
    await checkOwnLine(tx, accountId, place);
    return insertLine(tx, ctx, { label, phoneNumber: input.phoneNumber, trunk });
  }, getWorkerPrisma());
}

/**
 * Adds the line a workspace asked for, with the label of its request, and connects the two: from then on the line pays its monthly price.
 * Needs an approved request, an accepted application, the number in the sub-account of this very workspace, and what createVoiceLine needs.
 * Run again with the same number and trunk it returns the line it added before, as it stands now, so a run whose answer was lost can be repeated.
 */
export async function addRequestedVoiceLine(ctx: Ctx, input: { requestId: string; phoneNumber: string; sipTrunkId: string },
  provider: NumberProvider | null = plivoNumbers()): Promise<{ id: string; status: LineStatus }> {
  const { requestId, phoneNumber, sipTrunkId: trunk } = input, { accountId, userId } = ctx;
  if (!PHONE.test(phoneNumber)) throw new VoiceLineError('invalid_number');
  if (!TRUNK.test(trunk)) throw new VoiceLineError('invalid_trunk');
  const asked = await askProvider(accountId, phoneNumber, provider);
  return withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    await lockOpenWorkspace(tx, accountId);
    await lockLineCheck(tx, accountId);
    await confirmLink(tx, accountId, asked);
    const [request] = await tx.$queryRaw<{ status: string; label: string; line_id: string | null }[]>`SELECT status, label, line_id::text FROM voice_line_requests
      WHERE account_id=${accountId}::uuid AND id=${requestId}::uuid FOR UPDATE`;
    if (!request) throw new VoiceLineError('request_not_found');
    if (request.status === 'connected') {
      const [line] = await tx.$queryRaw<{ id: string; status: LineStatus }[]>`SELECT id::text, status FROM voice_lines WHERE account_id=${accountId}::uuid AND id=${request.line_id}::uuid
        AND deleted_at IS NULL AND phone_number=${phoneNumber} AND sip_trunk_id=${trunk}`;
      if (line) return line;
    }
    if (request.status !== 'approved') throw new VoiceLineError('request_not_approved');
    const line = await insertLine(tx, ctx, { label: request.label, phoneNumber, trunk }, { request_id: requestId });
    await tx.$executeRaw`UPDATE voice_line_requests SET status='connected', line_id=${line.id}::uuid WHERE account_id=${accountId}::uuid AND id=${requestId}::uuid`;
    return { id: line.id, status: 'pending' };
  }, getWorkerPrisma());
}

// ------------------------------------------------------------------------------ connect, activate, pause, remove (ca1-d, ca3-b)

export type VoiceLineStepCode = 'invalid_test_times' | 'line_not_found' | 'wrong_status' | 'no_trunk' | 'voice_off' | 'agent_not_ready'
  | 'no_unanswered_record' | 'answered_elsewhere' | 'calls_running' | 'rent_unpaid' | 'lines_off' | 'wallet_off' | 'provider_not_checked' | 'number_not_in_subaccount'
  | 'number_not_in_main_account' | 'workspace_closing'
  | 'link_changed' | 'kyc_not_accepted' | 'not_connected' | 'no_fallback_test' | 'tests_before_trunk_change' | 'forward_number_changed' | 'forward_to_our_line'
  | 'terms_not_ready' | 'terms_not_accepted' | 'sector_not_answered';

/** Why a step was not taken. Never holds a number. */
export class VoiceLineStepError extends Error {
  constructor(public code: VoiceLineStepCode) {
    super(code);
    this.name = 'VoiceLineStepError';
  }
}

/** Both outside tests and the phone company's record must be newer than this. */
const LINE_TEST_MS = 24 * 60 * 60 * 1000;

/** A call and the time the operator types for it, in minutes, are this close to each other. */
const SAME_CALL_MS = 10 * 60_000;

/** The ids at the phone company the answer was about. */
interface Asked { subaccountId: string; complianceId: string }

type Place = { subaccountId: string | null } | 'not_ours' | 'not_checked';

/** Who has a number, or 'not_checked' without a clear answer. Outside any transaction. */
async function holderOf(provider: NumberProvider | null, phoneNumber: string): Promise<Place> {
  const place = provider ? await provider.number(phoneNumber) : 'not_checked';
  return typeof place === 'object' && 'error' in place ? 'not_checked' : place;
}

/** Whether the phone company has this number in the sub-account linked to this workspace. Outside any transaction. Our main account is never right. */
async function askProvider(accountId: string, phoneNumber: string, provider: NumberProvider | null): Promise<Asked> {
  if (!voiceLinesEnabled()) throw new VoiceLineStepError('lines_off');
  if (!provider) throw new VoiceLineStepError('provider_not_checked');
  const [link] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ sub: string | null; application: string | null }[]>`
    SELECT subaccount_id AS sub, compliance_id AS application FROM voice_provider_accounts WHERE account_id=${accountId}::uuid`, getWorkerPrisma());
  if (!link?.sub || !link.application) throw new VoiceLineStepError('kyc_not_accepted');
  const place = await holderOf(provider, phoneNumber);
  if (place === 'not_checked') throw new VoiceLineStepError('provider_not_checked');
  if (place === 'not_ours' || place.subaccountId !== link.sub) throw new VoiceLineStepError('number_not_in_subaccount');
  return { subaccountId: link.sub, complianceId: link.application };
}

/** askProvider() for a line that was asked for, or its number for our own, which has no sub-account. */
async function askAboutLine(accountId: string, lineId: string, provider: NumberProvider | null): Promise<{ asked: Asked | null; phoneNumber: string }> {
  const [line] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ phone_number: string; requested: boolean }[]>`
    SELECT phone_number, EXISTS (SELECT 1 FROM voice_line_requests r WHERE r.account_id=l.account_id AND r.line_id=l.id) AS requested
    FROM voice_lines l WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid AND deleted_at IS NULL`, getWorkerPrisma());
  if (!line) throw new VoiceLineStepError('line_not_found');
  return { asked: line.requested ? await askProvider(accountId, line.phone_number, provider) : null, phoneNumber: line.phone_number };
}

/** The link is still the one that was asked about, and its application is accepted. Holds it: staff can change it only afterwards. */
async function confirmLink(tx: TenantTransaction, accountId: string, asked: Asked): Promise<void> {
  await workspaceLock(tx, accountId);
  const [link] = await tx.$queryRaw<{ sub: string | null; application: string | null; kyc_status: string }[]>`
    SELECT subaccount_id AS sub, compliance_id AS application, kyc_status FROM voice_provider_accounts WHERE account_id=${accountId}::uuid FOR UPDATE`;
  if (link?.sub !== asked.subaccountId || link.application !== asked.complianceId) throw new VoiceLineStepError('link_changed');
  if (link.kyc_status !== 'accepted') throw new VoiceLineStepError('kyc_not_accepted');
}

/** The workspace first, as a purge does: the audit row, and the rent, need it after the line. */
async function lockLine(tx: TenantTransaction, accountId: string, lineId: string) {
  await workspaceLock(tx, accountId);
  const [line] = await tx.$queryRaw<{ status: LineStatus; release_requested: boolean; phone_number: string; sip_trunk_id: string | null; sip_outbound_trunk_id: string | null; rent_paid_to: string | null;
    requested: boolean; not_regulated: boolean; forward_number: string | null; forward_allowed_number: string | null }[]>`
    SELECT status, release_requested_at IS NOT NULL AS release_requested, phone_number, sip_trunk_id, sip_outbound_trunk_id, rent_paid_to::text, forward_number, forward_allowed_number,
      EXISTS (SELECT 1 FROM voice_line_requests r WHERE r.account_id=voice_lines.account_id AND r.line_id=voice_lines.id) AS requested,
      EXISTS (SELECT 1 FROM voice_line_requests r WHERE r.account_id=voice_lines.account_id AND r.line_id=voice_lines.id AND r.not_regulated_at IS NOT NULL) AS not_regulated
    FROM voice_lines
    WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  if (!line) throw new VoiceLineStepError('line_not_found');
  return line;
}

/** Written so that an invalid date fails too. */
function checkTimes(...times: Date[]): void {
  const now = Date.now();
  if (!times.every((at) => at.getTime() > now - LINE_TEST_MS && at.getTime() <= now)) throw new VoiceLineStepError('invalid_test_times');
}

/**
 * The outside tests of the trunk the line has now, and what the phone company's own records say about its last 24 hours. Returns when that trunk was
 * set in this time, or null: a call that began before that says nothing about it.
 */
async function checkTests(tx: TenantTransaction, accountId: string, lineId: string, times: Date[]): Promise<Date | null> {
  const oldest = new Date(Date.now() - LINE_TEST_MS);
  const [{ changed }] = await tx.$queryRaw<{ changed: Date | null }[]>`SELECT max(created_at) AS changed FROM audit_logs
    WHERE account_id=${accountId}::uuid AND action='voice.line.trunk_changed' AND resource_id=${lineId} AND created_at > ${oldest}`;
  if (changed && times.some((at) => at <= changed)) throw new VoiceLineStepError('tests_before_trunk_change');
  // Receipts carry no workspace and the worker sees all of them: the line is this workspace's own, locked by the caller.
  // A webhook does not count: it would not show that the records are read. A paused line answers with the fallback, so the
  // record of such a call, matched with ours, is the same proof.
  const records = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_webhook_receipts r
    WHERE line_id=${lineId}::uuid AND source='record' AND direction='inbound' AND ended_at > ${oldest} AND (${changed}::timestamptz IS NULL OR initiated_at > ${changed}::timestamptz)
      AND ((answered_at IS NULL AND COALESCE(duration_seconds, 0)=0) OR (outcome='matched' AND EXISTS (SELECT 1 FROM voice_calls c
        WHERE c.account_id=${accountId}::uuid AND c.id=r.call_id AND c.line_id=r.line_id AND c.fallback IS NOT NULL))) LIMIT 1`;
  if (!records.length) throw new VoiceLineStepError('no_unanswered_record');
  // Answered at the phone company, while we took no such call, or not decided yet ('waiting', at most 15 minutes). The
  // calls our agent answered end as matched or duration_gap and do not count, so a line that was in use can be paused and
  // activated again.
  const elsewhere = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_webhook_receipts
    WHERE line_id=${lineId}::uuid AND source='record' AND direction='inbound' AND ended_at > ${oldest}
      AND (answered_at IS NOT NULL OR duration_seconds > 0) AND outcome IN ('not_active', 'unseen', 'disagrees', 'waiting') LIMIT 1`;
  if (elsewhere.length) throw new VoiceLineStepError('answered_elsewhere');
  return changed;
}

/** Both outside tests of the runbook, by the operator's word. */
export interface VoiceLineTests {
  lineId: string;
  /** When a direct SIP call without the password was refused (docs/runbooks/voice-line.md, step 7). */
  directSipRefusedAt: Date;
  /** When a normal phone call reached the right trunk and was not answered (step 8). */
  callRangAt: Date;
}

const timesOf = ({ directSipRefusedAt, callRangAt }: VoiceLineTests) => ({ direct_sip_refused_at: directSipRefusedAt.toISOString(), call_rang_at: callRangAt.toISOString() });

/**
 * A pending line becomes 'paused' (ca3-b): its callers hear the fallback, and no agent answers yet, so that the fallback is heard before the line goes
 * live. A line that is connected already stays as it is. The switch must be on: without it there is no fallback.
 */
export async function connectVoiceLine(ctx: Ctx, input: VoiceLineTests, provider: NumberProvider | null = plivoNumbers()): Promise<void> {
  const { accountId, userId } = ctx, { lineId, directSipRefusedAt, callRangAt } = input;
  checkTimes(directSipRefusedAt, callRangAt);
  if (!voiceLinesEnabled()) throw new VoiceLineStepError('lines_off');
  const { asked } = await askAboutLine(accountId, lineId, provider);
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    await lockOpenWorkspace(tx, accountId);
    if (asked) await confirmLink(tx, accountId, asked);
    const line = await lockLine(tx, accountId, lineId);
    if (line.status === 'paused') return;
    if (line.status !== 'pending') throw new VoiceLineStepError('wrong_status');
    if (!line.sip_trunk_id) throw new VoiceLineStepError('no_trunk');
    await requireFeature(tx, accountId, 'voice_agent');
    await checkTests(tx, accountId, lineId, [directSipRefusedAt, callRangAt]);
    await tx.$executeRaw`UPDATE voice_lines SET status='paused' WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await audit(tx, ctx, 'voice.line.connected', lineId, timesOf(input));
  }, getWorkerPrisma());
}

export interface VoiceLineActivation extends VoiceLineTests {
  /** The agent that answers. */
  agentId: string;
  /** When a caller heard the fallback of this line. A line that was asked for needs it (ca3-b). */
  fallbackHeardAt?: Date;
}

/**
 * Lets a line take calls. An operator step (line-cli.ts), never a member's request: both outside tests of the runbook are the
 * operator's word. The phone company's own record of an unanswered call on this line is proof that records are read and that
 * the number has the right form. Throws VoiceLineStepError, or 402 plan_limit without the voice_agent feature; a refusal
 * writes nothing.
 *
 * A line that a workspace asked for (ca3-b) must be connected, its fallback heard and stored as a call, and its number and application right at the
 * phone company; and it pays its first month here, or is not activated. Our own line needs and pays none of that. One that was paused pays what is
 * due, and without money comes back only within its days of grace. A line that pays needs both switches where this runs: with one off no price is
 * found, so it would go live unpaid, or get new days of grace.
 *
 * A line that pays also needs, before any money is taken, that the owner has accepted the calling terms in the version that counts now, and that
 * its request says the business is not in a regulated financial sector (ca3-d1). A new version stops no line that is active.
 *
 * So a line that was added as our own is looked at again, as createVoiceLine does: the workspace may be a customer by now, or its number in a
 * sub-account. With VOICE_LINES_ENABLED off the phone company is not asked, but a customer is still refused.
 *
 * Returns what happened to the month: null for our own line, else 'paid', 'none' (not due, or no price) or 'unpaid' (within its days of grace); and
 * whether the owner has asked to give the number back.
 */
export async function activateVoiceLine(ctx: Ctx, input: VoiceLineActivation, provider: NumberProvider | null = plivoNumbers(),
): Promise<{ rent: Awaited<ReturnType<typeof takeRent>> | null; releaseRequested: boolean }> {
  const { accountId, userId } = ctx, { lineId, agentId, directSipRefusedAt, callRangAt, fallbackHeardAt: heard } = input;
  const times = [directSipRefusedAt, callRangAt, ...(heard ? [heard] : [])];
  checkTimes(...times);
  const { asked, phoneNumber } = await askAboutLine(accountId, lineId, provider);
  if (asked && !heard) throw new VoiceLineStepError('no_fallback_test');
  const place = asked ? null : voiceLinesEnabled() ? await holderOf(provider, phoneNumber) : { subaccountId: null };
  return withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    await lockOpenWorkspace(tx, accountId);
    if (asked) await confirmLink(tx, accountId, asked);
    const line = await lockLine(tx, accountId, lineId);
    if (line.status !== 'pending' && line.status !== 'paused') throw new VoiceLineStepError('wrong_status');
    if (asked && line.status === 'pending') throw new VoiceLineStepError('not_connected');
    const pays = line.requested || line.rent_paid_to !== null;
    if (pays && !voiceLinesEnabled()) throw new VoiceLineStepError('lines_off');
    if (pays && !voiceWalletEnabled()) throw new VoiceLineStepError('wallet_off');
    if (pays) {
      const refusal = await voiceTermsRefusal(tx, accountId) ?? (line.not_regulated ? null : 'sector_not_answered');
      if (refusal) throw new VoiceLineStepError(refusal);
    } else if (place) await checkOwnLine(tx, accountId, place);
    if (!line.sip_trunk_id) throw new VoiceLineStepError('no_trunk');
    await requireFeature(tx, accountId, 'voice_agent');
    const [settings] = await tx.$queryRaw<{ enabled: boolean }[]>`SELECT enabled FROM voice_settings WHERE account_id=${accountId}::uuid`;
    if (!settings?.enabled) throw new VoiceLineStepError('voice_off');
    // Both switches, as when a call arrives (inbound.ts): the agent's own and its voice.
    const agents = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_agent_profiles p
      JOIN ai_agents a ON a.account_id=p.account_id AND a.id=p.agent_id
      WHERE p.account_id=${accountId}::uuid AND p.agent_id=${agentId}::uuid AND p.enabled AND a.enabled`;
    if (!agents.length) throw new VoiceLineStepError('agent_not_ready');
    const changed = await checkTests(tx, accountId, lineId, times);
    if (heard) {
      const calls = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls WHERE account_id=${accountId}::uuid AND line_id=${lineId}::uuid AND fallback IS NOT NULL
        AND started_at BETWEEN ${new Date(heard.getTime() - SAME_CALL_MS)} AND ${new Date(heard.getTime() + SAME_CALL_MS)}
        AND (${changed}::timestamptz IS NULL OR started_at > ${changed}::timestamptz) LIMIT 1`;
      if (!calls.length) throw new VoiceLineStepError('no_fallback_test');
    }
    const rent = pays ? await takeRent(tx, accountId, lineId, line.rent_paid_to) : null;
    if (rent === 'unpaid' && (line.rent_paid_to === null || rentGraceOver(line.rent_paid_to))) throw new VoiceLineStepError('rent_unpaid');
    await tx.$executeRaw`UPDATE voice_lines SET status='active', agent_id=${agentId}::uuid
      WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await audit(tx, ctx, 'voice.line.activated', lineId, { ...timesOf(input), ...(heard && { fallback_heard_at: heard.toISOString() }) });
    return { rent, releaseRequested: line.release_requested };
  }, getWorkerPrisma());
}

/**
 * Stops new calls on a line (they are refused with line_paused); running calls go on. The plan and the settings do not
 * matter, so a line can always be stopped. A line that is already paused stays as it is, without a second audit row.
 */
export async function pauseVoiceLine(ctx: Ctx, lineId: string): Promise<void> {
  const { accountId, userId } = ctx;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.status === 'paused') return;
    // A pending line takes no calls and has not passed its tests: it is not "paused".
    if (line.status !== 'active') throw new VoiceLineStepError('wrong_status');
    await tx.$executeRaw`UPDATE voice_lines SET status='paused' WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await audit(tx, ctx, 'voice.line.paused', lineId);
  }, getWorkerPrisma());
}

/** A new call holds the line's row (its foreign key) until it is stored, so it is either seen here or sees our change (inbound.ts). */
async function checkNoCalls(tx: TenantTransaction, accountId: string, lineId: string): Promise<void> {
  const live = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls WHERE account_id=${accountId}::uuid AND line_id=${lineId}::uuid
    AND status IN ('ringing', 'dialing', 'in_progress') LIMIT 1`;
  if (live.length) throw new VoiceLineStepError('calls_running');
}

/**
 * Gives a line another LiveKit trunk (ca3-b), so that its number, its calls and the time it is paid for stay. It is 'pending' again: every call is refused
 * until it has passed new outside tests. An active line must be paused first. The trunk it has already changes nothing.
 */
export async function changeVoiceLineTrunk(ctx: Ctx, lineId: string, trunk: string): Promise<void> {
  if (!TRUNK.test(trunk)) throw new VoiceLineError('invalid_trunk');
  const { accountId, userId } = ctx;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.sip_trunk_id === trunk) return;
    if (line.status === 'active') throw new VoiceLineStepError('wrong_status');
    await checkNoCalls(tx, accountId, lineId);
    await checkTrunkUse(tx, accountId, trunk, 'in');
    try {
      await tx.$executeRaw`UPDATE voice_lines SET sip_trunk_id=${trunk}, status='pending' WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    } catch (error) {
      throw dataError(error).code === '23505' ? new VoiceLineError('already_in_use') : error;
    }
    await audit(tx, ctx, 'voice.line.trunk_changed', lineId);
  }, getWorkerPrisma());
}

/**
 * The LiveKit trunk this line calls out through (ca3-c), whatever its status: calls in do not use it, and it allows no call by itself (outbound-gate.ts).
 * One trunk is never on two live lines, of any workspace. A trunk for calls in is refused. The one it has already changes nothing.
 */
export async function setVoiceLineOutboundTrunk(ctx: Ctx, lineId: string, trunk: string): Promise<void> {
  if (!TRUNK.test(trunk)) throw new VoiceLineError('invalid_trunk');
  const { accountId, userId } = ctx;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.sip_outbound_trunk_id === trunk) return;
    await checkTrunkUse(tx, accountId, trunk, 'out');
    try {
      await tx.$executeRaw`UPDATE voice_lines SET sip_outbound_trunk_id=${trunk} WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    } catch (error) {
      throw dataError(error).code === '23505' ? new VoiceLineError('already_in_use') : error;
    }
    await audit(tx, ctx, 'voice.line.outbound_trunk_changed', lineId);
  }, getWorkerPrisma());
}

/**
 * Staff called this staff phone and it was answered: calls of the line may be forwarded to it (fallback.ts). `number` must be the one the workspace
 * has set now, so a number that was changed meanwhile is not taken for the tested one. Null takes the permission back.
 */
export async function allowVoiceLineForward(ctx: Ctx, lineId: string, tested: { number: string; answeredAt: Date } | null): Promise<void> {
  if (tested) {
    checkTimes(tested.answeredAt);
    if (!voiceLinesEnabled()) throw new VoiceLineStepError('lines_off');
  }
  const { accountId, userId } = ctx, allowed = tested?.number ?? null;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (tested) {
      if (line.forward_number !== allowed) throw new VoiceLineStepError('forward_number_changed');
      const [ours] = await tx.$queryRaw<{ yes: boolean }[]>`SELECT crm_voice_number_is_line(${allowed}) AS yes`;
      if (ours.yes) throw new VoiceLineStepError('forward_to_our_line');
    }
    if (line.forward_allowed_number === allowed) return;
    await tx.$executeRaw`UPDATE voice_lines SET forward_allowed_number=${allowed} WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await audit(tx, ctx, tested ? 'voice.line.forward_allowed' : 'voice.line.forward_stopped', lineId, tested ? { answered_at: tested.answeredAt.toISOString() } : {});
  }, getWorkerPrisma());
}

/**
 * Takes a line out of use: its number, its trunk and its place under voice_lines are free again. An active line must be
 * paused first, and its running calls must have ended. The row stays, because its calls and late records of the phone company still belong to it. Like a pause it
 * works whatever the plan or the settings say.
 *
 * The number is not given back: only a person does that at the phone company. Staff get an item for it (ca3-b), kept up to date by line-check.ts.
 */
export async function removeVoiceLine(ctx: Ctx, lineId: string): Promise<void> {
  const { accountId, userId } = ctx;
  await withTenant({ accountId, userId, role: 'owner' }, async (tx) => {
    const line = await lockLine(tx, accountId, lineId);
    if (line.status !== 'pending' && line.status !== 'paused') throw new VoiceLineStepError('wrong_status');
    await checkNoCalls(tx, accountId, lineId);
    await tx.$executeRaw`UPDATE voice_lines SET deleted_at=now() WHERE account_id=${accountId}::uuid AND id=${lineId}::uuid`;
    await audit(tx, ctx, 'voice.line.removed', lineId);
    const [link] = await tx.$queryRaw<{ sub: string | null }[]>`SELECT subaccount_id AS sub FROM voice_provider_accounts WHERE account_id=${accountId}::uuid`;
    // Our own line with the switch off: nothing new happens. A customer's number costs money whatever the switch says here.
    if (!link?.sub && !line.requested && !line.release_requested && !voiceLinesEnabled()) return;
    await openLineLeft(tx, accountId, { id: lineId, phone_number: line.phone_number, sip_trunk_id: line.sip_trunk_id, used_elsewhere: false }, link?.sub ?? null, 'removed:at_once');
    await endReleaseItems(tx, accountId);
  }, getWorkerPrisma());
}
