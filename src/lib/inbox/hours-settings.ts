import { isCalendarDate } from '@/lib/appointments/time';
import { dataError } from '@/lib/data/errors';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { isUuid, teamExists } from '@/lib/teams/teams';
import { shiftWeekOf, type ShiftRow } from './hours';
import { parseShiftWeek, parseWorkingHours, WEEKDAYS, type ShiftWeek, type WorkingHours } from './working-hours';

/**
 * v3.0-c: reading and changing holidays, the own week of a number or a team, and
 * members' shifts (Settings > Inbox). Every member reads them; admins and owners
 * change them (route check plus RLS admin write), and each change is audit-logged
 * with ids and counts only. What the rows mean is decided in ./hours.ts.
 */

export const MAX_HOLIDAYS = 100;
export const MAX_HOLIDAY_NAME = 80;

export type HoursErrorCode =
  | 'invalid_holiday' | 'duplicate_holiday' | 'holiday_limit' | 'invalid_scope' | 'invalid_week' | 'invalid_shifts'
  | 'unknown_member' | 'not_found';

export class HoursError extends Error {
  constructor(readonly code: HoursErrorCode, readonly status: 400 | 404 | 409 = 400) {
    super(code);
    this.name = 'HoursError';
  }
}

export interface HolidayView { id: string; name: string; date: string; yearly: boolean }
export type OverrideScope = 'number' | 'team';
export interface HoursOverride { scope: OverrideScope; id: string; week: WorkingHours }
export interface HoursView { holidays: HolidayView[]; overrides: HoursOverride[]; shifts: Record<string, ShiftWeek> }

const audit = (tx: TenantTransaction, tenant: TenantContext, action: string, resourceId: string, metadata: Record<string, unknown>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,${action},${resourceId},${JSON.stringify(metadata)}::jsonb)`;

const lock = (tx: TenantTransaction, key: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;

/** Overrides of numbers and teams that still exist. */
async function selectOverrides(tx: TenantTransaction, accountId: string): Promise<HoursOverride[]> {
  const rows = await tx.$queryRaw<{ scope: OverrideScope; id: string; week: unknown }[]>`SELECT o.scope_type AS scope,o.scope_id::text AS id,o.week
    FROM working_hours_overrides o WHERE o.account_id=${accountId}::uuid AND (
      (o.scope_type='number' AND EXISTS (SELECT 1 FROM whatsapp_config c WHERE c.account_id=o.account_id AND c.id=o.scope_id))
      OR (o.scope_type='team' AND EXISTS (SELECT 1 FROM teams t WHERE t.account_id=o.account_id AND t.id=o.scope_id)))
    ORDER BY o.scope_type,o.scope_id`;
  return rows.map((row) => ({ scope: row.scope, id: row.id, week: parseWorkingHours(row.week) ?? {} }));
}

export async function listHours(tenant: TenantContext): Promise<HoursView> {
  return withTenant(tenant, async (tx) => {
    const holidays = await tx.$queryRaw<HolidayView[]>`SELECT id::text AS id,name,holiday_date::text AS date,yearly
      FROM workspace_holidays WHERE account_id=${tenant.accountId}::uuid ORDER BY holiday_date,yearly`;
    const overrides = await selectOverrides(tx, tenant.accountId);
    const rows = await tx.$queryRaw<(ShiftRow & { user_id: string })[]>`SELECT s.user_id::text AS user_id,s.weekday,
        s.start_minute::int AS start_minute,s.end_minute::int AS end_minute
      FROM agent_shifts s JOIN account_memberships m ON m.account_id=s.account_id AND m.user_id=s.user_id
      WHERE s.account_id=${tenant.accountId}::uuid`;
    const byMember = new Map<string, ShiftRow[]>();
    for (const row of rows) byMember.set(row.user_id, [...(byMember.get(row.user_id) ?? []), row]);
    return { holidays, overrides, shifts: Object.fromEntries([...byMember].map(([id, own]) => [id, shiftWeekOf(own)])) };
  });
}

export async function addHoliday(tenant: TenantContext, input: { name: string; date: string; yearly: boolean }): Promise<HolidayView> {
  const name = input.name.trim();
  if (!name || name.length > MAX_HOLIDAY_NAME || !isCalendarDate(input.date)) throw new HoursError('invalid_holiday');
  try {
    return await withTenant(tenant, async (tx) => {
      // One at a time, so the limit holds for two admins adding at once.
      await lock(tx, `holidays:${tenant.accountId}`);
      const [count] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM workspace_holidays WHERE account_id=${tenant.accountId}::uuid`;
      if (count.n >= MAX_HOLIDAYS) throw new HoursError('holiday_limit', 409);
      const [row] = await tx.$queryRaw<HolidayView[]>`INSERT INTO workspace_holidays(account_id,name,holiday_date,yearly,created_by)
        VALUES(${tenant.accountId}::uuid,${name},${input.date}::text::date,${input.yearly},${tenant.userId ?? null}::uuid)
        RETURNING id::text AS id,name,holiday_date::text AS date,yearly`;
      await audit(tx, tenant, 'hours.holiday_added', row.id, { yearly: row.yearly });
      return row;
    });
  } catch (error) {
    if (!(error instanceof HoursError) && dataError(error).code === '23505') throw new HoursError('duplicate_holiday', 409);
    throw error;
  }
}

