import type { TenantTransaction } from '@/lib/db/tenant';
import { readInboxSettings } from './inbox-settings';
import {
  isOnShift, isWithinWorkingHours, parseWorkingHours, WEEKDAYS,
  type Holiday, type HoursSchedule, type ShiftWeek, type Weekday, type WorkingHours,
} from './working-hours';

/**
 * v3.0-c: the one place that decides which hours apply. Routing, the away reply,
 * flows, reports and status ask isOpen (or scheduleFor); nothing else evaluates
 * workspace_holidays, working_hours_overrides or agent_shifts.
 *
 * A chat's week is its WhatsApp number's own week, else the week of its assignee's
 * team (the earliest created team that has one), else the workspace's. An override
 * without a single open range is ignored. Holidays are workspace-wide and close all
 * of these. A member is judged by shifts only; without shifts, always on shift.
 * Times are always in the workspace zone.
 *
 * Switch WORKING_HOURS_V2_ENABLED off (the default): the workspace week, no
 * holidays, members always on shift, and no query beyond the inbox settings.
 * Runs inside the caller's tenant transaction (app or worker).
 */
export const workingHoursV2Enabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.WORKING_HOURS_V2_ENABLED === 'true';

export type HoursScope =
  | { kind: 'workspace' }
  | { kind: 'number'; whatsappConfigId: string }
  | { kind: 'team'; teamId: string }
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'member'; userId: string };
export type ChatHoursScope = Exclude<HoursScope, { kind: 'member' }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The first stored week that parses and has an open range. */
function firstOpenWeek(rows: { week: unknown }[]): WorkingHours | null {
  for (const { week } of rows) {
    const parsed = parseWorkingHours(week);
    if (parsed && WEEKDAYS.some((day) => parsed[day]?.length)) return parsed;
  }
  return null;
}

async function overrideOf(tx: TenantTransaction, accountId: string, scope: 'number' | 'team', id: string | null): Promise<WorkingHours | null> {
  if (!id || !UUID.test(id)) return null;
  return firstOpenWeek(await tx.$queryRaw<{ week: unknown }[]>`SELECT week FROM working_hours_overrides
    WHERE account_id=${accountId}::uuid AND scope_type=${scope} AND scope_id=${id}::uuid`);
}

