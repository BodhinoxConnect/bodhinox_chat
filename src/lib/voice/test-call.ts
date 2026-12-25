/**
 * Browser test calls (ca1-e, design 3.8): a member talks to an AI agent through the microphone. Server only.
 *
 * A test is a normal voice_calls row (channel web_test). The row, its `arrived` event and its single-use claim are
 * written in ONE worker transaction, or not at all. LiveKit is asked only AFTER the commit, so no lock is held while it
 * answers. The claim goes to LiveKit's agent dispatch and nowhere else: not into the reply, a log, an error or the
 * browser's token.
 *
 * LOCKS: first the per-workspace test lock (start only; two starts then wait for each other), then the call row, then
 * its token rows. The platform-wide live-call lock is never taken here; ca1-b takes it when the claim is used.
 *
 * WORKER CLIENT: the app role cannot write voice_calls, voice_call_events or voice_call_tokens. Both transactions run
 * inside withTenant for the account of the session, so row security still scopes every statement.
 *
 * There is no outbound dialling here and no phone number. The app closes only rooms of tests it made itself.
 * Limits (assumed, owner to confirm): one open test per member, 10 an hour per member (the route), 30 a day per workspace.
 */
import { randomUUID } from 'node:crypto';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { RateLimitOptions } from '@/lib/rate-limit';
import { applyVoiceEvent } from './apply-event';
import { createClaim, endCallTokens, lockCall } from './call-tokens';
import { effectiveMaxCallSeconds, voiceSettingsOrDefault } from './config';
import { voiceGateRefusal } from './inbound';
import { BROWSER_TOKEN_SECONDS, browserToken, closeTestRoom, createTestRoom, livekitConfig, type LivekitConfig } from './livekit';
import { nextVoiceState } from './state';

/** The longest browser test, whatever the agent's own limit says. */
export const TEST_CALL_MAX_SECONDS = 300;
/** Tests a workspace may start in 24 hours, counted from its rows. */
export const TEST_CALLS_PER_DAY = 30;
/** Starts per member, counted by the route before anything is read. */
export const TEST_CALL_START_LIMIT: RateLimitOptions = { limit: 10, windowMs: 3_600_000 };
/** Ending a test and asking whether tests are set up. */
export const TEST_CALL_ACTION_LIMIT: RateLimitOptions = { limit: 60, windowMs: 60_000 };

export interface TestCallMember { accountId: string; userId: string; role: 'owner' | 'admin' | 'agent' | 'viewer' }

export type TestCallCode =
  | 'not_configured' | 'ai_off' | 'line_off' | 'no_agent' | 'plan_off' | 'workspace_suspended'
  | 'test_running' | 'test_limit' | 'dispatch_failed' | 'not_found';

const STATUS: Readonly<Record<TestCallCode, number>> = {
  not_configured: 503, ai_off: 409, line_off: 409, no_agent: 409, plan_off: 409, workspace_suspended: 409,
  test_running: 409, test_limit: 429, dispatch_failed: 502, not_found: 404,
};

/** An expected "no". `callId` is set only for test_running: the member's own open test, so the panel can end it. */
export class TestCallError extends Error {
  readonly status: number;
  constructor(readonly code: TestCallCode, readonly callId: string | null = null) {
    super(code);
    this.name = 'TestCallError';
    this.status = STATUS[code];
  }
}

export interface StartedTestCall {
  call_id: string;
  /** The LiveKit address the browser connects to. */
  url: string;
  /** For this one room, microphone only. Not the claim. */
  token: string;
  /** Seconds the browser has to join. */
  expires_in: number;
  /** The panel ends the test 10 s after this, counted from joining. */
  max_call_seconds: number;
}

type Livekit = Pick<typeof import('./livekit'), 'createTestRoom' | 'browserToken' | 'closeTestRoom'>;
const LIVEKIT: Livekit = { createTestRoom, browserToken, closeTestRoom };

export interface TestCallDeps {
  /** Null when a LiveKit setting is missing. */
  config?: LivekitConfig | null;
  livekit?: Livekit;
}

/** False while a LiveKit setting is missing: the test button is hidden. Says nothing about the workspace. */
export function testCallsConfigured(): boolean {
  return livekitConfig() !== null;
}

