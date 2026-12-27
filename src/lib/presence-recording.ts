/**
 * Whether this workspace records when its members are online, away or busy (backlog 315). Off until an
 * owner or admin turns it on, which needs TEAM_REPORTS_ENABLED; the note on every member's profile says so. The lines are written by database triggers only
 * (20270411060200): turning it on starts a line for whoever is here, turning it off ends every open one.
 */
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';

export interface PresenceRecording {
  enabled: boolean;
  /** When it was last turned on. */
  since: string;
  /** The last change: while it is off, when it was turned off. */
  changedAt: string;
}

export class RecordingOnError extends Error {}

type Row = { enabled: boolean; since: Date; changed_at: Date };
const shape = (row: Row | undefined): PresenceRecording | null =>
  (row ? { enabled: row.enabled, since: row.since.toISOString(), changedAt: row.changed_at.toISOString() } : null);

/** Null: it was never turned on. */
export async function readPresenceRecording(tx: TenantTransaction, accountId: string): Promise<PresenceRecording | null> {
  return shape((await tx.$queryRaw<Row[]>`SELECT enabled, since, changed_at FROM presence_recording WHERE account_id=${accountId}::uuid`)[0]);
}

/** Whether there is a line the reader may see (row rules: their own; for an admin anybody's), or one of `userId`. */
export async function hasPresenceLines(tx: TenantTransaction, accountId: string, userId: string | null = null): Promise<boolean> {
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM member_presence_spans WHERE account_id=${accountId}::uuid
    AND (${userId}::uuid IS NULL OR user_id=${userId}::uuid) LIMIT 1`).length > 0;
}

const audit = (tx: TenantTransaction, ctx: TenantContext, action: string, metadata: object) => tx.$executeRaw`
  INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
  VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${action},${ctx.accountId},${JSON.stringify(metadata)}::jsonb)`;

/** Turns recording on or off (the route checks for an admin, the row rules check again). Turning on needs the plan of the Team page; off never does. */
export async function setPresenceRecording(ctx: TenantContext, enabled: boolean): Promise<PresenceRecording | null> {
  return withTenant(ctx, async (tx) => {
    if (enabled) await requireFeature(tx, ctx.accountId, 'advanced_reports');
    const changed = enabled
      ? await tx.$executeRaw`INSERT INTO presence_recording(account_id,enabled,changed_by) VALUES(${ctx.accountId}::uuid,true,${ctx.userId}::uuid)
          ON CONFLICT(account_id) DO UPDATE SET enabled=true,since=now(),changed_at=now(),changed_by=EXCLUDED.changed_by WHERE NOT presence_recording.enabled`
      : await tx.$executeRaw`UPDATE presence_recording SET enabled=false,changed_at=now(),changed_by=${ctx.userId}::uuid
          WHERE account_id=${ctx.accountId}::uuid AND enabled`;
    if (changed) await audit(tx, ctx, enabled ? 'team.presence_recording_on' : 'team.presence_recording_off', {});
    return readPresenceRecording(tx, ctx.accountId);
  });
}

/** Deletes every line of the workspace. Only while recording is off, so that no open line goes missing. Returns how many. */
export async function deletePresenceLines(ctx: TenantContext): Promise<number> {
  return withTenant(ctx, async (tx) => {
    // The row stays locked until the lines are gone: nobody turns recording on in between.
    const [row] = await tx.$queryRaw<{ enabled: boolean }[]>`SELECT enabled FROM presence_recording WHERE account_id=${ctx.accountId}::uuid FOR UPDATE`;
    if (row?.enabled) throw new RecordingOnError('Turn recording off first');
    const deleted = await tx.$executeRaw`DELETE FROM member_presence_spans WHERE account_id=${ctx.accountId}::uuid`;
    if (deleted) await audit(tx, ctx, 'team.presence_lines_deleted', { deleted });
    return deleted;
  });
}
