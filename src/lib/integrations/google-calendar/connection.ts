// v2.2-g: one member's own Google Calendar connection (table calendar_connections, one row per workspace and member).
//
// The member connects with OAuth (PKCE S256 and a signed, httpOnly state cookie bound to their session and workspace), the way
// ../google-sheets/connection.ts does. The refresh token is stored encrypted; the app role can write it once and never read it
// (column grants), and row security lets a member write only their own row. The worker role reads it to mint short-lived
// access tokens. Connect and disconnect are audited with ids only.

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appointmentKeys } from '@/lib/appointments/keys';
import { requireFeature } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { idTokenEmail, revokeToken, SheetsHttpError, tokenRequest } from '@/lib/integrations/google-sheets/api';
import { auditTx } from '@/lib/payments/ledger';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  GOOGLE_CALENDAR_HOSTS, GOOGLE_CALENDAR_SCOPES, googleCalendarConfig, googleCalendarStatus, meetLinksEnabled, REQUIRED_CALENDAR_SCOPES,
  type GoogleCalendarConfig, type GoogleCalendarDisabledReason,
} from './config';

export const CALENDAR_OAUTH_COOKIE = 'bx_gcal_oauth';
export const CALENDAR_OAUTH_COOKIE_PATH = '/api/integrations/google-calendar';
export const CALENDAR_STATE_TTL_MS = 10 * 60_000;
/** Where the callback sends the member back to (Appointments > Team, where the card is). */
export const CALENDAR_RETURN_PATH = '/appointments?tab=team';
/** Coming appointments brought up to date at most, when a calendar is connected or a practitioner gets another member. */
const BACKFILL_LIMIT = 1000;
/** The first ones run at once, the rest one a second, so one busy practitioner does not fill the job lane. */
const BACKFILL_AT_ONCE = 50;

export type CalendarErrorCode = 'not_enabled' | 'invalid_state' | 'denied' | 'missing_scopes' | 'no_refresh_token'
  | 'no_email' | 'provider_unreachable' | 'auth';

export class CalendarConnectionError extends Error {
  constructor(readonly code: CalendarErrorCode) {
    super(`Google Calendar connection: ${code}`);
    this.name = 'CalendarConnectionError';
  }
}

export interface CalendarActor { accountId: string; userId: string; role: NonNullable<TenantContext['role']> }