async function conversationWeek(tx: TenantTransaction, accountId: string, conversationId: string): Promise<WorkingHours | null> {
  if (!UUID.test(conversationId)) return null;
  const [chat] = await tx.$queryRaw<{ number: string | null; assignee: string | null }[]>`SELECT whatsapp_config_id::text AS number,
    assigned_agent_id::text AS assignee FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
  if (!chat) return null;
  const own = await overrideOf(tx, accountId, 'number', chat.number);
  if (own || !chat.assignee) return own;
  return firstOpenWeek(await tx.$queryRaw<{ week: unknown }[]>`SELECT o.week FROM working_hours_overrides o
    JOIN teams t ON t.account_id=o.account_id AND t.id=o.scope_id
    JOIN team_members tm ON tm.account_id=t.account_id AND tm.team_id=t.id
    WHERE o.account_id=${accountId}::uuid AND o.scope_type='team' AND tm.user_id=${chat.assignee}::uuid
    ORDER BY t.created_at,t.id`);
}

/** The week, zone and holidays that apply. Switch off: the workspace week and no holidays, one query. */
export async function scheduleFor(tx: TenantTransaction, accountId: string, scope: ChatHoursScope): Promise<Required<HoursSchedule>> {
  const { timezone, working_hours } = await readInboxSettings(tx, accountId);
  if (!workingHoursV2Enabled()) return { timezone, working_hours, holidays: [] };
  const holidays = await tx.$queryRaw<Holiday[]>`SELECT holiday_date::text AS date,yearly FROM workspace_holidays
    WHERE account_id=${accountId}::uuid`;
  const own = scope.kind === 'number' ? await overrideOf(tx, accountId, 'number', scope.whatsappConfigId)
    : scope.kind === 'team' ? await overrideOf(tx, accountId, 'team', scope.teamId)
      : scope.kind === 'conversation' ? await conversationWeek(tx, accountId, scope.conversationId) : null;
  return { timezone, working_hours: own ?? working_hours, holidays };
}

/** Every week that decides for a chat today, for reports: read once instead of chat by chat. */
export interface ChatSchedules {
  /** 'workspace', 'n:<number id>' and 't:<team id>'. */
  schedules: Map<string, Required<HoursSchedule>>;
  /** Numbers with a week of their own. */
  numbers: string[];
  /** Members whose chats follow a team's week, when the number has none. */
  members: { userId: string; teamId: string }[];
}

/** scheduleFor({ kind: 'conversation' }) for all chats at once: a chat's key is its number's, else its assignee's, else 'workspace'. */
export async function chatSchedules(tx: TenantTransaction, accountId: string): Promise<ChatSchedules> {
  const workspace = await scheduleFor(tx, accountId, { kind: 'workspace' });
  const schedules: ChatSchedules['schedules'] = new Map([['workspace', workspace]]);
  if (!workingHoursV2Enabled()) return { schedules, numbers: [], members: [] };
  const own = (await tx.$queryRaw<{ scope: string; id: string; week: unknown }[]>`SELECT scope_type AS scope,scope_id::text AS id,week
    FROM working_hours_overrides WHERE account_id=${accountId}::uuid AND scope_type IN ('number','team')`)
    .flatMap(({ scope, id, week }) => { const open = firstOpenWeek([{ week }]); return open ? [{ scope, id, open }] : []; });
  for (const { scope, id, open } of own) schedules.set(`${scope === 'number' ? 'n' : 't'}:${id}`, { ...workspace, working_hours: open });
  const teams = own.filter((o) => o.scope === 'team').map((o) => o.id);
  const members = teams.length ? await tx.$queryRaw<ChatSchedules['members']>`SELECT DISTINCT ON (tm.user_id) tm.user_id::text AS "userId",
      t.id::text AS "teamId" FROM team_members tm JOIN teams t ON t.account_id=tm.account_id AND t.id=tm.team_id
    WHERE tm.account_id=${accountId}::uuid AND t.id=ANY(${teams}::uuid[]) ORDER BY tm.user_id,t.created_at,t.id` : [];
  return { schedules, numbers: own.filter((o) => o.scope === 'number').map((o) => o.id), members };
}

export interface ShiftRow { weekday: string; start_minute: number; end_minute: number }

const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** agent_shifts rows of one member as a week (1440 = "24:00"). */
export function shiftWeekOf(rows: ShiftRow[]): ShiftWeek {
  const week: ShiftWeek = {};
  for (const row of [...rows].sort((a, b) => a.start_minute - b.start_minute))
    (week[row.weekday as Weekday] ??= []).push({ start: clock(row.start_minute), end: clock(row.end_minute) });
  return week;
}

/** isOpen for several members at once: those on shift at `at`. Switch off: all of them, without a query. */
export async function membersOnShift(tx: TenantTransaction, accountId: string, userIds: readonly string[], at: Date = new Date()): Promise<Set<string>> {
  if (!workingHoursV2Enabled() || !userIds.length) return new Set(userIds);
  const rows = await tx.$queryRaw<(ShiftRow & { user_id: string })[]>`SELECT user_id::text AS user_id,weekday,start_minute::int AS start_minute,
    end_minute::int AS end_minute FROM agent_shifts WHERE account_id=${accountId}::uuid AND user_id=ANY(${[...userIds]}::uuid[])`;
  if (!rows.length) return new Set(userIds);
  const { timezone } = await readInboxSettings(tx, accountId);
  const byMember = Map.groupBy(rows, (row) => row.user_id.toLowerCase());
  return new Set(userIds.filter((id) => isOnShift(shiftWeekOf(byMember.get(id.toLowerCase()) ?? []), timezone, at)));
}

/** The one question routing, reports and status ask. Switch off: the workspace week for chat scopes, true for a member. */
export async function isOpen(tx: TenantTransaction, accountId: string, scope: HoursScope, at: Date = new Date()): Promise<boolean> {
  if (scope.kind !== 'member') return isWithinWorkingHours(await scheduleFor(tx, accountId, scope), at);
  if (!workingHoursV2Enabled() || !UUID.test(scope.userId)) return true;
  const rows = await tx.$queryRaw<ShiftRow[]>`SELECT weekday,start_minute::int AS start_minute,end_minute::int AS end_minute
    FROM agent_shifts WHERE account_id=${accountId}::uuid AND user_id=${scope.userId}::uuid`;
  if (!rows.length) return true;
  return isOnShift(shiftWeekOf(rows), (await readInboxSettings(tx, accountId)).timezone, at);
}
