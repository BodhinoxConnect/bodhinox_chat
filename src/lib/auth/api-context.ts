// ============================================================
// Public API authentication — resolve a request's API key into an
// account context.
//
// This is the machine-to-machine counterpart of `getCurrentAccount`
// (cookie session → account). Where the dashboard authenticates a
// human via session cookies, the public API authenticates a caller
// via `Authorization: Bearer wacrm_live_…`.
//
// Calling convention — every `/api/v1` route does:
//
//   try {
//     const ctx = await requireApiKey(request, "messages:send");
//     // ctx.db         — service-role client (no user session exists)
//     // ctx.accountId  — the key's account; scope every query by it
//     // ctx.scopes     — granted scopes
//     // ctx.keyId      — for logging / the rate-limit bucket
//   } catch (err) {
//     return toApiErrorResponse(err);   // maps ApiError → envelope
//   }
//
// Why a service-role client: an API caller has no cookie session,
// so there's no `auth.uid()` for RLS to match. The key lookup itself
// establishes the account; from there every downstream query MUST be
// explicitly filtered by `ctx.accountId` (the same discipline the
// dashboard's send route already follows). The key never escalates
// past its own account because the account is fixed at lookup time.
// ============================================================

import type { DataClient } from '@/lib/data/types';

import { databaseAdmin } from '@/lib/flows/admin-client';
import { apiKeyExpiryEnabled } from '@/lib/api-keys/flag';
import { findActiveKeyByHash, findActiveKeyById, keyAccountState, touchLastUsed, type ApiKeyRow } from '@/lib/api-keys/store';
import { hashApiKey, looksLikeApiKey } from '@/lib/api-keys/keys';
import { looksLikeApiToken, readApiToken } from '@/lib/api-keys/token';
import { noteApiCaller } from '@/lib/api/request-log';
import { levelRefusal } from '@/lib/api-keys/access-level';
import { hasScope, type ApiScope } from '@/lib/api-keys/scopes';
import { ApiError, forbidden, rateLimited, unauthorized } from '@/lib/api/v1/respond';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { ipAllowedForApiKey } from './ip-allowlist';
import { requestIp } from './request-ip';

export interface ApiKeyContext {
  /** Discriminant — lets shared logic tell key auth from cookie auth. */
  authType: 'api_key';
  /** Service-role data client. RLS-bypassing; scope by accountId. */
  db: DataClient;
  /** The account this key belongs to. */
  accountId: string;
  /** The key row id — for audit logging and the rate-limit bucket. */
  keyId: string;
  /** Scopes granted to this key; for a short-lived token, those of its scopes the key still has. */
  scopes: string[];
  /** Backlog 290: what the key may do at most, whatever its scopes; null = no level. */
  accessLevel: string | null;
  /** Who minted the key (null if that user was later removed). */
  createdBy: string | null;
  /** The caller presented a short-lived token (v3.2-c), not the key itself. */
  viaToken: boolean;
  /** When the presented secret stops working (ms), null for never. */
  secretExpiresAt: number | null;
}

/** The first of the key's expiry and, for a renewed key's previous secret, the end of its 24 hours. */
function secretExpiry(row: ApiKeyRow): number | null {
  const ends = [row.expires_at, row.via_previous ? row.previous_key_expires_at : null]
    .filter((end) => end !== null).map((end) => new Date(end).getTime());
  return ends.length ? Math.min(...ends) : null;
}

/** The key a short-lived token names and what the token may do with it, or null when either is no longer good. */
async function resolveToken(presented: string): Promise<{ row: ApiKeyRow; scopes: string[] } | null> {
  const token = readApiToken(presented);
  if (!token) return null;
  const row = await findActiveKeyById(token.keyId);
  if (!row || row.account_id !== token.accountId) return null;
  return { row, scopes: token.scopes.filter((scope) => row.scopes.includes(scope)) };
}