/** What the member's own browser may see. Never a token, never a busy time. */
export interface CalendarConnectionDto {
  available: boolean;
  /** Why the integration is off on this server (switch or client configuration). */
  reason: GoogleCalendarDisabledReason | null;
  connected: boolean;
  status: 'active' | 'error' | null;
  google_email: string | null;
  connected_at: string | null;
  /** Whether a practitioner is linked to this member: without one the calendar has no effect yet. */
  is_practitioner: boolean;
  last_read_error_at: string | null;
  /** Backlog 330 c: Google refused to make Meet links with this connection. Absent otherwise. */
  meet_permission_missing?: true;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireConfig(): GoogleCalendarConfig {
  const config = googleCalendarConfig();
  if (!config) throw new CalendarConnectionError('not_enabled');
  return config;
}

export const calendarWorker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The caller's own connection, token column excluded (the app role cannot select it anyway). */
async function ownDto(tx: TenantTransaction, accountId: string, userId: string): Promise<CalendarConnectionDto> {
  const status = googleCalendarStatus();
  const [row] = await tx.$queryRaw<{ status: 'active' | 'error'; google_email: string; created_at: Date; last_read_error_at: Date | null }[]>`
    SELECT status, google_email, created_at, last_read_error_at FROM calendar_connections
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  const [staff] = status.enabled ? await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM appointment_staff
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND archived_at IS NULL) AS found` : [];
  const [refused] = meetLinksEnabled() ? await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM calendar_connections c
    JOIN appointment_calendar_events e ON e.account_id=c.account_id AND e.connection_id=c.id
    WHERE c.account_id=${accountId}::uuid AND c.user_id=${userId}::uuid AND e.meet_error_code='meet_permission') AS found` : [];
  return {
    ...(refused?.found && { meet_permission_missing: true as const }),
    available: status.enabled,
    reason: status.enabled ? null : status.reason,
    connected: status.enabled && row?.status === 'active',
    status: row?.status ?? null,
    google_email: row?.google_email ?? null,
    connected_at: row?.created_at.toISOString() ?? null,
    is_practitioner: staff?.found ?? false,
    last_read_error_at: row?.last_read_error_at?.toISOString() ?? null,
  };
}

/** Any member may see their own connection, and only their own. */
export async function getCalendarConnection(actor: CalendarActor): Promise<CalendarConnectionDto> {
  return withTenant(actor, (tx) => ownDto(tx, actor.accountId, actor.userId));
}

// ---------------------------------------------------------------------------
// OAuth state cookie

export interface CalendarOAuthState { nonce: string; accountId: string; userId: string; expiresAt: number; verifier: string }

const stateKey = (secret: string) => createHmac('sha256', secret).update('bodhinox:gcal:oauth-state:v1').digest();
const sign = (secret: string, body: string) => createHmac('sha256', stateKey(secret)).update(body).digest('base64url');

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function signCalendarState(secret: string, state: CalendarOAuthState): string {
  const body = Buffer.from(JSON.stringify({ n: state.nonce, a: state.accountId, u: state.userId, e: state.expiresAt, v: state.verifier }))
    .toString('base64url');
  return `${body}.${sign(secret, body)}`;
}

/** Null when missing, tampered or malformed (expiry is checked by the caller). */
export function readCalendarState(secret: string, cookie: string | null | undefined): CalendarOAuthState | null {
  if (!cookie || cookie.length > 2000) return null;
  const [body, mac, extra] = cookie.split('.');
  if (!body || !mac || extra !== undefined || !safeEqualText(mac, sign(secret, body))) return null;
  try {
    const raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    const state: CalendarOAuthState = {
      nonce: String(raw.n ?? ''), accountId: String(raw.a ?? ''), userId: String(raw.u ?? ''), expiresAt: Number(raw.e),
      verifier: String(raw.v ?? ''),
    };
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(state.nonce) || !UUID.test(state.accountId) || !UUID.test(state.userId)
      || !Number.isFinite(state.expiresAt) || !/^[A-Za-z0-9_-]{43,128}$/.test(state.verifier)) return null;
    return state;
  } catch {
    return null;
  }
}

/** Before the member is sent to Google: a plan without appointments could not save the connection afterwards. */
export async function requireCalendarPlan(actor: CalendarActor): Promise<void> {
  await withTenant(actor, (tx) => requireFeature(tx, actor.accountId, 'appointments'));
}

/** The Google consent URL (offline access so a refresh token is issued) and the signed state cookie value. */
export function startCalendarConnect(actor: CalendarActor): { authorizeUrl: string; cookie: string } {
  const config = requireConfig();
  const nonce = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const url = new URL(GOOGLE_CALENDAR_HOSTS.authorize);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', GOOGLE_CALENDAR_SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', nonce);
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  const cookie = signCalendarState(config.clientSecret, {
    nonce, accountId: actor.accountId, userId: actor.userId, expiresAt: Date.now() + CALENDAR_STATE_TTL_MS, verifier,
  });
  return { authorizeUrl: url.toString(), cookie };
}

/**
 * Completes the callback for the member who started it: checks the state, exchanges the code (PKCE), requires both calendar
 * scopes, a refresh token and a verified email, then replaces this member's own row. Written with the member's own role, so
 * row security checks it too. Their coming appointments are queued to be put in the calendar.
 */
export async function finishCalendarConnect(actor: CalendarActor, input: { code: string; state: string; cookie: string | null },
  fetcher: typeof fetch = fetch): Promise<CalendarConnectionDto> {
  const config = requireConfig();
  const state = readCalendarState(config.clientSecret, input.cookie);
  if (!state || !input.state || !safeEqualText(input.state, state.nonce) || state.accountId !== actor.accountId
    || state.userId !== actor.userId || state.expiresAt < Date.now() || !/^[A-Za-z0-9_./~-]{1,1024}$/.test(input.code))
    throw new CalendarConnectionError('invalid_state');
  let grant;
  try {
    grant = await tokenRequest({
      grant_type: 'authorization_code', code: input.code, redirect_uri: config.redirectUri,
      client_id: config.clientId, client_secret: config.clientSecret, code_verifier: state.verifier,
    }, fetcher);
  } catch (error) {
    throw new CalendarConnectionError(error instanceof SheetsHttpError && error.status >= 400 && error.status < 500 ? 'auth' : 'provider_unreachable');
  }
  if (!REQUIRED_CALENDAR_SCOPES.every((scope) => grant.scopes.includes(scope))) {
    await revokeUnused(grant.refreshToken ?? grant.accessToken, idTokenEmail(grant.idToken), fetcher);
    throw new CalendarConnectionError('missing_scopes');
  }
  if (!grant.refreshToken) {
    await revokeUnused(grant.accessToken, idTokenEmail(grant.idToken), fetcher);
    throw new CalendarConnectionError('no_refresh_token');
  }
  const email = idTokenEmail(grant.idToken);
  if (!email) {
    await revokeUnused(grant.refreshToken, null, fetcher);
    throw new CalendarConnectionError('no_email');
  }
  const refreshToken = grant.refreshToken;
  const { accountId, userId } = actor;
  const [previous] = await calendarWorker(accountId, (tx) => tx.$queryRaw<{ google_email: string; token: string }[]>`
    SELECT google_email, refresh_token_encrypted AS token FROM calendar_connections
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`);
  const dto = await withTenant({ accountId, userId, role: actor.role }, async (tx) => {
    await requireFeature(tx, accountId, 'appointments');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`gcal-conn:${accountId}:${userId}`}, 0))`;
    const replaced = await tx.$executeRaw`DELETE FROM calendar_connections WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
    const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO calendar_connections(account_id, user_id, google_email,
        refresh_token_encrypted, status)
      VALUES(${accountId}::uuid, ${userId}::uuid, ${email}, ${encrypt(refreshToken)}, 'active') RETURNING id::text AS id`;
    await auditTx(tx, accountId, userId, 'integrations.google_calendar_connect', row.id, { replaced: replaced > 0 });
    await queueComingAppointments(tx, accountId, { userId }, row.id);
    return ownDto(tx, accountId, userId);
  }).catch(async (error: unknown) => {
    // Nothing was saved, so nobody here could ever remove this grant.
    await revokeUnused(refreshToken, email, fetcher);
    throw error;
  });
  // Another Google account now: the old one's grant is of no use any more.
  if (previous && previous.google_email !== email) await revokeStored(previous.token, previous.google_email, fetcher);
  return dto;
}

