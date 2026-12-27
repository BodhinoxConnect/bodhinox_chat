/**
 * LiveKit: browser test calls, from the web server (ca1-e, design 3.8), and calls the AI makes, from the worker (ca3-c). SERVER ONLY: it reads
 * LIVEKIT_API_SECRET.
 *
 * Two kinds of token, both signed with `jose`:
 *  - the browser's: one room, microphone only, two minutes to join, identity `tester`. It never carries `roomConfig`,
 *    because a dispatch in the token would put the claim in the member's browser.
 *  - the server's own, 60 s, for three calls of the room service: CreateRoom and DeleteRoom (grant roomCreate) and
 *    RemoveParticipant (grant roomAdmin for that one room). A dial has one of its own (grant sip.call).
 *
 * The app closes only rooms that it made itself. It never touches the room of a call that came in by phone.
 * Nothing here logs. An error carries codes and an HTTP status, never a token, a secret, a claim, a room name, a phone number or a reply.
 *
 * Read on 23 December 2026: https://docs.livekit.io/frontends/authentication/tokens.md and
 * https://docs.livekit.io/reference/other/roomservice-api.md. On 27 December 2026: https://docs.livekit.io/reference/telephony/sip-api.md
 */
import { SignJWT } from 'jose';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { assertJobLease } from '@/lib/jobs/lease';
import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { voiceLivekitUrl } from './connect-src';

/** One person per room, so no id is needed. Never the member's id, name or email. */
export const TESTER_IDENTITY = 'tester';
/** Limits only the first connection; LiveKit gives a connected browser fresh tokens of its own. */
export const BROWSER_TOKEN_SECONDS = 120;
const SERVER_TOKEN_SECONDS = 60;
/** Each request to LiveKit. */
export const LIVEKIT_TIMEOUT_MS = 8_000;
/** A room nobody joined, and a room the tester left. */
export const ROOM_EMPTY_SECONDS = 60;
export const ROOM_DEPARTURE_SECONDS = 10;
/** The room of a call we make: the agent gets ready in it before the phone is dialled. */
export const DIAL_ROOM_EMPTY_SECONDS = 120;
/** The one who is phoned, in the room. Never a number or a name. */
export const CALLEE_IDENTITY = 'callee';
/** How long the phone may ring. LiveKit allows 80 s at most. */
export const DIAL_RINGING_SECONDS = 45;
/** LiveKit ends a call we made this long after its longest time, when our agent did not. */
const DIAL_SPARE_SECONDS = 60;

export interface LivekitConfig {
  /** wss://<project>.livekit.cloud, as the browser gets it. */
  url: string;
  apiKey: string;
  apiSecret: string;
  agentName: string;
}

type Env = Record<string, string | undefined>;

/**
 * The four settings, or null when one is missing or malformed (the test button is then hidden and the route answers
 * 503). `publicUrl` is the literal process.env.NEXT_PUBLIC_VOICE_LIVEKIT_URL, which Next puts in at build.
 */
export function livekitConfig(env: Env = process.env, publicUrl: string | undefined = process.env.NEXT_PUBLIC_VOICE_LIVEKIT_URL): LivekitConfig | null {
  const url = voiceLivekitUrl(publicUrl);
  const apiKey = env.LIVEKIT_API_KEY ?? '', apiSecret = env.LIVEKIT_API_SECRET ?? '', agentName = env.VOICE_LIVEKIT_AGENT_NAME ?? '';
  if (!url || !/^[A-Za-z0-9]{8,64}$/.test(apiKey) || !/^[\x21-\x7e]{32,256}$/.test(apiSecret) || !/^[A-Za-z0-9_-]{1,64}$/.test(agentName)) return null;
  return { url, apiKey, apiSecret, agentName };
}

export type LivekitFailure = 'timeout' | 'unreachable' | 'refused' | 'unreadable';

/**
 * The refusals LiveKit's server gives before it hands a dial to its phone part, each with its HTTP status. THE ONLY ANSWERS THAT PROVE THAT
 * NOBODY WAS PHONED (dialPhone). Never add one to spare staff an item in the review list: a wrong one here phones a person twice.
 */
const TWIRP_REFUSALS = { invalid_argument: 400, malformed: 400, unauthenticated: 401, permission_denied: 403, not_found: 404, bad_route: 404 } as const;
export type TwirpRefusal = keyof typeof TWIRP_REFUSALS;

/** The code of a refusal when it is on the list, with the status that belongs to it, and says nothing of a phone call; else null. */
function twirpRefusal(status: number, reply: { code?: unknown; meta?: unknown } | null): TwirpRefusal | null {
  const code = reply?.code;
  if (typeof code !== 'string' || !Object.hasOwn(TWIRP_REFUSALS, code) || TWIRP_REFUSALS[code as TwirpRefusal] !== status) return null;
  // LiveKit gives the phone network's own answer (sip_status_code) beside a code of this list: then somebody was dialled.
  return Object.keys(reply?.meta ?? {}).some((key) => key.startsWith('sip_')) ? null : code as TwirpRefusal;
}

