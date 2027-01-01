// ============================================================
// /api/account/api-keys
//
//   GET  — list this account's API keys (safe columns only).
//   POST — mint a new key.
//
// These are the *dashboard* endpoints for managing keys, so they
// authenticate the normal way (cookie session) and go through the
// RLS client. Listing is open to any member (viewer+) — the roster
// is not secret; the secret (the key itself) is never in it. Minting
// is admin+ (a key hands out capabilities), enforced by both
// `requireRole('admin')` here and the `api_keys_insert` RLS policy.
//
// IMPORTANT: the plaintext key is returned exactly ONCE, in the POST
// response. We persist only its SHA-256 hash, so neither GET nor any
// future endpoint can resurface it — same one-time-reveal contract
// as invite links. If the admin loses it, they revoke and re-issue.
// ============================================================

import { NextResponse } from 'next/server';

import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { apiLogsEnabled } from '@/lib/api/logs-config';
import { isApiAccessLevel } from '@/lib/api-keys/access-level';
import { apiKeyExpiryEnabled, apiKeyLevelsEnabled } from '@/lib/api-keys/flag';
import { generateApiKey } from '@/lib/api-keys/keys';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { API_SCOPES, CALL_SCOPES, EXTRA_SCOPES, normalizeScopes, REPORT_SCOPES, type ApiScope } from '@/lib/api-keys/scopes';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { apiV1ReportsEnabled } from '@/lib/api/v1/reports-flag';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

const t = getT('Api');

const MAX_NAME_LEN = 80;
// Hard ceiling on caller-supplied expiry (1 year), mirroring the
// invite-link clamp. NULL/absent = never expires.
const MAX_EXPIRY_DAYS = 365;

// Columns safe to expose. `key_hash` is deliberately excluded — it
// never leaves the server.
const SAFE_COLUMNS =
  'id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at';

/** The scopes a new key can be given now: those of a switched-off feature are left out. Keys that have them keep them. */
function offeredScopes(): ApiScope[] {
  return API_SCOPES.filter((scope) => (callingEnabled() || !CALL_SCOPES.includes(scope))
    && (apiV1ExtrasEnabled() || !EXTRA_SCOPES.includes(scope))
    && (apiV1ReportsEnabled() || !REPORT_SCOPES.includes(scope)));
}

export async function GET() {
  try {
    // Any member can view the roster (RLS allows it); we just need a
    // resolved account context.
    const ctx = await getCurrentAccount();
    const expiryOn = apiKeyExpiryEnabled();
    const levelsOn = apiKeyLevelsEnabled();

    const { data, error } = await ctx.db
      .from('api_keys')
      .select([SAFE_COLUMNS, ...(expiryOn ? ['previous_key_expires_at'] : []), 'access_level'].join(', '))
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('[GET /api/account/api-keys] fetch error:', error);
      return NextResponse.json(
        { error: t('account.apiKeys.loadFailed') },
        { status: 500 }
      );
    }

    // v1.3-o, v3.2-c: Settings shows the request log, and expiry and renewal, only when the server says they are on.
    return NextResponse.json({
      // Backlog 290: a level a key has always counts, so it is listed with the switch off too; a key without one looks as before.
      keys: ((data ?? []) as unknown as { access_level?: string | null }[]).map(({ access_level: level, ...key }) => (levelsOn || level ? { ...key, access_level: level } : key)),
      ...(apiLogsEnabled() ? { api_logs_enabled: true } : {}),
      ...(expiryOn ? { api_key_expiry_enabled: true } : {}),
      // Backlog 290: the choice of a level on a new key.
      ...(levelsOn ? { api_key_levels_enabled: true } : {}),
      // v3.2-e, backlog 280: with either switch on, the key form offers these instead of its built-in list.
      ...(apiV1ExtrasEnabled() || apiV1ReportsEnabled() ? { offered_scopes: offeredScopes() } : {}),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');

    const limit = await checkRateLimit(
      `admin:apiKeyCreate:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);
    await requirePlanFeature({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, 'api_access');

    const body = (await request.json().catch(() => null)) as {
      name?: unknown;
      scopes?: unknown;
      expiresInDays?: unknown;
      accessLevel?: unknown;
    } | null;

    const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!rawName) {
      return NextResponse.json(
        { error: t('account.apiKeys.nameRequired') },
        { status: 400 }
      );
    }
    if (rawName.length > MAX_NAME_LEN) {
      return NextResponse.json(
        { error: t('account.apiKeys.nameTooLong', { max: MAX_NAME_LEN }) },
        { status: 400 }
      );
    }

    // Scopes default to none if omitted — that yields a key that can
    // only call the scope-free endpoints (e.g. GET /api/v1/me).
    const scopes = normalizeScopes(body?.scopes ?? []);
    // A new key cannot take the scopes of a switched-off feature. Keys that already have them are untouched.
    const offered = offeredScopes();
    if (scopes === null || scopes.some((s) => !offered.includes(s))) {
      return NextResponse.json(
        { error: t('account.apiKeys.scopesInvalid') },
        { status: 400 }
      );
    }

    // Backlog 290. Refused, never dropped: without it the key could do more than was asked for.
    const accessLevel = body?.accessLevel ?? null;
    if (accessLevel !== null && !(apiKeyLevelsEnabled() && isApiAccessLevel(accessLevel))) {
      return NextResponse.json({ error: t('account.apiKeys.accessLevelInvalid') }, { status: 400 });
    }

    let expiresAt: string | null = null;
    const rawExpiry = body?.expiresInDays;
    if (
      typeof rawExpiry === 'number' &&
      Number.isFinite(rawExpiry) &&
      rawExpiry > 0
    ) {
      const days = Math.min(Math.floor(rawExpiry), MAX_EXPIRY_DAYS);
      expiresAt = new Date(
        Date.now() + days * 24 * 60 * 60 * 1000
      ).toISOString();
    }

    const { plaintext, hash, prefix } = generateApiKey();

    const { data, error } = await ctx.db
      .from('api_keys')
      .insert({
        account_id: ctx.accountId,
        created_by: ctx.userId,
        name: rawName,
        key_prefix: prefix,
        key_hash: hash,
        scopes,
        expires_at: expiresAt,
        ...(accessLevel ? { access_level: accessLevel } : {}),
      })
      .select(SAFE_COLUMNS)
      .single();

    if (error || !data) {
      console.error('[POST /api/account/api-keys] insert error:', error);
      return NextResponse.json(
        { error: t('account.apiKeys.createFailed') },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        key: data,
        // Plaintext — shown to the admin exactly once.
        plaintext,
      },
      { status: 201 }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
