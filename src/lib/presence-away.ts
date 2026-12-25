/**
 * A member's own Away switch (member_presence.manual_away, migration 20270119000000). Reads and
 * writes run as the signed-in member through the app role inside withTenant; the own_presence_write
 * policy limits writes to their own row, and the user id always comes from the session, never a
 * request body. While it is on, status stays 'away' (touch_presence keeps it there on every
 * heartbeat), so 'basic' auto-assignment, which picks members whose status is 'online', skips them.
 *
 * v3.0-d (AGENT_STATUS_V2_ENABLED): the status is available, busy or away. Busy is a second flag,
 * manual_busy; the writers here never leave both set. An admin sets another member's status as
 * themselves (policies admin_presence_insert and admin_presence_update), which never moves that
 * member's last_seen_at and leaves one audit_logs row. A member outside their shift stays offline.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { isOpen } from '@/lib/inbox/hours';
import { MANUAL_STATUSES, type ManualStatus } from '@/lib/presence';

export class PresenceAwayError extends Error {
  constructor(message: string, readonly code: 'invalid_status' | 'unknown_member' = 'invalid_status') {
    super(message);
  }
}

export const agentStatusV2Enabled = (env: Record<string, string | undefined> = process.env): boolean => env.AGENT_STATUS_V2_ENABLED === 'true';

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
 * now, so the member is assignable again without waiting for the next heartbeat. With AGENT_STATUS_V2_ENABLED
 * (v3.0-d; a tab from before it still writes here) not outside their shift, as in writeManualStatus.
 */
export async function writeManualAway(context: TenantContext, away: boolean): Promise<boolean> {
  const ctx = own(context);
  const status = away ? 'away' : 'online';
  return withTenant(ctx, async (tx) => {
    const seen = away || !agentStatusV2Enabled() || await isOpen(tx, ctx.accountId, { kind: 'member', userId: ctx.userId });
    const rows = await tx.$queryRaw<{ manual_away: boolean }[]>`
    INSERT INTO member_presence(account_id,user_id,status,last_seen_at,manual_away)
    VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${status},CASE WHEN ${seen}::boolean THEN now() ELSE to_timestamp(0) END,${away})
    ON CONFLICT(account_id,user_id) DO UPDATE
      SET manual_away=EXCLUDED.manual_away,status=EXCLUDED.status,
        manual_busy=CASE WHEN EXCLUDED.manual_away THEN false ELSE member_presence.manual_busy END,
        last_seen_at=CASE WHEN EXCLUDED.manual_away OR NOT ${seen}::boolean THEN member_presence.last_seen_at ELSE now() END
    RETURNING manual_away`;
    return rows[0].manual_away;
  });
}

// ---------------------------------------------------------------- v3.0-d: available, busy, away

/** `{ status }` and nothing else. */
export function parseStatusInput(body: unknown): ManualStatus {
  const status = body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 1
    ? (body as { status?: unknown }).status : undefined;
  if (!(MANUAL_STATUSES as readonly unknown[]).includes(status)) throw new PresenceAwayError('Send { status: available | busy | away }');
  return status as ManualStatus;
}

/** The caller's own status, and whether they are on shift now (always, without shifts). */
export async function readManualStatus(context: TenantContext): Promise<{ status: ManualStatus; on_shift: boolean }> {
  const ctx = own(context);
  return withTenant(ctx, async (tx) => {
    const [row] = await tx.$queryRaw<{ manual_away: boolean; manual_busy: boolean }[]>`
      SELECT manual_away,manual_busy FROM member_presence WHERE account_id=${ctx.accountId}::uuid AND user_id=${ctx.userId}::uuid`;
    return {
      status: row?.manual_away ? 'away' : row?.manual_busy ? 'busy' : 'available',
      on_shift: await isOpen(tx, ctx.accountId, { kind: 'member', userId: ctx.userId }),
    };
  });
}

/** Sets the caller's own status. Not away: seen now, so they are back at once, except outside their shift. */
export async function writeManualStatus(context: TenantContext, status: ManualStatus): Promise<{ status: ManualStatus; on_shift: boolean }> {
  const ctx = own(context);
  const away = status === 'away', busy = status === 'busy';
  return withTenant(ctx, async (tx) => {
    const onShift = await isOpen(tx, ctx.accountId, { kind: 'member', userId: ctx.userId });
    await tx.$executeRaw`
      INSERT INTO member_presence(account_id,user_id,status,last_seen_at,manual_away,manual_busy)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${away ? 'away' : 'online'},
        CASE WHEN ${onShift}::boolean THEN now() ELSE to_timestamp(0) END,${away},${busy})
      ON CONFLICT(account_id,user_id) DO UPDATE
        SET manual_away=EXCLUDED.manual_away,manual_busy=EXCLUDED.manual_busy,status=EXCLUDED.status,
          last_seen_at=CASE WHEN EXCLUDED.manual_away OR NOT ${onShift}::boolean THEN member_presence.last_seen_at ELSE now() END`;
    return { status, on_shift: onShift };
  });
}

/**
 * An admin sets a member's status (the route checks the role, RLS checks it again). The member's
 * last_seen_at never moves; one who was never here gets the epoch, which reads as offline.
 */
export async function setMemberStatus(context: TenantContext, userId: string, status: ManualStatus): Promise<ManualStatus> {
  const ctx = own(context);
  const away = status === 'away', busy = status === 'busy';
  return withTenant(ctx, async (tx) => {
    const member = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM account_memberships
      WHERE account_id=${ctx.accountId}::uuid AND user_id=${userId}::uuid`;
    if (!member.length) throw new PresenceAwayError('That member is not part of this workspace', 'unknown_member');
    await tx.$executeRaw`
      INSERT INTO member_presence(account_id,user_id,status,last_seen_at,manual_away,manual_busy)
      VALUES(${ctx.accountId}::uuid,${userId}::uuid,${away ? 'away' : 'online'},to_timestamp(0),${away},${busy})
      ON CONFLICT(account_id,user_id) DO UPDATE
        SET manual_away=EXCLUDED.manual_away,manual_busy=EXCLUDED.manual_busy,
          status=CASE WHEN EXCLUDED.manual_away THEN 'away' ELSE member_presence.status END`;
    if (userId.toLowerCase() !== ctx.userId.toLowerCase())
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'presence.status_set',${userId},${JSON.stringify({ status })}::jsonb)`;
    return status;
  });
}
