/**
 * The shared front of /api/internal/voice/* (ca1-b, design 2.4 and 4.1; called by the voice service, server to server).
 * No cookie, no Origin check: the signature proves the service and the per-call token proves the call.
 *
 * Order: secrets set, key id, limit (per key id, or per address for a stranger, who is refused here), body, signature
 * (HMAC, clock), one-time number, platform limit of claim, strict body, token, limit per token, work. The one-time number is stored on its own and fails closed, so a signed request is
 * used up even when its work fails; the service signs every retry again.
 *
 * Replies: { error: "<code>" } and nothing else, except `fallback` on a refused inbound (ca3-b). Logs: route, code, key id, duration and a short account hash. Never a
 * phone number, spoken text, token, nonce, body or room name.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { z } from 'zod';
import { errorName, hashAccount } from '@/lib/ai/log';
import { BodyTimeoutError, BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { requestIpKey } from '@/lib/auth/request-ip';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { checkLocalRateLimit, checkRateLimit, type RateLimitOptions, type RateLimitResult } from '@/lib/rate-limit';
import { resolveToken, VOICE_TOKEN_PATTERN, type TokenRef, type VoiceAction } from './call-tokens';
import type { VoiceFallback } from './fallback';
import { namedKeyId, verifyVoiceRequest, VOICE_SIGNATURE_HEADER, voiceInternalSettings, voicePath } from './internal-auth';
import { VOICE_BODY_CAPS, VOICE_FRONT_RATE, VOICE_ROUTE_RATES, type VoiceRoute } from './limits';

/** Every code a voice route may answer with. The voice service reads them; add, never rename. */
export const VOICE_ERROR_CODES = [
  'bad_signature', 'stale', 'replayed', 'token_invalid', 'token_expired', 'token_revoked',
  'action_not_allowed', 'body_timeout', 'too_large', 'invalid', 'rate_limited', 'internal',
  'not_configured', 'unavailable', 'busy', 'storage_unavailable',
  'claim_unknown', 'claim_expired', 'claim_used', 'call_closed', 'stale_attempt',
  'voice_off', 'line_unknown', 'line_paused', 'line_off', 'no_agent', 'plan_off', 'workspace_suspended', 'workspace_busy', 'platform_busy',
  'call_limit', 'recording_off', 'recording_done',
  // ca2-b, actions only.
  'not_found', 'not_answered', 'not_confirmed', 'action_limit', 'step_used',
  // ca3-a, inbound only: the calling balance or a spending limit is used up.
  'no_balance', 'spend_cap',
  // ca3-b, inbound only: the monthly price of the number is unpaid.
  'rent_due',
] as const;
export type VoiceErrorCode = (typeof VOICE_ERROR_CODES)[number];

/** An expected "no". Throw it anywhere in `work` (inside a transaction it also rolls back). `fallback` (ca3-b): `inbound` only. */
export class VoiceRefusal extends Error {
  constructor(readonly status: number, readonly code: VoiceErrorCode, readonly retryAfterSeconds?: number, readonly fallback?: VoiceFallback) {
    super(code);
    this.name = 'VoiceRefusal';
  }
}

export interface VoiceLogEvent {
  route: VoiceRoute;
  code: string;
  kid?: string | null;
  ms?: number;
  accountId?: string | null;
  /** Logged by class name only. */
  error?: unknown;
}

/** One content-free line. Also for notes such as turn_conflict; `code` is a fixed word, never a value. */
export function logVoice({ route, code, kid, ms, accountId, error }: VoiceLogEvent): void {
  const record = {
    route, code, ...(kid ? { kid } : {}), ...(ms === undefined ? {} : { ms: Math.round(ms) }),
    ...(accountId ? { account: hashAccount(accountId) } : {}), ...(error === undefined ? {} : { error: errorName(error) }),
  };
  if (error !== undefined) console.error('[voice]', record);
  else if (code === 'ok') console.info('[voice]', record);
  else console.warn('[voice]', record);
}

function refuseOverLimit(result: RateLimitResult): void {
  if (!result.success) throw new VoiceRefusal(429, 'rate_limited', Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)));
}

