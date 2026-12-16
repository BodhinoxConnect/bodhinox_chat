// The failure summary's links (v1.3-d): logs and runs opened on the failed ones only.
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import InstagramLogsPage from '@/app/(dashboard)/instagram/automations/[id]/logs/page';
import WhatsAppLogsPage from '@/app/(dashboard)/whatsapp/automations/[id]/logs/page';
import FlowRunsPage from '@/app/(dashboard)/flows/[id]/runs/page';
import { runLogQuery } from './automation-logs';

afterEach(() => vi.unstubAllEnvs());
const FLAG = 'AUTOMATION_FAILURE_SUMMARY_ENABLED';

it.each([[WhatsAppLogsPage, 'whatsapp'], [InstagramLogsPage, 'instagram']])('reads ?status=failed on the %s log page', async (Page, channel) => {
  const open = (status?: string | string[]) => Page({ params: Promise.resolve({ id: 'r1' }), searchParams: Promise.resolve({ status }) });
  vi.stubEnv(FLAG, 'true');
  const failed = await open('failed');
  expect(failed.props).toEqual({ id: 'r1', channel, failedOnly: true });
  for (const status of [undefined, 'success', ['failed', 'failed']]) expect((await open(status)).props.failedOnly).toBe(false);
  // Another key, so the link also works from the page itself.
  expect((await open()).key).not.toBe(failed.key);
  vi.stubEnv(FLAG, '');
  expect((await open('failed')).props.failedOnly).toBe(false);
});

it('adds the status filter only for failed runs', () => {
  const filters = (onlyFailed: boolean) => {
    const calls: unknown[][] = [];
    const query: Record<string, unknown> = {};
    for (const name of ['from', 'select', 'eq', 'order', 'limit']) query[name] = (...args: unknown[]) => { if (name === 'eq') calls.push(args); return query; };
    runLogQuery(query as never, 'r1', onlyFailed);
    return calls;
  };
  expect(filters(false)).toEqual([['automation_id', 'r1']]);
  expect(filters(true)).toEqual([['automation_id', 'r1'], ['status', 'failed']]);
});

it('reads ?status=failed on the flow runs page', async () => {
  const open = (status?: string | string[]) => FlowRunsPage({ searchParams: Promise.resolve({ status }) });
  vi.stubEnv(FLAG, 'true');
  const failed = await open('failed');
  expect(failed.props).toEqual({ failedOnly: true });
  for (const status of [undefined, 'completed', ['failed', 'failed']]) expect((await open(status)).props.failedOnly).toBe(false);
  expect((await open()).key).not.toBe(failed.key);
  vi.stubEnv(FLAG, '');
  expect((await open('failed')).props.failedOnly).toBe(false);
});
