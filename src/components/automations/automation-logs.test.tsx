// The failure summary's links (v1.3-d): logs and runs opened on the failed ones only.
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import InstagramLogsPage from '@/app/(dashboard)/instagram/automations/[id]/logs/page';
import WhatsAppLogsPage from '@/app/(dashboard)/whatsapp/automations/[id]/logs/page';
import { runStatusFromParam } from '@/app/(dashboard)/flows/[id]/runs/run-shared';
import { runLogQuery } from './automation-logs';

it.each([[WhatsAppLogsPage, 'whatsapp'], [InstagramLogsPage, 'instagram']])('reads ?status=failed on the %s log page', async (Page, channel) => {
  const props = async (status?: string | string[]) =>
    (await Page({ params: Promise.resolve({ id: 'r1' }), searchParams: Promise.resolve({ status }) })).props;
  expect(await props('failed')).toEqual({ id: 'r1', channel, failedOnly: true });
  for (const status of [undefined, 'success', ['failed', 'failed']]) expect((await props(status)).failedOnly).toBe(false);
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

it('starts the flow runs filter from a known status only', () => {
  expect(runStatusFromParam('failed')).toBe('failed');
  for (const value of [null, '', 'nope']) expect(runStatusFromParam(value)).toBe('');
});