const inWorkspace = <T>(member: TestCallMember, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: member.accountId, userId: member.userId, role: member.role }, work, getWorkerPrisma());

/** Route, code and nothing else: never a room name, a claim, a token or an id. */
function note(step: string, code: string): void {
  console.warn('[voice] test call', { step, code });
}

type Stored = { callId: string; room: string; claim: string; maxCallSeconds: number };

/** One transaction: the limits, then the call, its first event and its claim. A refusal has written nothing. */
async function storeTestCall(tx: TenantTransaction, member: TestCallMember, agentId: string): Promise<Stored | TestCallError> {
  // Two tabs or a double click wait here for each other. Per workspace, because the daily limit is counted from rows.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('voice_test_call'), hashtext(${member.accountId}))`;

  const refused = await voiceGateRefusal(tx, member.accountId, agentId);
  if (refused) return new TestCallError(refused);

  // Open: not ended, and the member has not asked to end it (a claimed test waits for the voice service to finish).
  const [open] = await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text FROM voice_calls c
    WHERE c.account_id = ${member.accountId}::uuid AND c.channel = 'web_test' AND c.started_by = ${member.userId}::uuid
      AND c.status IN ('ringing', 'in_progress')
      AND NOT EXISTS (SELECT 1 FROM voice_call_events e
        WHERE e.account_id = c.account_id AND e.call_id = c.id AND e.event_key = 'app:end_requested')
    ORDER BY c.started_at DESC LIMIT 1`;
  if (open) return new TestCallError('test_running', open.id);

  const [day] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM voice_calls
    WHERE account_id = ${member.accountId}::uuid AND channel = 'web_test' AND started_at > now() - interval '24 hours'`;
  if (day.n >= TEST_CALLS_PER_DAY) return new TestCallError('test_limit');

  // The gate proved that the profile exists and is on.
  const [profile] = await tx.$queryRaw<{ language: string; max_call_seconds: number | null }[]>`SELECT language, max_call_seconds
    FROM voice_agent_profiles WHERE account_id = ${member.accountId}::uuid AND agent_id = ${agentId}::uuid`;
  if (!profile) return new TestCallError('no_agent');
  const [settings] = await tx.$queryRaw<{ enabled: boolean; recording_mode: 'off' | 'on'; retention_days: number; default_max_call_seconds: number }[]>`
    SELECT enabled, recording_mode, retention_days, default_max_call_seconds FROM voice_settings WHERE account_id = ${member.accountId}::uuid`;
  const maxCallSeconds = Math.min(TEST_CALL_MAX_SECONDS,
    effectiveMaxCallSeconds(profile.max_call_seconds, voiceSettingsOrDefault(settings).default_max_call_seconds));

  const now = new Date();
  const arrived = nextVoiceState(null, { type: 'arrived', at: now }, now);
  if (!arrived) throw new Error('voice state refused a new call');
  const room = `app_${randomUUID()}`;
  const [call] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO voice_calls(account_id, channel, direction, purpose, status, agent_id, livekit_call_id, language, max_call_seconds,
      started_at, last_event_at, started_by)
    VALUES(${member.accountId}::uuid, 'web_test', 'inbound', 'inbound', ${arrived.patch.status}, ${agentId}::uuid, ${room}, ${profile.language},
      ${maxCallSeconds}::int, ${arrived.patch.started_at}::timestamptz, ${arrived.patch.last_event_at}::timestamptz, ${member.userId}::uuid)
    RETURNING id::text`;
  await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
    VALUES(${member.accountId}::uuid, ${call.id}::uuid, 'app:arrived', 'arrived', 'app', true, ${now}::timestamptz)`;
  const { claim } = await createClaim(tx, { callId: call.id, agentId });
  return { callId: call.id, room, claim, maxCallSeconds };
}

/**
 * Starts a browser test for `agentId`. Throws TestCallError for every expected "no"; nothing is stored then, except
 * after a failed dispatch, where the call stays as `failed` with `dispatch_failed`.
 */