export async function removeHoliday(tenant: TenantContext, id: string): Promise<void> {
  if (!isUuid(id)) throw new HoursError('not_found', 404);
  await withTenant(tenant, async (tx) => {
    const removed = await tx.$executeRaw`DELETE FROM workspace_holidays WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid`;
    if (!removed) throw new HoursError('not_found', 404);
    await audit(tx, tenant, 'hours.holiday_removed', id, {});
  });
}

async function numberExists(tx: TenantTransaction, accountId: string, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  return rows.length > 0;
}

/** Saves the own week of a number or a team; week null goes back to the workspace hours. Returns every override. */
export async function setOverride(tenant: TenantContext, input: { scope: OverrideScope; id: string; week: unknown }): Promise<HoursOverride[]> {
  const { scope, id } = input;
  if (scope !== 'number' && scope !== 'team') throw new HoursError('invalid_scope');
  if (!isUuid(id)) throw new HoursError('not_found', 404);
  const week = input.week === null ? null : parseWorkingHours(input.week);
  // A week without an open day would close the scope for good; the resolver ignores one, so it is refused here.
  if (input.week !== null && !(week && WEEKDAYS.some((day) => week[day]?.length))) throw new HoursError('invalid_week');
  return withTenant(tenant, async (tx) => {
    if (!(await (scope === 'number' ? numberExists : teamExists)(tx, tenant.accountId, id))) throw new HoursError('not_found', 404);
    if (week === null) {
      const removed = await tx.$executeRaw`DELETE FROM working_hours_overrides
        WHERE account_id=${tenant.accountId}::uuid AND scope_type=${scope} AND scope_id=${id}::uuid`;
      if (removed) await audit(tx, tenant, 'hours.override_removed', id, { scope });
    } else {
      await tx.$executeRaw`INSERT INTO working_hours_overrides(account_id,scope_type,scope_id,week,updated_by)
        VALUES(${tenant.accountId}::uuid,${scope},${id}::uuid,${JSON.stringify(week)}::jsonb,${tenant.userId ?? null}::uuid)
        ON CONFLICT(account_id,scope_type,scope_id) DO UPDATE SET week=EXCLUDED.week,updated_by=EXCLUDED.updated_by,updated_at=now()`;
      await audit(tx, tenant, 'hours.override_saved', id, { scope, days: Object.keys(week).length });
    }
    return selectOverrides(tx, tenant.accountId);
  });
}

const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Replaces a member's shifts; an empty week means always on shift. */
export async function setMemberShifts(tenant: TenantContext, userId: string, input: unknown): Promise<ShiftWeek> {
  const week = parseShiftWeek(input);
  if (!week) throw new HoursError('invalid_shifts');
  if (!isUuid(userId)) throw new HoursError('unknown_member', 404);
  return withTenant(tenant, async (tx) => {
    await lock(tx, `shifts:${tenant.accountId}:${userId.toLowerCase()}`);
    const member = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text AS user_id FROM account_memberships
      WHERE account_id=${tenant.accountId}::uuid AND user_id=${userId}::uuid`;
    if (!member.length) throw new HoursError('unknown_member', 404);
    await tx.$executeRaw`DELETE FROM agent_shifts WHERE account_id=${tenant.accountId}::uuid AND user_id=${userId}::uuid`;
    const rows = WEEKDAYS.flatMap((weekday) => (week[weekday] ?? [])
      .map((r) => ({ weekday, start_minute: minuteOf(r.start), end_minute: minuteOf(r.end) })));
    if (rows.length)
      await tx.$executeRaw`INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute)
        SELECT ${tenant.accountId}::uuid,${userId}::uuid,r.weekday,r.start_minute,r.end_minute
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(weekday text,start_minute smallint,end_minute smallint)`;
    await audit(tx, tenant, 'hours.shifts_saved', userId, { shifts: rows.length });
    return week;
  });
}
