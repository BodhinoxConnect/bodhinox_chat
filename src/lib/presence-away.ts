/**
 * A member's own Away switch (member_presence.manual_away, migration 20270119000000). Reads and
 * writes run as the signed-in member through the app role inside withTenant; the own_presence_write
 * policy limits writes to their own row, and the user id always comes from the session, never a
 * request body. While it is on, status stays 'away' (touch_presence keeps it there on every
 * heartbeat), so 'basic' auto-assignment, which picks members whose status is 'online', skips them.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';

export class PresenceAwayError extends Error {}

/** `{ away: boolean }` and nothing else. */
export function parseAwayInput(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PresenceAwayError('Send { away: true | false }');
  const keys = Object.keys(body);
  const away = (body as { away?: unknown }).away;
  if (keys.length !== 1 || typeof away !== 'boolean') throw new PresenceAwayError('Send { away: true | false }');
  return away;
}

function own(context: TenantContext): TenantContext & { userId: string } {
  if (!context.userId) throw new Error('The Away switch needs a member');
  return context as TenantContext & { userId: string };
}

/** The caller's own switch; a member with no presence row is available. */
export async function readManualAway(context: TenantContext): Promise<boolean> {
  const ctx = own(context);
  const rows = await withTenant(ctx, (tx) => tx.$queryRaw<{ manual_away: boolean }[]>`
    SELECT manual_away FROM member_presence WHERE account_id=${ctx.accountId}::uuid AND user_id=${ctx.userId}::uuid`);
  return rows[0]?.manual_away ?? false;
}

/**
 * Sets the caller's own switch. On: status 'away' at once. Off: status 'online' and last_seen_at
 * now, so the member is assignable again without waiting for the next heartbeat.
 */
export async function writeManualAway(context: TenantContext, away: boolean): Promise<boolean> {
  const ctx = own(context);
  const status = away ? 'away' : 'online';
  const rows = await withTenant(ctx, (tx) => tx.$queryRaw<{ manual_away: boolean }[]>`
    INSERT INTO member_presence(account_id,user_id,status,last_seen_at,manual_away)
    VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${status},now(),${away})
    ON CONFLICT(account_id,user_id) DO UPDATE
      SET manual_away=EXCLUDED.manual_away,status=EXCLUDED.status,
        last_seen_at=CASE WHEN EXCLUDED.manual_away THEN member_presence.last_seen_at ELSE now() END
    RETURNING manual_away`);
  return rows[0].manual_away;
}