/** A shared count (database, else per process): 429 rate_limited over it. `key` is an id, never a phone number. */
export async function enforceVoiceRate(key: string, options: RateLimitOptions): Promise<void> {
  refuseOverLimit(await checkRateLimit(`voice:${key}`, options));
}

// ------------------------------------------------------------------------------------------------------------------- gate
// The worker pool is shared with webhooks and jobs, so voice requests take at most four of its connections per process.
// Taken after the signature: a stranger cannot fill it.
const MAX_ACTIVE = 4;
const GATE_WAIT_MS = 2_000;
let active = 0;
const waiting: (() => void)[] = [];

/** Whether the running request holds a place, so outsideVoiceGate gives back only what it has. */
const gatePlace = new AsyncLocalStorage<{ held: boolean }>();

/** `first`: a request that was already admitted once goes before those still waiting. */
async function takePlace(first: boolean): Promise<void> {
  if (active < MAX_ACTIVE) { active += 1; return; }
  await new Promise<void>((resolve, reject) => {
    const grant = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(grant), 1);
      reject(new VoiceRefusal(503, 'busy'));
    }, GATE_WAIT_MS);
    if (first) waiting.unshift(grant);
    else waiting.push(grant);
  });
}

function givePlace(): void {
  // The place passes straight to the next waiter (active stays the same).
  const next = waiting.shift();
  if (next) next();
  else active -= 1;
}

async function withVoiceSlot<T>(work: () => Promise<T>): Promise<T> {
  await takePlace(false);
  const place = { held: true };
  try {
    return await gatePlace.run(place, work);
  } finally {
    if (place.held) givePlace();
  }
}

/** Gives the gate place back for good, for work whose reply must not wait for a place again. */
export function leaveVoiceGate(): void {
  const place = gatePlace.getStore();
  if (!place?.held) return;
  place.held = false;
  givePlace();
}

/**
 * Gives the gate place back while `work` waits for a provider or storage, and takes it again after. Never call it inside
 * a transaction. Without a free place within 2 s: 503 busy, and the service sends the request again. Outside a voice
 * request it only runs `work`.
 */
export async function outsideVoiceGate<T>(work: () => Promise<T>): Promise<T> {
  const place = gatePlace.getStore();
  if (!place?.held) return work();
  leaveVoiceGate();
  const result = await work();
  await takePlace(true);
  place.held = true;
  return result;
}

// --------------------------------------------------------------------------------------------------------------- receipts

/** Uses up the one-time number. Fails closed: no replay check, no work. */
async function storeReceipt(nonce: string, kid: string, route: VoiceRoute): Promise<void> {
  let inserted: number;
  try {
    inserted = await getWorkerPrisma().$executeRaw`INSERT INTO voice_internal_receipts(nonce, kid, route)
      VALUES(${nonce}, ${kid}, ${route}) ON CONFLICT DO NOTHING`;
  } catch (error) {
    logVoice({ route, code: 'receipt_failed', kid, error });
    throw new VoiceRefusal(503, 'unavailable');
  }
  if (inserted !== 1) throw new VoiceRefusal(401, 'replayed');
}

/** Up to 500 receipts older than 10 minutes. Never shorten that below twice the clock limit (2 x 120 s). */
async function pruneVoiceReceipts(): Promise<void> {
  await getWorkerPrisma().$executeRaw`DELETE FROM voice_internal_receipts WHERE nonce IN (
    SELECT nonce FROM voice_internal_receipts WHERE received_at < now() - interval '10 minutes'
    ORDER BY received_at LIMIT 500)`;
}

// ---------------------------------------------------------------------------------------------------------------- handler

export interface VoiceWork<Input, Token> {
  /** The checked body. */
  input: Input;
  /** Where the call's token row is, for lockCallAndToken(). Null on claim and inbound. */
  token: Token;
  /** Date.now() when the request arrived. */
  receivedAt: number;
}

export interface VoiceRequestOptions<Input, Action extends 'none' | VoiceAction> {
  request: Request;
  /** The route's own constant; it decides path, size and rate. */
  route: VoiceRoute;
  /** Only for actions: the signed path, built from a name of the registry and never from the incoming URL. */
  path?: string;
  /** Strict: unknown fields must be refused (z.strictObject). */
  schema: z.ZodType<Input>;
  /** 'none' for claim and inbound, else the action. `work` must check it with lockCallAndToken(tx, token, action). */
  token: Action;
  /** Returns the 200 reply. */
  work: (work: VoiceWork<Input, Action extends 'none' ? null : TokenRef>) => Promise<object>;
}

