// Stage 5 (5D): the pure maths of a timed pause of automated replies, shared
// by the server (src/lib/inbox/automation-pause.ts, bot-pause.ts) and the
// inbox control. No database imports, so client components can use it.

/** The pause state as stored on a conversation row. */
export interface PauseRow {
  bot_paused?: boolean | null;
  bot_paused_until?: string | Date | null;
  /** v1.1-c: the end time a phone-app echo pause wrote (equals bot_paused_until while that pause runs). */
  phone_app_paused_until?: string | Date | null;
}

/**
 * v1.1-c: whether the running pause is the one a reply from the WhatsApp
 * Business phone app started: the pause is active and its end time is the one
 * the echo wrote. A manual pause, Resume, a hand-over or a longer existing
 * pause all make the two times differ.
 */
export function phoneAppPause(row: PauseRow | null | undefined, now: Date = new Date()): boolean {
  if (!row || !pauseActive(row, now)) return false;
  if (!row.bot_paused_until || !row.phone_app_paused_until) return false;
  const until = new Date(row.bot_paused_until).getTime();
  const phone = new Date(row.phone_app_paused_until).getTime();
  return !Number.isNaN(until) && until === phone;
}

/**
 * Whether automated replies are paused now: bot_paused is set and either no
 * end time (until resumed) or an end time still in the future. An unreadable
 * time counts as until resumed, so nothing resumes by accident.
 */
export function pauseActive(row: PauseRow | null | undefined, now: Date = new Date()): boolean {
  if (!row?.bot_paused) return false;
  if (row.bot_paused_until === null || row.bot_paused_until === undefined) return true;
  const until = new Date(row.bot_paused_until).getTime();
  return Number.isNaN(until) || until > now.getTime();
}

/** When a pause of `minutes` started at `now` ends; null for until resumed. */
export function pauseEndsAt(minutes: number | null, now: Date = new Date()): Date | null {
  return minutes === null ? null : new Date(now.getTime() + minutes * 60_000);
}

/** v1.1-c: the phone-app pause setting typed in AI settings, as whole minutes in 15..1440 (240 when empty or unreadable). */
export function clampPhoneAppPause(draft: string): number {
  const minutes = Math.floor(Number(draft));
  if (!draft.trim() || !Number.isFinite(minutes)) return 240;
  return Math.min(1440, Math.max(15, minutes));
}
