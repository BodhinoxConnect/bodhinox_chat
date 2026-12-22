import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ pull: vi.fn(), followup: vi.fn() }));
vi.mock('./leads', () => ({ handleIndiamartPullJob: h.pull }));
vi.mock('./followup', () => ({ handleIndiamartFollowupJob: h.followup }));
import { handleIndiamartJob } from './jobs';

const A = '6f1c2d3e-0000-4000-8000-0000000000aa', B = '6f1c2d3e-0000-4000-8000-0000000000bb';
beforeEach(() => vi.clearAllMocks());

it('runs each job for its own workspace and refuses another one or an unknown type', async () => {
  await handleIndiamartJob(A, 'indiamart.pull', {});
  expect(h.pull).toHaveBeenCalledWith(A);
  await handleIndiamartJob(A, 'indiamart.lead_followup', { accountId: A, leadId: 'x' }, { attempts: 3, maxAttempts: 3 });
  expect(h.followup).toHaveBeenCalledWith(A, { accountId: A, leadId: 'x' }, { attempts: 3, maxAttempts: 3 });
  await expect(handleIndiamartJob(A, 'indiamart.lead_followup', { accountId: B, leadId: 'x' })).rejects.toThrow('tenant mismatch');
  await expect(handleIndiamartJob(A, 'indiamart.other', {})).rejects.toThrow('Unsupported job type');
  expect(h.followup).toHaveBeenCalledTimes(1);
});