/** What follows "Bearer ", or the whole value when it has another form: the signature always covers what was sent. */
function presentedToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  return header === null ? null : header.replace(/^Bearer /, '');
}

function parseBody<Input>(body: Uint8Array, schema: z.ZodType<Input>): Input {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new VoiceRefusal(422, 'invalid');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new VoiceRefusal(422, 'invalid');
  return parsed.data;
}

async function tokenRef(presented: string | null): Promise<TokenRef> {
  const ref = presented !== null && VOICE_TOKEN_PATTERN.test(presented)
    ? await resolveToken(createHash('sha256').update(presented).digest('hex')) : null;
  if (!ref) throw new VoiceRefusal(401, 'token_invalid');
  return ref;
}

const json = (body: object, status: number, headers: Record<string, string> = {}): NextResponse =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

export async function handleVoiceRequest<Input, Action extends 'none' | VoiceAction>(
  { request, route, path = voicePath(route), schema, token: action, work }: VoiceRequestOptions<Input, Action>,
): Promise<NextResponse> {
  const receivedAt = Date.now();
  let kid: string | null = null, accountId: string | null = null;
  const log = (code: string, error?: unknown) => logVoice({ route, code, kid, ms: Date.now() - receivedAt, accountId, error });
  try {
    const settings = voiceInternalSettings();
    if (!settings.configured) throw new VoiceRefusal(503, 'not_configured');
    const header = request.headers.get(VOICE_SIGNATURE_HEADER), named = namedKeyId(header, settings.keys);
    refuseOverLimit(checkLocalRateLimit(named ? `voice:kid:${named}` : `voice:ip:${requestIpKey(request)}`, VOICE_FRONT_RATE));
    if (!named) throw new VoiceRefusal(401, 'bad_signature');
    const body = await readBoundedBody(request, VOICE_BODY_CAPS[route], 5_000);
    const presented = presentedToken(request);
    const signed = verifyVoiceRequest({
      header, keys: settings.keys, path, body, token: presented,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    if (!signed.ok) throw new VoiceRefusal(401, signed.code);
    kid = signed.kid;
    const result = await withVoiceSlot(async () => {
      await storeReceipt(signed.nonce, signed.kid, route);
      // inbound counts in grantInbound, after the limit of the line.
      if (route === 'claim') await enforceVoiceRate(route, VOICE_ROUTE_RATES[route]);
      // The query is not signed, and claim and inbound take no token.
      if (new URL(request.url).search || (action === 'none' && presented !== null)) throw new VoiceRefusal(422, 'invalid');
      const input = parseBody(body, schema);
      let token: TokenRef | null = null;
      if (action !== 'none') {
        token = await tokenRef(presented);
        accountId = token.accountId;
        await enforceVoiceRate(`${route}:${token.tokenId}`, VOICE_ROUTE_RATES[route]);
      }
      return work({ input, token: token as Action extends 'none' ? null : TokenRef, receivedAt });
    });
    // Not awaited: tidying up must not hold a ringing phone.
    if (route === 'inbound' || route === 'finish') void pruneVoiceReceipts().catch((error) => logVoice({ route, code: 'prune_failed', error }));
    log('ok');
    return json(result, 200);
  } catch (error) {
    const refusal = error instanceof VoiceRefusal ? error
      : error instanceof BodyTooLargeError ? new VoiceRefusal(413, 'too_large')
      : error instanceof BodyTimeoutError ? new VoiceRefusal(408, 'body_timeout') : null;
    if (!refusal) {
      log('internal', error);
      return json({ error: 'internal' }, 500);
    }
    log(refusal.code);
    return json({ error: refusal.code, ...(refusal.fallback ? { fallback: refusal.fallback } : {}) }, refusal.status,
      refusal.retryAfterSeconds === undefined ? {} : { 'Retry-After': String(refusal.retryAfterSeconds) });
  }
}

export function __resetVoiceGateForTests(): void {
  active = 0;
  waiting.length = 0;
}