/** LiveKit did not do what was asked. `status` is its HTTP status, 0 when there was no reply. `twirp` is null for every code not on the list. */
export class LivekitError extends Error {
  constructor(readonly code: LivekitFailure, readonly status = 0, readonly twirp: TwirpRefusal | null = null) {
    super(`livekit ${code}`);
    this.name = 'LivekitError';
  }
}

const seconds = (now: Date) => Math.floor(now.getTime() / 1000);

/** What a token allows. LiveKit reads rooms from `video` and phone calls from `sip`. */
type Grants = { video: Record<string, unknown> } | { sip: { call: true } };

async function sign(config: LivekitConfig, grants: Grants, lifetime: number, now: Date, identity?: string): Promise<string> {
  const from = seconds(now);
  const jwt = new SignJWT(grants).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer(config.apiKey).setNotBefore(from).setExpirationTime(from + lifetime);
  if (identity) jwt.setSubject(identity);
  return jwt.sign(new TextEncoder().encode(config.apiSecret));
}

/**
 * The token the member's browser joins its one room with. Every grant is written out: LiveKit allows what a token leaves
 * out, so `canPublishData` must be an explicit false.
 */
export function browserToken(config: LivekitConfig, room: string, now: Date = new Date()): Promise<string> {
  return sign(config, { video: {
    roomJoin: true, room, canPublish: true, canPublishSources: ['microphone'], canSubscribe: true, canPublishData: false, canUpdateOwnMetadata: false,
  } }, BROWSER_TOKEN_SECONDS, now, TESTER_IDENTITY);
}

type Method = 'RoomService/CreateRoom' | 'RoomService/DeleteRoom' | 'RoomService/RemoveParticipant' | 'SIP/CreateSIPParticipant';

/**
 * One Twirp call, sent once. Gives the reply, null when it cannot be read. One that is not 2xx is 'refused', except "not found" where the caller
 * says that counts as done. In a job that lost its lease nothing is sent, and the error of the lease comes out as it is.
 */
