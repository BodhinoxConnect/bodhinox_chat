// Platform console › Voice health (AI phone calls, ca1-d): how well Plivo's call
// records are read, the lines, counts of the last 24 hours and 7 days, reply time,
// and the calls that need a look (crm_platform_voice_summary and
// crm_platform_voice_problems). Ids, codes and counts only: never a phone number,
// a contact, a word of a call or a token. Read-only.

import { VOICE_RECORDS_LATE_S } from '@/lib/ops/health';
import type { PlatformVoiceCheckState, PlatformVoiceHealth, PlatformVoiceSummary } from '@/types/platform';
import { platformVoiceProblems, platformVoiceSummary } from './db';

/** Problems listed at most; the database function returns no more than this. */
export const VOICE_PROBLEMS_SHOWN = 100;

/** Whether Plivo's word can be trusted now; judged by read_to, because a good check can still leave a backlog unread. */
export function voiceCheckState(summary: Pick<PlatformVoiceSummary, 'readTo' | 'lastOkAt' | 'lastError' | 'lastErrorAt'>, now: Date = new Date()): PlatformVoiceCheckState {
  const ms = (value: string | null) => (value ? Date.parse(value) : -Infinity);
  if (!summary.lastOkAt && !summary.lastError) return 'not_connected';
  if (summary.lastError && ms(summary.lastErrorAt) > ms(summary.lastOkAt)) return 'error';
  return now.getTime() - ms(summary.readTo) > VOICE_RECORDS_LATE_S * 1000 ? 'late' : 'ok';
}

export async function loadVoiceHealth(now: Date = new Date()): Promise<PlatformVoiceHealth> {
  const [summary, problems] = await Promise.all([platformVoiceSummary(), platformVoiceProblems(VOICE_PROBLEMS_SHOWN)]);
  const { week } = summary;
  return {
    check: voiceCheckState(summary, now),
    hasCalls: summary.liveNow > 0 || problems.length > 0
      || week.completed + week.missed + week.failed + week.unknown + week.unseenExpected + week.unseenOther > 0,
    summary,
    problems,
    truncated: problems.length >= VOICE_PROBLEMS_SHOWN,
  };
}
