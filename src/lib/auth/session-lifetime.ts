import { Prisma } from '@prisma/client';
import type { MfaPolicy } from './mfa-policy';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Every website session, and every session while the switch is off: a fixed end, never moved forward. */
export const SESSION_LIFETIME_MS = 7 * DAY_MS;
/** A token session (the phone app) ends this long after its last renewal... */
export const TOKEN_SESSION_IDLE_MS = 60 * DAY_MS;
/** ...and always this long after its sign-in. */
export const TOKEN_SESSION_MAX_MS = 180 * DAY_MS;

/** Exactly `true` (web). Off: every session ends 7 days after its sign-in, also one renewed while this was on. */
export function tokenSessionSlidingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TOKEN_SESSION_SLIDING_ENABLED === 'true';
}

/** SQL for when a session (`auth_sessions s`) ends. Use it wherever a session is checked or listed, not s.expires_at. */
export const sessionEndSql = (): Prisma.Sql =>
  tokenSessionSlidingEnabled()
    ? Prisma.sql`s.expires_at`
    : Prisma.sql`(CASE WHEN s.client_mode='token' THEN LEAST(s.expires_at,s.created_at+INTERVAL '7 days') ELSE s.expires_at END)`;

/**
 * The end a token session gets at its sign-in and at each renewal, never past the workspace's two-step deadline. Once
 * that deadline has passed for this person the session is not moved forward: it keeps the 7 days a website session has.
 */
export function tokenSessionEnd(
  session: { createdAt: Date; endsAt: Date },
  policy: Pick<MfaPolicy, 'enrollmentOnly' | 'dueAt'>,
  now = Date.now()
): Date {
  const created = session.createdAt.getTime();
  return new Date(
    policy.enrollmentOnly
      ? Math.min(session.endsAt.getTime(), created + SESSION_LIFETIME_MS)
      : Math.min(now + TOKEN_SESSION_IDLE_MS, created + TOKEN_SESSION_MAX_MS, policy.dueAt?.getTime() ?? Infinity)
  );
}
