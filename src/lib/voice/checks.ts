/**
 * ca3-f: the weekly check sheet. A person of the workspace listens to 20 AI calls of the last finished week (Monday to Sunday, India time) and
 * notes what they found: codes and counts in voice_call_checks, never words, a name or a number. Server only. Runs as the app role inside
 * withTenant; the routes have checked the switch, the live role and voice.review. The row itself names who checked last, and when.
 *
 * The 20 are the workspace's, not each member's: a member gets those of them that they may see. Only calls the pilot's figures count
 * (crm_platform_voice_pilot): answered phone calls that the phone company confirmed. The order is random and fixed: md5 of the call and its week.
 */
import { Prisma } from '@prisma/client';

import { dataError } from '@/lib/data/errors';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { voiceCallRows } from './call-list';
import { VOICE_SETTINGS_DEFAULTS, type CHECK_OPT_OUTS, type CHECK_TASKS } from './config';
import { VoiceReviewError } from './review';

export const CHECK_CALLS = 20;

export interface CheckInput {
  /** The agent named the business and said that it is an AI assistant. */
  opening_ok: boolean;
  task: (typeof CHECK_TASKS)[number];
  /** Details the agent had to ask for, and got. */
  asked: number;
  captured: number;
  /** Details stored without a person, and right. */
  written: number;
  written_right: number;
  opt_out: (typeof CHECK_OPT_OUTS)[number];
}
export interface CheckView extends CheckInput { checked_at: string }
export interface CheckCall {
  id: string;
  direction: 'inbound' | 'outbound';
  started_at: string;
  duration_seconds: number | null;
  agent: string | null;
  /** When the keeping time of its words and recording ends, and whether it has. */
  words_until: string;
  words_gone: boolean;
  check: CheckView | null;
}
export interface CheckSheet {
  /** The Monday of the week, YYYY-MM-DD in India. */
  week: string;
  retention_days: number;
  calls: CheckCall[];
}

const DAY = 86_400_000, WEEK = 7 * DAY;
/** India has one time zone and no summer time. */
const INDIA = 5.5 * 3_600_000;
/** 5 January 1970, a Monday. */
const MONDAY = 4 * DAY;

/** The start of the week of `at`: Monday 00:00 in India. */
export function weekStart(at: Date): Date {
  const local = at.getTime() + INDIA - MONDAY;
  return new Date(local - (((local % WEEK) + WEEK) % WEEK) + MONDAY - INDIA);
}
const weekKey = (start: Date) => new Date(start.getTime() + INDIA).toISOString().slice(0, 10);

type CheckRow = CheckInput & { call_id: string; checked_at: Date };
const COLUMNS = Prisma.sql`call_id::text AS call_id, opening_ok, task, asked, captured, written, written_right, opt_out, checked_at`;
const view = ({ opening_ok, task, asked, captured, written, written_right, opt_out, checked_at }: CheckRow): CheckView =>
  ({ opening_ok, task, asked, captured, written, written_right, opt_out, checked_at: checked_at.toISOString() });

/**
 * The ids of a week's calls, in their fixed order. Checked calls keep their place on the sheet, because the phone company can confirm a call days
 * later and it would push one out; so when a call is deleted only the next one of the order comes in, and no other moves or loses its check.
 */
async function chosenCalls(tx: TenantTransaction, accountId: string, start: Date): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string; place: string }[]>`
    SELECT c.id::text AS id, md5(c.id::text || ${weekKey(start)}::text) AS place
    FROM voice_calls c LEFT JOIN voice_call_checks k ON k.account_id = c.account_id AND k.call_id = c.id
    WHERE c.account_id = ${accountId}::uuid AND c.channel = 'pstn' AND c.answered_at IS NOT NULL AND c.provider_confirmed_at IS NOT NULL
      AND c.started_at >= ${start.toISOString()}::timestamptz AND c.started_at < ${new Date(start.getTime() + WEEK).toISOString()}::timestamptz
    ORDER BY k.call_id IS NULL, place LIMIT ${CHECK_CALLS}`;
  return rows.sort((a, b) => (a.place < b.place ? -1 : 1)).map((row) => row.id);
}

export const checkSheet = (ctx: TenantContext, now = new Date()): Promise<CheckSheet> => withTenant(ctx, async (tx) => {
  const start = new Date(weekStart(now).getTime() - WEEK);
  const ids = await chosenCalls(tx, ctx.accountId, start);
  // Only those this member may see.
  const calls = new Map((ids.length ? await voiceCallRows(tx, ctx.accountId, Prisma.sql`c.id = ANY(${ids}::uuid[])`) : []).map((row) => [row.id, row]));
  const checks = new Map((await tx.$queryRaw<CheckRow[]>`SELECT ${COLUMNS} FROM voice_call_checks
    WHERE account_id = ${ctx.accountId}::uuid AND call_id = ANY(${[...calls.keys()]}::uuid[])`).map((row) => [row.call_id, view(row)]));
  const [settings] = await tx.$queryRaw<{ retention_days: number }[]>`SELECT retention_days FROM voice_settings WHERE account_id = ${ctx.accountId}::uuid`;
  const retention_days = settings?.retention_days ?? VOICE_SETTINGS_DEFAULTS.retention_days;
  return {
    week: weekKey(start), retention_days,
    calls: ids.flatMap((id) => {
      const call = calls.get(id);
      if (!call) return [];
      const until = new Date(call.started_at.getTime() + retention_days * DAY);
      return [{
        id, direction: call.direction, started_at: call.started_at.toISOString(), duration_seconds: call.duration_seconds, agent: call.agent_name,
        words_until: until.toISOString(), words_gone: until < now, check: checks.get(id) ?? null,
      }];
    }),
  };
});

/**
 * Saves a check, or corrects one. `not_found` for a call of another workspace, one this member may not see, one that is gone, and one that is not
 * on the sheet of its own finished week: so nobody picks the calls. A page left open over Sunday night can still save.
 */
export const saveCheck = (ctx: TenantContext & { userId: string }, callId: string, input: CheckInput, now = new Date()): Promise<CheckView> => withTenant(ctx, async (tx) => {
  const [call] = await voiceCallRows(tx, ctx.accountId, Prisma.sql`c.id = ${callId}::uuid`);
  const start = call && weekStart(call.started_at);
  if (!start || start >= weekStart(now) || !(await chosenCalls(tx, ctx.accountId, start)).includes(callId)) throw new VoiceReviewError('not_found', 404);
  // account_id and checked_at are the database's.
  const [row] = await tx.$queryRaw<CheckRow[]>`
    INSERT INTO voice_call_checks(call_id, opening_ok, task, asked, captured, written, written_right, opt_out, checked_by)
    VALUES(${callId}::uuid, ${input.opening_ok}, ${input.task}, ${input.asked}::int, ${input.captured}::int, ${input.written}::int, ${input.written_right}::int,
      ${input.opt_out}, ${ctx.userId}::uuid)
    ON CONFLICT (account_id, call_id) DO UPDATE SET opening_ok = EXCLUDED.opening_ok, task = EXCLUDED.task, asked = EXCLUDED.asked, captured = EXCLUDED.captured,
      written = EXCLUDED.written, written_right = EXCLUDED.written_right, opt_out = EXCLUDED.opt_out, checked_by = EXCLUDED.checked_by
    RETURNING ${COLUMNS}`
    // Deleted since we looked.
    .catch((error: unknown) => { throw dataError(error).code === '23503' ? new VoiceReviewError('not_found', 404) : error; });
  return view(row);
});
