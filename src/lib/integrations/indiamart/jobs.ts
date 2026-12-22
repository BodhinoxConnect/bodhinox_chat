// ie-g: the indiamart.* jobs, run inside the job's tenant scope.
import { INDIAMART_FOLLOWUP_JOB, INDIAMART_PULL_JOB } from './config';

export async function handleIndiamartJob(accountId: string, type: string, payload: Record<string, unknown>): Promise<void> {
  if (type === INDIAMART_PULL_JOB) return (await import('./leads')).handleIndiamartPullJob(accountId);
  if (type === INDIAMART_FOLLOWUP_JOB) {
    if (payload.accountId !== accountId) throw new Error('tenant mismatch');
    return (await import('./followup')).handleIndiamartFollowupJob(accountId, payload);
  }
  throw new Error('Unsupported job type');
}