async function call(config: LivekitConfig, method: Method, grants: Grants, body: Record<string, unknown>, missingIsFine: boolean,
  headers: Record<string, string> = {}): Promise<unknown> {
  const token = await sign(config, grants, SERVER_TOKEN_SECONDS, new Date());
  // Right before the request: another worker has the job when this throws.
  assertJobLease();
  // One limit for the request and its reply together.
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), LIVEKIT_TIMEOUT_MS);
  try {
    const response = await fetch(`https://${config.url.slice('wss://'.length)}/twirp/livekit.${method}`, {
      method: 'POST', headers: { ...headers, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: limit.signal, redirect: 'error', cache: 'no-store',
    });
    // Twirp: { code: 'not_found', msg, meta }. The message is never read: it can name the room or the number.
    const reply = await response.json().catch(() => null) as { code?: unknown; meta?: unknown } | null;
    if (response.ok || (missingIsFine && (response.status === 404 || reply?.code === 'not_found'))) return reply;
    throw new LivekitError('refused', response.status, twirpRefusal(response.status, reply));
  } catch (error) {
    if (error instanceof LivekitError) throw error;
    // The cause is dropped on purpose: fetch errors can quote the request.
    throw new LivekitError(limit.signal.aborted ? 'timeout' : 'unreachable');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates the room of one browser test and dispatches the voice agent to it with the claim. One person at most (agents
 * do not count). The claim goes to LiveKit and the voice service only: never to the browser and never into a token.
 * NEVER TRY AGAIN after a failure: the first request may have worked.
 */
export const createTestRoom = (config: LivekitConfig, input: { room: string; claim: string }) => createRoom(config, input, ROOM_EMPTY_SECONDS);

/** The same for a call the AI makes (ca3-c): only the agent joins. Nobody is phoned before dialPhone(). */
export const createDialRoom = (config: LivekitConfig, input: { room: string; claim: string }) => createRoom(config, input, DIAL_ROOM_EMPTY_SECONDS);

async function createRoom(config: LivekitConfig, input: { room: string; claim: string }, emptySeconds: number): Promise<void> {
  await call(config, 'RoomService/CreateRoom', { video: { roomCreate: true } }, {
    name: input.room, empty_timeout: emptySeconds, departure_timeout: ROOM_DEPARTURE_SECONDS, max_participants: 1,
    agents: [{ agent_name: config.agentName, metadata: JSON.stringify({ v: 1, claim: input.claim }) }],
  }, false);
}

export interface Dial {
  /** voice_calls.id. Sent as LiveKit's request id, for its support only: nothing relies on it. */
  callId: string;
  /** voice_calls.livekit_call_id, `out_<uuid>`. */
  room: string;
  /** voice_lines.sip_outbound_trunk_id. */
  trunkId: string;
  /** Digits with 91, without +, as voice_call_requests.phone_number. No other country is dialled. */
  to: string;
  /** The line's number in the same form, through dncNumber(): voice_lines.phone_number may hold 910 and ten digits, which nobody can phone back. */
  from: string;
  /** voice_calls.max_call_seconds, after the hold. */
  maxCallSeconds: number;
}

/**
 * Proof that the phone was not dialled, and the only one dialPhone() gives. The message is the code for the call. `reason`: a setting is missing,
 * our own check refused the input, staging may not phone this number, the last check was too long ago, or what LiveKit answered. It may be logged.
 */
export class DialRefusedError extends NotDispatchedError {
  constructor(readonly reason: 'not_configured' | 'input' | 'staging' | 'too_late' | TwirpRefusal) {
    super('dial_refused');
    this.name = 'DialRefusedError';
  }
}

const DIAL_INPUT: [field: Exclude<keyof Dial, 'maxCallSeconds'>, form: RegExp][] = [
  ['callId', /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/], ['room', /^out_[0-9a-f-]{36}$/], ['trunkId', /^[A-Za-z0-9_-]{1,128}$/],
  ['to', /^91[2-9][0-9]{9}$/], ['from', /^(?!910)[1-9][0-9]{7,14}$/],
];

/**
 * Phones one person into the room, with one request that is NEVER REPEATED. Call it only inside dispatchOnce(), after the last check
 * (ca3-c). It returns when LiveKit took the order; the phone rings after that, and how it ends is learned from the agent and the phone company.
 * DialRefusedError: nobody was phoned. EVERY OTHER ERROR, also one LiveKit answered with, MAY MEAN THAT THE PHONE RINGS.
 */
export async function dialPhone(config: LivekitConfig | null, dial: Dial): Promise<{ sipCallId: string }> {
  if (!config) throw new DialRefusedError('not_configured');
  if (DIAL_INPUT.some(([field, form]) => !form.test(dial[field])) || !Number.isInteger(dial.maxCallSeconds) || dial.maxCallSeconds < 1) throw new DialRefusedError('input');
  try { assertStagingRecipient('voice', dial.to); } catch { throw new DialRefusedError('staging'); }
  const reply = await call(config, 'SIP/CreateSIPParticipant', { sip: { call: true } }, {
    sip_trunk_id: dial.trunkId, sip_call_to: `+${dial.to}`,
    // Always: without it LiveKit takes any number of the trunk.
    sip_number: `+${dial.from}`,
    room_name: dial.room, participant_identity: CALLEE_IDENTITY, participant_name: CALLEE_IDENTITY,
    // Else the number is in the participant's data.
    hide_phone_number: true,
    ringing_timeout: `${DIAL_RINGING_SECONDS}s`, max_call_duration: `${dial.maxCallSeconds + DIAL_SPARE_SECONDS}s`, wait_until_answered: false,
  }, false, { 'X-Livekit-Request-Id': dial.callId }).catch((error: unknown) => {
    if (error instanceof LivekitError && error.twirp !== null) throw new DialRefusedError(error.twirp);
    throw error;
  }) as { sip_call_id?: unknown } | null;
  const sipCallId = reply?.sip_call_id;
  // LiveKit said yes to something we cannot read: the phone may ring.
  if (typeof sipCallId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sipCallId)) throw new LivekitError('unreadable', 200);
  return { sipCallId };
}

/**
 * Takes the tester out and makes LiveKit Cloud refuse every token issued up to now, the refreshed ones too. A room or a
 * person that is already gone counts as done.
 */
export async function removeTester(config: LivekitConfig, room: string, now: Date = new Date()): Promise<void> {
  // One second ahead, so a token issued within this second is refused too. LiveKit accepts a cutoff within 60 s of its clock.
  await call(config, 'RoomService/RemoveParticipant', { video: { roomAdmin: true, room } }, { room, identity: TESTER_IDENTITY, revoke_token_ts: seconds(now) + 1 }, true);
}

/** Deletes the room; one that is already gone counts as done. */
export async function deleteRoom(config: LivekitConfig, room: string): Promise<void> {
  await call(config, 'RoomService/DeleteRoom', { video: { roomCreate: true } }, { room }, true);
}

/**
 * Closes the room of a browser test: the person first, then the room. Deleting alone is not enough, because LiveKit
 * makes a room again when somebody joins with a valid token. Both are tried; false when either failed (the room then
 * closes by itself after the tester has left).
 */
export async function closeTestRoom(config: LivekitConfig, room: string): Promise<boolean> {
  let closed = true;
  // The room is deleted even when the person could not be removed: that disconnects everybody in it.
  for (const step of [() => removeTester(config, room), () => deleteRoom(config, room)]) await step().catch(() => { closed = false; });
  return closed;
}