/**
 * Google ends a person's WHOLE grant to this app, not one token, so it is revoked only when no stored connection, of any
 * member in any workspace, still uses that Google account. Call it after the row was removed. An account without a verified
 * email (null) can have no stored connection. Best effort: when this cannot be checked, the grant stays.
 */
async function revokeUnused(token: string, googleEmail: string | null, fetcher: typeof fetch): Promise<void> {
  try {
    if (googleEmail) {
      const [row] = await getWorkerPrisma().$queryRaw<{ used: boolean }[]>`SELECT google_calendar_account_in_use(${googleEmail}) AS used`;
      if (row?.used !== false) return;
    }
    await revokeToken(token, fetcher);
  } catch (error) {
    console.warn('[google calendar] grant not revoked', { error: error instanceof Error ? error.name : 'unknown' });
  }
}

/** An undecryptable token cannot be revoked; the row is gone either way. */
async function revokeStored(encrypted: string, googleEmail: string, fetcher: typeof fetch): Promise<void> {
  let token: string;
  try {
    token = decrypt(encrypted);
  } catch {
    return;
  }
  await revokeUnused(token, googleEmail, fetcher);
}

/**
 * One sync job for each coming appointment of this member's practitioners, or of one practitioner, the nearest first. The
 * cancelled ones too: their event may still be in the calendar from an earlier connection, and would keep the freed time
 * closed (`sweep`). `cause` makes the jobs of this one change unique.
 */
