// The round trip to a CRM's sign-in page (v2.1-d). The signed, httpOnly cookie ties the answer to the admin's session, workspace, person
// and provider; the same state never works twice.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getAuthPrisma } from '@/lib/db/prisma';
import { rateLimitStorageKey } from '@/lib/rate-limit';
import { isCrmProvider, type CrmProvider } from './providers';

export const CRM_STATE_TTL_MS = 10 * 60_000;
export const crmCookieName = (provider: CrmProvider) => `bx_crm_${provider}`;
export const crmCookiePath = (provider: CrmProvider) => `/api/integrations/crm/${provider}`;

export interface CrmStateOwner { accountId: string; userId: string; sessionId: string; provider: CrmProvider }
export interface CrmState extends CrmStateOwner { nonce: string; verifier: string; expiresAt: number; options?: Record<string, string>;
  /** Set when the sign-in was started on the phone app's hand-off page (src/lib/mobile/handoff-callback.ts). */
  handoffId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const keyOf = (secret: string) => createHmac('sha256', secret).update('bodhinox:crm:oauth-state:v1').digest();
const sign = (secret: string, body: string) => createHmac('sha256', keyOf(secret)).update(body).digest('base64url');
function same(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export function newCrmState(owner: CrmStateOwner, now = Date.now()): CrmState {
  return { ...owner, nonce: randomBytes(24).toString('base64url'), verifier: randomBytes(48).toString('base64url'), expiresAt: now + CRM_STATE_TTL_MS };
}

export function signCrmState(secret: string, s: CrmState): string {
  const fields = [s.nonce, s.accountId, s.userId, s.sessionId, s.provider, s.expiresAt, s.verifier,
    ...(s.handoffId ? [s.options ?? null, s.handoffId] : s.options ? [s.options] : [])];
  const body = Buffer.from(JSON.stringify(fields)).toString('base64url');
  return `${body}.${sign(secret, body)}`;
}

/** The state when the cookie is ours and matches the state in the address; null otherwise. Whose it is and its expiry are the caller's to check. */
export function readCrmState(secret: string, cookie: string | null | undefined, returned: string): CrmState | null {
  if (!cookie || cookie.length > 2000 || !returned || returned.length > 200) return null;
  const [body, mac, extra] = cookie.split('.');
  if (!body || !mac || extra !== undefined || !same(mac, sign(secret, body))) return null;
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!Array.isArray(raw) || raw.length < 7 || raw.length > 9) return null;
  const [nonce, accountId, userId, sessionId, provider, expiresAt, verifier, options, handoffId] =
    raw as [string, string, string, string, CrmProvider, number, string, (Record<string, string> | null)?, string?];
  if (typeof nonce !== 'string' || !same(returned, nonce) || typeof expiresAt !== 'number' || typeof verifier !== 'string'
    || !isCrmProvider(provider) || (raw.length === 9 && (typeof handoffId !== 'string' || !UUID.test(handoffId)))) return null;
  return { nonce, accountId, userId, sessionId, provider, expiresAt, verifier, ...(options ? { options } : {}), ...(handoffId ? { handoffId } : {}) };
}

/** readCrmState, unexpired and of `owner`. */
export function checkCrmState(secret: string, cookie: string | null | undefined, returned: string, owner: CrmStateOwner, now = Date.now()): CrmState | null {
  const state = readCrmState(secret, cookie, returned);
  return state && state.expiresAt >= now && state.accountId === owner.accountId && state.userId === owner.userId
    && state.sessionId === owner.sessionId && state.provider === owner.provider ? state : null;
}

/**
 * True once per state, across every web server. It writes the limiter's table directly: checkRateLimit falls back to a per-process count
 * when the database does not answer, and here that must be a refusal. The row outlives the state and the hourly clean-up removes it.
 */
export async function claimCrmState(nonce: string): Promise<boolean> {
  try {
    const rows = await getAuthPrisma().$queryRaw<{ key: string }[]>`
      INSERT INTO auth_rate_limits(key, attempts, reset_at)
      VALUES(${rateLimitStorageKey(`crmState:${nonce}`, CRM_STATE_TTL_MS)}, 1, clock_timestamp() + ${2 * CRM_STATE_TTL_MS} * INTERVAL '1 millisecond')
      ON CONFLICT(key) DO NOTHING RETURNING key`;
    return rows.length === 1;
  } catch {
    return false;
  }
}
