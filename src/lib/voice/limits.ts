/**
 * Sizes, rates and live-call limits of the internal voice API (ca1-b, design 4.3 and 7). Starting values: all assumed,
 * owner to confirm. Pure: no database, no logging.
 */
import type { RateLimitOptions } from '@/lib/rate-limit';

export const VOICE_ROUTES = ['claim', 'inbound', 'session', 'knowledge', 'turns', 'metrics', 'recording-url', 'finish', 'actions'] as const;
export type VoiceRoute = (typeof VOICE_ROUTES)[number];

const KB = 1024;
const MINUTE = 60_000;

/** Largest request body per route, in bytes (413 too_large above it). */
export const VOICE_BODY_CAPS: Readonly<Record<VoiceRoute, number>> = {
  claim: 2 * KB, inbound: 4 * KB, session: KB, knowledge: 4 * KB, turns: 128 * KB, metrics: 2 * KB, 'recording-url': KB, finish: 4 * KB, actions: 8 * KB,
};

/**
 * Per process, before the signature: one count per address for strangers, and another per key id for requests that name
 * one of our keys, so strangers behind the same proxy address cannot use up the voice service's share.
 */
export const VOICE_FRONT_RATE: RateLimitOptions = { limit: 1_200, windowMs: MINUTE };
/** claim and inbound: the whole platform. The other routes: one token. */
export const VOICE_ROUTE_RATES: Readonly<Record<VoiceRoute, RateLimitOptions>> = {
  claim: { limit: 60, windowMs: MINUTE },
  inbound: { limit: 120, windowMs: MINUTE },
  session: { limit: 5, windowMs: MINUTE },
  knowledge: { limit: 30, windowMs: MINUTE },
  turns: { limit: 60, windowMs: MINUTE },
  metrics: { limit: 20, windowMs: MINUTE },
  'recording-url': { limit: 5, windowMs: MINUTE },
  finish: { limit: 10, windowMs: MINUTE },
  actions: { limit: 30, windowMs: MINUTE },
};
/** inbound, per phone line. inbound.ts applies it right after the line lookup. */
export const VOICE_LINE_RATE: RateLimitOptions = { limit: 30, windowMs: MINUTE };

export interface VoiceLiveCallLimits { platform: number; workspace: number }

/** Digits only and 1 to 500; anything else means the default, never "no limit". */
function liveLimit(raw: string | undefined, fallback: number): number {
  const text = raw?.trim() ?? '';
  const value = /^\d{1,3}$/.test(text) ? Number(text) : 0;
  return value >= 1 && value <= 500 ? value : fallback;
}

/** VOICE_MAX_LIVE_CALLS and VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: calls at once. Set the first just under the lowest provider limit. */
export function voiceLiveCallLimits(env: Record<string, string | undefined> = process.env): VoiceLiveCallLimits {
  return { platform: liveLimit(env.VOICE_MAX_LIVE_CALLS, 5), workspace: liveLimit(env.VOICE_MAX_LIVE_CALLS_PER_WORKSPACE, 3) };
}