async function queueComingAppointments(tx: TenantTransaction, accountId: string, of: { userId: string } | { staffId: string }, cause: string): Promise<void> {
  const userId = 'userId' in of ? of.userId : null, staffId = 'staffId' in of ? of.staffId : null;
  const rows = await tx.$queryRaw<{ id: string; version: number; linked: boolean }[]>`SELECT a.id::text AS id, a.version, a.meet_url IS NOT NULL AS linked
    FROM appointments a
    JOIN appointment_staff s ON s.account_id=a.account_id AND s.id=a.staff_id
    WHERE a.account_id=${accountId}::uuid AND (s.user_id=${userId}::uuid OR s.id=${staffId}::uuid)
      AND a.status IN ('confirmed','cancelled') AND a.start_at > now()
      AND (EXISTS(SELECT 1 FROM calendar_connections c WHERE c.account_id=a.account_id AND c.user_id=s.user_id)
        OR EXISTS(SELECT 1 FROM appointment_calendar_events e WHERE e.account_id=a.account_id AND e.appointment_id=a.id AND e.sync_state <> 'deleted')
        OR (${staffId}::uuid IS NOT NULL AND a.meet_url IS NOT NULL))
    ORDER BY a.start_at LIMIT ${BACKFILL_LIMIT}`;
  if (!rows.length) return;
  const jobs = rows.map((r) => ({ payload: { appointmentId: r.id, version: r.version, sweep: true, ...(staffId && r.linked && { reassigned: true }) }, key: appointmentKeys.calendarSyncConnect(r.id, cause) }));
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    SELECT 'appointments.calendar_sync', ${accountId}::uuid, j->'payload', j->>'key', now() + greatest(0, n - ${BACKFILL_AT_ONCE}::int) * interval '1 second'
    FROM jsonb_array_elements(${JSON.stringify(jobs)}::jsonb) WITH ORDINALITY AS x(j, n)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * A practitioner was linked to another member, or to none: their coming appointments leave the former member's calendar and
 * appear in the new one's. Called in the transaction that changed the link; no query while the switch is off.
 */
export async function queueRelinkedPractitioner(tx: TenantTransaction, accountId: string, staffId: string): Promise<void> {
  if (googleCalendarConfig()) await queueComingAppointments(tx, accountId, { staffId }, randomUUID());
}

/**
 * Removes the member's own connection (row security checks it) and revokes the grant at Google best-effort, unless another
 * connection still uses the same Google account. The events
 * already in the calendar stay. Allowed while the switch is off, so a stored token can always be cleared.
 */
export async function disconnectCalendar(actor: CalendarActor, fetcher: typeof fetch = fetch): Promise<CalendarConnectionDto> {
  const { accountId, userId } = actor;
  const [stored] = await calendarWorker(accountId, (tx) => tx.$queryRaw<{ id: string; google_email: string; token: string }[]>`
    SELECT id::text AS id, google_email, refresh_token_encrypted AS token FROM calendar_connections
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`);
  const { dto, removed } = await withTenant({ accountId, userId, role: actor.role }, async (tx) => {
    const gone = await tx.$queryRaw<{ id: string }[]>`DELETE FROM calendar_connections
      WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid RETURNING id::text AS id`;
    for (const r of gone) await auditTx(tx, accountId, userId, 'integrations.google_calendar_disconnect', r.id, {});
    return { dto: await ownDto(tx, accountId, userId), removed: gone.map((r) => r.id) };
  });
  for (const id of removed) forgetCalendarAccessToken(id);
  if (stored && removed.includes(stored.id)) await revokeStored(stored.token, stored.google_email, fetcher);
  return dto;
}

// ---------------------------------------------------------------------------
// Access tokens (worker role)

const accessTokens = new Map<string, { token: string; expiresAt: number }>();

export function forgetCalendarAccessToken(connectionId: string): void {
  accessTokens.delete(connectionId);
}

export type CalendarTokenResult = { ok: true; token: string } | { ok: false; reason: 'not_connected' | 'google_failed' };

/**
 * A short-lived access token of one connection, minted from its stored refresh token. Only a refused refresh token
 * (invalid_grant) marks the connection 'error', so the card asks for a new connection and nothing calls Google with it again.
 * A refused client (a wrong or rotated secret on this server) is ours to fix and must not cost any member their connection.
 */
export async function calendarAccessToken(accountId: string, connectionId: string, fetcher: typeof fetch = fetch): Promise<CalendarTokenResult> {
  const config = googleCalendarConfig();
  if (!config) return { ok: false, reason: 'not_connected' };
  const cached = accessTokens.get(connectionId);
  if (cached && cached.expiresAt > Date.now() + 60_000) return { ok: true, token: cached.token };
  const [row] = await calendarWorker(accountId, (tx) => tx.$queryRaw<{ token: string }[]>`
    SELECT refresh_token_encrypted AS token FROM calendar_connections
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid AND status='active'`);
  if (!row) return { ok: false, reason: 'not_connected' };
  let refreshToken: string;
  try {
    refreshToken = decrypt(row.token);
  } catch {
    return { ok: false, reason: 'not_connected' };
  }
  try {
    const grant = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: config.clientId,
      client_secret: config.clientSecret }, fetcher);
    accessTokens.set(connectionId, { token: grant.accessToken, expiresAt: Date.now() + grant.expiresInSeconds * 1000 });
    return { ok: true, token: grant.accessToken };
  } catch (error) {
    if (error instanceof SheetsHttpError && error.reason === 'invalid_grant') {
      await calendarWorker(accountId, (tx) => tx.$executeRaw`UPDATE calendar_connections SET status='error'
        WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid AND status='active'`);
      console.warn('[google calendar] connection needs attention', { reason: 'invalid_grant' });
      return { ok: false, reason: 'not_connected' };
    }
    console.warn('[google calendar] token refresh failed', {
      status: error instanceof SheetsHttpError ? error.status : 'network',
      refused_client: error instanceof SheetsHttpError && (error.reason === 'invalid_client' || error.reason === 'unauthorized_client'),
    });
    return { ok: false, reason: 'google_failed' };
  }
}
