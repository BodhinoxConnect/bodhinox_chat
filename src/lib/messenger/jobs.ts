// v2.3-f: the messenger.* jobs. Each handler returns early while MESSENGER_ENABLED is off, so a job queued before calls nothing after.

export const MESSENGER_WEBHOOK_JOB = 'messenger.webhook';
export const MESSENGER_PROFILE_FETCH_JOB = 'messenger.profile_fetch';
/** v2.3-g: whether an echo without an app id was a person outside our inbox (echo-pause.ts). */
export const MESSENGER_ECHO_PAUSE_JOB = 'messenger.echo_pause';

/** Pre-scope: one Page's events of one verified delivery; the Page is resolved to its workspace again. */
export async function handleMessengerWebhookJob(payload: Record<string, unknown>, assertLease: () => void = () => {}): Promise<void> {
  await (await import('./process-webhook')).processMessengerWebhookJob(payload, assertLease);
}

/** Tenant-scoped messenger.* jobs. */
export async function handleMessengerJob(accountId: string, type: string, payload: Record<string, unknown>): Promise<void> {
  if (payload.accountId !== accountId) throw new Error('Messenger job tenant mismatch');
  if (type === MESSENGER_ECHO_PAUSE_JOB) {
    await (await import('./echo-pause')).runMessengerEchoPauseCheck(accountId, payload);
    return;
  }
  if (type !== MESSENGER_PROFILE_FETCH_JOB) throw new Error('Unknown Messenger job');
  await (await import('./profile')).handleProfileFetchJob(accountId, payload);
}
