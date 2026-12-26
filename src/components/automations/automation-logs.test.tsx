// The failure summary's links (v1.3-d): logs and runs opened on the failed ones only.
import { readFileSync } from 'node:fs';
import { createTranslator } from 'next-intl';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import InstagramLogsPage from '@/app/(dashboard)/instagram/automations/[id]/logs/page';
import WhatsAppLogsPage from '@/app/(dashboard)/whatsapp/automations/[id]/logs/page';
import FlowRunsPage from '@/app/(dashboard)/flows/[id]/runs/page';
import { runDetail, runLogQuery } from './automation-logs';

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

it('shows stored run details in words, old runs included', () => {
  const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
  const translator = (namespace: string) => createTranslator({ locale: 'en', messages, namespace: namespace as never }) as unknown as Parameters<typeof runDetail>[1];
  const words = (stored: string) => runDetail(stored, translator('Automations.logs'), translator('Automations.builder.steps'));
  const id = '1a2b3c4d-0000-4000-8000-000000000001';
  for (const [stored, shown] of [
    ['window_closed', 'The 24-hour reply window had closed'],
    ['contact_opted_out', 'The contact opted out'],
    ['template skipped: contact is blocked', 'Not sent: the contact is blocked or opted out'],
    ['template skipped: contact opted out', 'Not sent: the contact is blocked or opted out'],
    ['template skipped: weekly marketing limit', 'Not sent: this person already received the weekly number of marketing messages you allow'],
    ['template skipped: a new reason', 'template skipped: a new reason'],
    ['branch=no', 'Condition not met'],
    ['waiting 5 minutes', 'Waiting 5 min'],
    ['interactive sent via Meta (wamid.X=); waiting for reply', 'Sent · Waiting for a reply'],
    [`tag ${id} added and tag_added dispatched`, 'Tag added'],
    [`flow ${id} started`, 'Flow started'],
    [`flow ${id} unavailable`, 'The flow could not start'],
    [`assigned to ${id}`, 'Assigned'],
    ['webhook 204', 'Webhook sent (HTTP 204)'],
    ['send_message needs a contact', 'Send message needs a contact'],
    ['add_tag necesita contacto + tag_id', 'Add tag needs a contact and a tag'],
    ['send_webhook: destination not allowed', 'Send webhook: destination not allowed'],
    ['some_new_code', 'This step could not be completed'],
    ['(#131047) Re-engagement message', '(#131047) Re-engagement message'],
  ]) expect(words(stored)).toBe(shown);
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
