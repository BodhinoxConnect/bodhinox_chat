// ============================================================
// POST /api/v1/token — exchange an API key for a 15-minute token (v3.2-c, API_KEY_EXPIRY_ENABLED).
//
// Body (optional): { "scopes": ["contacts:read"] }, a subset of the key's scopes; without it, all of them.
// Requires a key and no scope. A token cannot be exchanged for another one, and its end is never
// later than that of the secret that asked for it. A token names the key, not the secret: one made with a secret
// that a second renewal then replaces works until its own end (15 minutes at most); revoking the key ends it at once.
// Nothing is stored. Switch off: 404.
// ============================================================

import { mintApiToken, API_TOKEN_TTL_SECONDS } from '@/lib/api-keys/token';
import { apiKeyExpiryEnabled } from '@/lib/api-keys/flag';
import { isApiScope, normalizeScopes, type ApiScope } from '@/lib/api-keys/scopes';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { withApiLog } from '@/lib/api/request-log';
import { badRequest, fail, forbidden, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

const MAX_BODY = 2048;

/** The scopes asked for, or null for "all the key has". */
async function requestedScopes(request: Request): Promise<ApiScope[] | null> {
  const bytes = await readBoundedBody(request, MAX_BODY).catch((error: unknown) => {
    if (error instanceof BodyTooLargeError) throw badRequest('Request body is too large');
    throw error;
  });
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw badRequest('Request body must be JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object');
  const { scopes } = body as { scopes?: unknown };
  if (scopes === undefined) return null;
  const cleaned = normalizeScopes(scopes);
  if (!cleaned) throw badRequest("'scopes' must be an array of known scope strings");
  return cleaned;
}

export const POST = withApiLog('/api/v1/token', async function POST(request: Request) {
  if (!apiKeyExpiryEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, undefined, { allowToken: false });
    const scopes = (await requestedScopes(request)) ?? ctx.scopes.filter(isApiScope);
    const missing = scopes.find((scope) => !ctx.scopes.includes(scope));
    if (missing) throw forbidden(`This API key is missing the '${missing}' scope`);

    const now = Date.now();
    // Whole seconds, like the token itself, so the answer never promises more than the token holds.
    const expiresAtMs = Math.floor(Math.min(now + API_TOKEN_TTL_SECONDS * 1000, ctx.secretExpiresAt ?? Infinity) / 1000) * 1000;
    return ok({
      token: mintApiToken({ keyId: ctx.keyId, accountId: ctx.accountId, scopes, expiresAtMs }),
      token_type: 'Bearer',
      expires_at: new Date(expiresAtMs).toISOString(),
      expires_in: Math.max(0, Math.floor((expiresAtMs - now) / 1000)),
      scopes,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
