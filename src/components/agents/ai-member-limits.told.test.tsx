// Settings → AI usage → By team member (backlog 367) and the refresh of a chat's assessment: what a member is told. No DOM: see src/test/hook-runner.ts.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useFormatter: () => ({ number: String }) }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-feature', () => ({ useFeature: () => true }));
vi.mock('@/components/inbox/ai-assessment/assessment-store', () => ({ readAssessment: async () => undefined, useAssessmentRead: () => ({ kind: 'ok', enabled: true, assessment: null }) }));

import { useAssessment } from '@/components/inbox/ai-assessment/assessment-panel';
import { find, elements } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { AiMemberLimits } from './ai-member-limits';

beforeEach(() => { for (const fn of [h.authFetch, h.success, h.error]) fn.mockReset(); });

it('says that the use could not be loaded, and tries again', async () => {
  h.authFetch.mockResolvedValueOnce(Response.json({}, { status: 500 }));
  const page = mount(() => AiMemberLimits());
  await page.settle();
  const failed = find(elements(page.result()), 'InlineError')!;
  expect(failed.props.message).toBe('loadFailed');
  h.authFetch.mockResolvedValueOnce(Response.json({ default_limit: null, members: [] }));
  (failed.props.onRetry as () => void)();
  await page.settle();
  expect(find(elements(page.result()), 'MemberLimitRows')).toBeTruthy();
});

it('a refused refresh shows the words of the server for the own limit, and the usual text for any other 402', async () => {
  const page = mount(() => useAssessment('c1'));
  h.authFetch.mockResolvedValueOnce(Response.json({ error: 'Your own limit', code: 'member_limit' }, { status: 402 }));
  page.result()!.refresh();
  await page.settle();
  h.authFetch.mockResolvedValueOnce(Response.json({ error: 'Plan' }, { status: 402 }));
  page.result()!.refresh();
  await page.settle();
  expect(h.error.mock.calls).toEqual([['Your own limit'], ['refreshFailed']]);
  expect(h.success).not.toHaveBeenCalled();
});
