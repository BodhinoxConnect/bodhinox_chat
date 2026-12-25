/**
 * LiveKit, as the web server uses it for browser test calls (ca1-e, design 3.8). SERVER ONLY: it reads LIVEKIT_API_SECRET.
 *
 * Two kinds of token, both signed with `jose`:
 *  - the browser's: one room, microphone only, two minutes to join, identity `tester`. It never carries `roomConfig`,
 *    because a dispatch in the token would put the claim in the member's browser.
 *  - the server's own, 60 s, for three calls of the room service: CreateRoom and DeleteRoom (grant roomCreate) and
 *    RemoveParticipant (grant roomAdmin for that one room).
 *
 * The app closes only rooms of browser tests that it made itself. It never touches the room of a phone call.
 * Nothing here logs. An error carries a code and an HTTP status, never a token, a secret, a claim, a room name or a reply.
 *
 * Read on 23 December 2026: https://docs.livekit.io/frontends/authentication/tokens.md and
 * https://docs.livekit.io/reference/other/roomservice-api.md
 */
import { SignJWT } from 'jose';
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

export type LivekitFailure = 'timeout' | 'unreachable' | 'refused';

/** LiveKit did not do what was asked. `status` is its HTTP status, 0 when there was no reply. */
export class LivekitError extends Error {
  constructor(readonly code: LivekitFailure, readonly status = 0) {
    super(`livekit ${code}`);
    this.name = 'LivekitError';
  }
}

const seconds = (now: Date) => Math.floor(now.getTime() / 1000);

async function sign(config: LivekitConfig, video: Record<string, unknown>, lifetime: number, now: Date, identity?: string): Promise<string> {
  const from = seconds(now);
  const jwt = new SignJWT({ video }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer(config.apiKey).setNotBefore(from).setExpirationTime(from + lifetime);
  if (identity) jwt.setSubject(identity);
  return jwt.sign(new TextEncoder().encode(config.apiSecret));
}

/**
 * The token the member's browser joins its one room with. Every grant is written out: LiveKit allows what a token leaves
 * out, so `canPublishData` must be an explicit false.
 */
export function browserToken(config: LivekitConfig, room: string, now: Date = new Date()): Promise<string> {
  return sign(config, {
    roomJoin: true, room, canPublish: true, canPublishSources: ['microphone'], canSubscribe: true, canPublishData: false, canUpdateOwnMetadata: false,
  }, BROWSER_TOKEN_SECONDS, now, TESTER_IDENTITY);
}

type Method = 'CreateRoom' | 'DeleteRoom' | 'RemoveParticipant';

/** One Twirp call. A reply that is not 2xx is 'refused', except "not found" where the caller says that counts as done. */
async function call(config: LivekitConfig, method: Method, video: Record<string, unknown>, body: Record<string, unknown>, missingIsFine: boolean): Promise<void> {
  const token = await sign(config, video, SERVER_TOKEN_SECONDS, new Date());
  // One limit for the request and its reply together.
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), LIVEKIT_TIMEOUT_MS);
  try {
    const response = await fetch(`https://${config.url.slice('wss://'.length)}/twirp/livekit.RoomService/${method}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: limit.signal, redirect: 'error', cache: 'no-store',
    });
    // Twirp: { code: 'not_found', msg }. Only the code is read; the message can name the room.
    const reply = await response.json().catch(() => null) as { code?: unknown } | null;
    if (response.ok || (missingIsFine && (response.status === 404 || reply?.code === 'not_found'))) return;
    throw new LivekitError('refused', response.status);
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
export function createTestRoom(config: LivekitConfig, input: { room: string; claim: string }): Promise<void> {
  return call(config, 'CreateRoom', { roomCreate: true }, {
    name: input.room, empty_timeout: ROOM_EMPTY_SECONDS, departure_timeout: ROOM_DEPARTURE_SECONDS, max_participants: 1,
    agents: [{ agent_name: config.agentName, metadata: JSON.stringify({ v: 1, claim: input.claim }) }],
  }, false);
}

/**
 * Takes the tester out and makes LiveKit Cloud refuse every token issued up to now, the refreshed ones too. A room or a
 * person that is already gone counts as done.
 */
export function removeTester(config: LivekitConfig, room: string, now: Date = new Date()): Promise<void> {
  // One second ahead, so a token issued within this second is refused too. LiveKit accepts a cutoff within 60 s of its clock.
  return call(config, 'RemoveParticipant', { roomAdmin: true, room }, { room, identity: TESTER_IDENTITY, revoke_token_ts: seconds(now) + 1 }, true);
}

/** Deletes the room; one that is already gone counts as done. */
export function deleteRoom(config: LivekitConfig, room: string): Promise<void> {
  return call(config, 'DeleteRoom', { roomCreate: true }, { room }, true);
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
