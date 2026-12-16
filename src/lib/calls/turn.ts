/**
 * TURN relay for joining a live call (v2.0-h). Web only, server only. Credentials are minted per bridge and short-lived,
 * the shared-secret way coturn calls `use-auth-secret`: username "<unix expiry>:<label>", password base64(HMAC-SHA1(secret,
 * username)). The label is the bridge id, so no personal data reaches the relay. The secret and the values are never logged.
 *
 * WHATSAPP_CALL_TURN_URLS         comma-separated turn:/turns: URLs (at most 4; invalid ones are dropped)
 * WHATSAPP_CALL_TURN_SECRET       the shared secret, at least 16 characters
 * WHATSAPP_CALL_TURN_TTL_SECONDS  optional, 600 to 14400, default 14400: a call can last 4 hours, and a
 *                                 relay may refuse to keep a connection whose credentials have run out
 */
import { createHmac } from 'node:crypto';

type Env = Record<string, string | undefined>;
export interface TurnServer { urls: string[]; username: string; credential: string }

const TURN_URL = /^turns?:[^\s,]{1,256}$/i;
const MAX_URLS = 4;
const MIN_SECRET = 16;
const DEFAULT_TTL = 14_400;

function config(env: Env): { urls: string[]; secret: string; ttl: number } | null {
  const urls = (env.WHATSAPP_CALL_TURN_URLS ?? '').split(',').map((url) => url.trim()).filter((url) => TURN_URL.test(url)).slice(0, MAX_URLS);
  const secret = env.WHATSAPP_CALL_TURN_SECRET?.trim() ?? '';
  if (!urls.length || secret.length < MIN_SECRET) return null;
  const ttl = Number(env.WHATSAPP_CALL_TURN_TTL_SECONDS?.trim() || DEFAULT_TTL);
  return { urls, secret, ttl: Number.isFinite(ttl) ? Math.min(14_400, Math.max(600, Math.floor(ttl))) : DEFAULT_TTL };
}

export function turnConfigured(env: Env = process.env): boolean {
  return config(env) !== null;
}

/** The relay for one bridge, or [] when it is not configured. */
export function mintTurnServers({ bridgeId, now = new Date(), env = process.env }: { bridgeId: string; now?: Date; env?: Env }): TurnServer[] {
  const turn = config(env);
  if (!turn) return [];
  const username = `${Math.floor(now.getTime() / 1000) + turn.ttl}:b${bridgeId}`;
  return [{ urls: turn.urls, username, credential: createHmac('sha1', turn.secret).update(username).digest('base64') }];
}
