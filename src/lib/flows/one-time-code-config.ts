/**
 * One-time discount codes in messages (backlog 341): the flow action "Create discount code", and one code per person in a
 * WhatsApp campaign. Off unless ONE_TIME_CODES_ENABLED is exactly "true", on the worker first, then on web. No imports: client-safe.
 *
 * Off: a flow with the action cannot be published and a campaign with one-time codes is refused; the builder and the wizard
 * show nothing new. A live flow skips the action. A campaign created while it was on still sends its codes: what it needs is
 * stored on the campaign, and its message has no other value for that place.
 */
export function oneTimeCodesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ONE_TIME_CODES_ENABLED === 'true';
}

/** Whole percent, and how many hours a code works (the hours of a cart reminder's code). */
export const ONE_TIME_CODE_LIMITS = { percentMin: 1, percentMax: 50, hoursMin: 1, hoursMax: 168 } as const;

export interface OneTimeCode { percent: number; hours: number }

const whole = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** A well-formed percent and hours within the limits, or null. */
export function readOneTimeCode(raw: unknown): OneTimeCode | null {
  const { percent, hours } = (raw ?? {}) as { percent?: unknown; hours?: unknown };
  const L = ONE_TIME_CODE_LIMITS;
  return whole(percent, L.percentMin, L.percentMax) && whole(hours, L.hoursMin, L.hoursMax) ? { percent: percent as number, hours: hours as number } : null;
}

/** Stands for the person's own code in a campaign's fixed text values, until just before their message is sent. */
export const ONE_TIME_CODE_TOKEN = '{{one_time_code}}';
/** Shown in the wizard's preview and sent by "Send test"; never a code that works (0 and 1 are never in a real one). */
export const SAMPLE_ONE_TIME_CODE = 'SAMPLE0101';

export const withOneTimeCode = (values: readonly string[], code: string): string[] => values.map((v) => v.replaceAll(ONE_TIME_CODE_TOKEN, code));
