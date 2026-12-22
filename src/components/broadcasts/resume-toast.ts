/** What the campaign page says after Resume or "Retry failed" was accepted: a Broadcasts.detail key and its values. */
export function resumeToast(answer: { resuming?: number; remaining?: number; waits_for_quiet_hours?: boolean }): [key: string, values?: Record<string, number>] {
  const { resuming = 0, remaining = 0 } = answer;
  if (!resuming) return ['toastResumeNothing'];
  // ie-a: it is quiet hours for everyone in this pass, so nothing is being sent yet.
  if (answer.waits_for_quiet_hours) return ['toastResumeQuietHours', { count: resuming }];
  return remaining > 0 ? ['toastResumeStartedCapped', { count: resuming, remaining }] : ['toastResumeStarted', { count: resuming }];
}
