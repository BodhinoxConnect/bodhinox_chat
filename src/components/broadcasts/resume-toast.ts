type ResumeAnswer = { resuming?: number; remaining?: number; waits_for_quiet_hours?: boolean; number_not_working?: number };

/** The text when it is quiet hours for everyone in the pass, so nothing is being sent yet; null otherwise. */
export function quietHoursToast({ resuming = 0, waits_for_quiet_hours }: ResumeAnswer): [key: 'toastResumeQuietHours', values: { count: number }] | null {
  return resuming && waits_for_quiet_hours ? ['toastResumeQuietHours', { count: resuming }] : null;
}

/** Failed people "Retry failed" left out because their number cannot send (backlog 74): a Campaigns.numbers key and its values. */
export function numberLeftOut({ number_not_working: count = 0 }: ResumeAnswer): [key: 'retrySkipped', values: { count: number }] | null {
  return count ? ['retrySkipped', { count }] : null;
}

/** What the campaign page says after Resume or "Retry failed" was accepted: a Broadcasts.detail key and its values. */
export function resumeToast(answer: ResumeAnswer): [key: string, values?: Record<string, number>] {
  const { resuming = 0, remaining = 0 } = answer;
  if (!resuming) return ['toastResumeNothing'];
  const held = quietHoursToast(answer);
  if (held) return held;
  return remaining > 0 ? ['toastResumeStartedCapped', { count: resuming, remaining }] : ['toastResumeStarted', { count: resuming }];
}