async function resolveKey(presented: string): Promise<{ row: ApiKeyRow; scopes: string[] } | null> {
  if (!looksLikeApiKey(presented)) return null;
  const row = await findActiveKeyByHash(hashApiKey(presented));
  return row && { row, scopes: row.scopes };
}

/**
 * Extract the bearer token from the `Authorization` header.
 * Tolerates the `Bearer ` prefix being absent (some clients send the
 * bare key) but requires the value to look like one of our keys.
 */
function extractKey(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const value = header.startsWith('Bearer ')
    ? header.slice('Bearer '.length).trim()
    : header.trim();
  return value.length > 0 ? value : null;
}

/**
 * Authenticate a public-API request and (optionally) enforce a
 * single scope. Throws an `ApiError` (mapped to the envelope by
 * `toApiErrorResponse`) on any failure:
 *
 *   401 unauthorized — no key, malformed, unknown, revoked, expired;
 *                      a forged or expired token, or one whose key is gone
 *   403 forbidden    — valid key without the required scope, or above its access level
 *   429 rate_limited — per-key budget exhausted
 *   402 plan_limit   — the workspace's plan does not include API access
 *
 * On success, bumps `last_used_at` (fire-and-forget) and returns the
 * account context.
 *
 * With API_KEY_EXPIRY_ENABLED on, a short-lived token from
 * POST /api/v1/token is accepted too and goes through every check of its
 * key; `allowToken: false` refuses one (that route itself).
 */
export async function requireApiKey(
  request: Request,
  scope?: ApiScope,
  options: { allowToken?: boolean } = {}
): Promise<ApiKeyContext> {
  const presented = extractKey(request);
  if (!presented) {
    throw unauthorized();
  }

  const viaToken = apiKeyExpiryEnabled() && looksLikeApiToken(presented);
  if (viaToken && options.allowToken === false) {
    throw unauthorized();
  }
  const found = viaToken ? await resolveToken(presented) : await resolveKey(presented);
  if (!found) {
    // Covers unknown, revoked, and expired keys alike — we don't
    // distinguish them on the wire so a probe can't learn whether a
    // key ever existed.
    throw unauthorized();
  }
  const { row, scopes } = found;
  noteApiCaller(request, { keyId: row.id, accountId: row.account_id });
  // One transaction for the workspace checks (creator limits and the plan), read once per request.
  const state = await keyAccountState(row.account_id, row.created_by, row.id);
  // A key whose creator is now limited to some channels would act past that
  // limit (keys are workspace-wide): refused like an unknown key.
  if (state.creatorLimited) {
    throw unauthorized();
  }

  // Rate-limit per key, before the scope check, so an unauthorized-
  // scope caller still can't hammer the endpoint for free.
  const limit = await checkRateLimit(`apikey:${row.id}`, RATE_LIMITS.publicApi);
  if (!limit.success) {
    throw rateLimited(limit);
  }

  // v1.4-s: the workspace's allowed addresses, when its owner applied them to API keys too.
  if (!(await ipAllowedForApiKey(row.account_id, requestIp(request)))) {
    throw forbidden('This API key cannot be used from this IP address');
  }

  if (scope && !hasScope(scopes, scope)) {
    throw forbidden(`This API key is missing the '${scope}' scope`);
  }

  // Backlog 290: on top of the scope, never instead of it.
  const refusal = state.accessLevel && levelRefusal(state.accessLevel, request.method, new URL(request.url).pathname);
  if (refusal) throw forbidden(refusal);

  // A plan without API access refuses every request (the key is kept for when the plan allows it again).
  if (!state.apiAccess) {
    throw new ApiError('plan_limit', "The API is not included in this workspace's plan. Upgrade to use it.", 402);
  }

  touchLastUsed(row.id, row.account_id);

  return {
    authType: 'api_key',
    db: databaseAdmin({ accountId: row.account_id, role: 'owner' }),
    accountId: row.account_id,
    keyId: row.id,
    scopes,
    accessLevel: state.accessLevel ?? null,
    createdBy: row.created_by,
    viaToken,
    secretExpiresAt: secretExpiry(row),
  };
}
