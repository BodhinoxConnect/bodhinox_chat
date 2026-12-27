// Platform console › Voice health › Pilot (ca3-f): the figures a pilot of AI phone calls is judged by, per workspace and language, each with its
// counts, its target and a state. Server only, read-only. The counts come from crm_platform_voice_pilot; every rate and state is made here, in
// pilotWorkspace(). Counts only: no phone number, no call id and no words.

import { z } from 'zod';
import { voiceLinesEnabled } from '@/lib/voice/flag';
import { VOICE_PILOT_DAYS, type PlatformVoicePilot, type PlatformVoicePilotWorkspace, type VoicePilotFigure, type VoicePilotState } from '@/types/platform';
import { platformVoicePilot, type VoicePilotCounts, type VoicePilotRow } from './db';
import { parse } from './voice-wallet';

/** Fewer calls (or details) than this prove nothing. */
const FEWEST = 20;
const MINUTES_APART = 3;
/** Telugu has its own two targets. A language we do not know is held to the higher ones. */
const targets = (language: string | null) => (language === 'te-IN' ? { captured: 75, task: 70 } : { captured: 85, task: 80 });

/** "Too few" comes first, so a figure from few calls is never good. Only share() with a target of 100 and the complaints say "not met" before that. */
const judge = (count: number, met: boolean): VoicePilotState => (!(count >= FEWEST) ? 'few' : met ? 'good' : 'below');

/** Of a target of 100 one miss is proof enough, however few there were. Whole numbers are compared, not the rounded percent; and that is rounded away from the target, so 94.96 is never shown as 95. */
function share(figure: VoicePilotFigure['figure'], part: number, of: number, target: number): VoicePilotFigure {
  return { figure, part, of, target, value: of > 0 ? Math.floor((part * 1000) / of) / 10 : null, state: target === 100 && part < of ? 'below' : judge(of, part * 100 >= target * of) };
}

function delay(figure: VoicePilotFigure['figure'], ms: number | null, target: number, of: VoicePilotCounts): VoicePilotFigure {
  return { figure, part: of.delay_calls, of: of.calls, target, value: ms, state: judge(of.delay_calls, ms !== null && ms <= target) };
}

function minutes(c: VoicePilotCounts): VoicePilotFigure {
  const ours = c.our_seconds, theirs = c.provider_seconds, apart = Math.abs(ours - theirs);
  // The seconds are those of the calls with both lengths, and so is the number that has to be enough.
  return { figure: 'minutes', part: ours, of: theirs, target: MINUTES_APART, value: theirs > 0 ? Math.ceil((apart * 1000) / theirs) / 10 : null,
    state: judge(c.both_calls, theirs > 0 && apart * 100 <= MINUTES_APART * theirs) };
}

/** Every rate and state of one workspace. Pure. */
export function pilotWorkspace({ languages, ...row }: VoicePilotRow): PlatformVoicePilotWorkspace {
  const calls = languages.reduce((sum, c) => sum + c.calls, 0);
  return {
    ...row,
    // Not a rate: one complaint misses the target however few calls there were. None is only good after enough calls.
    complaintsState: row.complaintsOperator + row.complaintsAuthority > 0 ? 'below' : judge(calls, true),
    languages: languages.map((c) => {
      const target = targets(c.language);
      return {
        language: c.language, calls: c.calls, timedCalls: c.timed_calls, providerCalls: c.provider_calls, optOutsVoice: c.opt_outs_voice, optOutsKey: c.opt_outs_key,
        figures: [
          delay('delayP50', c.delay_p50_ms, 1000, c),
          delay('delayP95', c.delay_p95_ms, 2000, c),
          share('opening', c.opening_ok, c.checks, 100),
          share('task', c.task_done, c.task_done + c.task_not_done, target.task),
          share('captured', c.captured, c.asked, target.captured),
          share('written', c.written_right, c.written, 95),
          share('optOut', c.opt_out_honoured, c.opt_out_honoured + c.opt_out_missed, 100),
          minutes(c),
        ],
      };
    }),
  };
}

const daysSchema = z.enum(VOICE_PILOT_DAYS).nullable();

/** Query days=7, 14 (also without it) or 28. */
export async function loadVoicePilot(params: URLSearchParams): Promise<PlatformVoicePilot> {
  const days = parse(daysSchema, params.get('days')) ?? '14';
  return { linesOn: voiceLinesEnabled(), days, workspaces: (await platformVoicePilot(Number(days))).map(pilotWorkspace) };
}