export async function startTestCall(member: TestCallMember, agentId: string, deps: TestCallDeps = {}): Promise<StartedTestCall> {
  const config = deps.config === undefined ? livekitConfig() : deps.config;
  const livekit = deps.livekit ?? LIVEKIT;
  if (!config) throw new TestCallError('not_configured');
  if (!aiDeploymentEnabled()) throw new TestCallError('ai_off');

  const stored = await inWorkspace(member, (tx) => storeTestCall(tx, member, agentId));
  if (stored instanceof TestCallError) throw stored;

  try {
    // Signed first: nothing can fail between the room and the reply.
    const token = await livekit.browserToken(config, stored.room);
    await livekit.createTestRoom(config, { room: stored.room, claim: stored.claim });
    return { call_id: stored.callId, url: config.url, token, expires_in: BROWSER_TOKEN_SECONDS, max_call_seconds: stored.maxCallSeconds };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    note('dispatch', code === 'timeout' || code === 'unreachable' || code === 'refused' ? code : 'failed');
    // No second try: the first may have worked. A late agent then gets call_closed for its claim.
    // When this cannot be stored, the room is closed all the same: an agent may be in it. The sweep then closes the call.
    await inWorkspace(member, async (tx) => {
      const call = await lockCall(tx, stored.callId);
      if (!call) return;
      await applyVoiceEvent(tx, call, { type: 'failed', at: new Date(), code: 'dispatch_failed' }, { key: 'app:dispatch_failed', kind: 'dispatch_failed', source: 'app' });
      await endCallTokens(tx, call.id);
    }).catch(() => note('dispatch', 'not_stored'));
    if (!(await livekit.closeTestRoom(config, stored.room))) note('dispatch', 'room_not_closed');
    throw new TestCallError('dispatch_failed');
  }
}

/**
 * Ends a browser test. Only its starter or an admin may; anything else, a phone call included, is `not_found`.
 *  - claim not used yet: the call becomes `missed` (ended by staff, test_cancelled) and its claim dies.
 *  - claim used: the event `end_requested` is stored. The test no longer counts as open; the result still comes from
 *    the voice service's finish, or from the sweep.
 *  - already ended: nothing changes, and LiveKit is not asked.
 * The room of a test that was still open is closed after the commit. A failure there does not fail the request: the
 * browser has left, so LiveKit closes the room by itself.
 */
export async function endTestCall(member: TestCallMember, callId: string, deps: TestCallDeps = {}): Promise<{ ended: true }> {
  const config = deps.config === undefined ? livekitConfig() : deps.config;
  const livekit = deps.livekit ?? LIVEKIT;

  const room = await inWorkspace(member, async (tx) => {
    const call = await lockCall(tx, callId);
    if (!call || call.channel !== 'web_test') return null;
    const [row] = await tx.$queryRaw<{ started_by: string | null }[]>`SELECT started_by::text FROM voice_calls
      WHERE account_id = ${member.accountId}::uuid AND id = ${call.id}::uuid`;
    const admin = member.role === 'owner' || member.role === 'admin';
    if (!row || (!admin && row.started_by !== member.userId)) return null;

    // An ended call: 200, nothing changes, and no room is touched.
    if (call.status !== 'ringing' && call.status !== 'in_progress') return '';

    // Call, then tokens: the one lock order. A claim that arrives now waits here and then finds the call closed.
    const tokens = await tx.$queryRaw<{ used: boolean }[]>`SELECT claimed_at IS NOT NULL AS used FROM voice_call_tokens
      WHERE call_id = ${call.id}::uuid ORDER BY issue_no FOR UPDATE`;
    const now = new Date();
    if (tokens.some((token) => token.used)) {
      await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
        VALUES(${member.accountId}::uuid, ${call.id}::uuid, 'app:end_requested', 'end_requested', 'app', false, ${now}::timestamptz)
        ON CONFLICT DO NOTHING`;
    } else {
      await applyVoiceEvent(tx, call, { type: 'ended', at: now, by: 'staff', reason: 'test_cancelled', answeredAt: null, durationSeconds: null },
        { key: 'app:test_cancelled', kind: 'ended', source: 'app' });
      await endCallTokens(tx, call.id);
    }
    return call.livekit_call_id;
  });
  if (room === null) throw new TestCallError('not_found');

  // Only a room this app made: the name of a test starts with app_. Never the room of a phone call.
  if (config && room.startsWith('app_') && !(await livekit.closeTestRoom(config, room))) note('end', 'room_not_closed');
  return { ended: true };
}
