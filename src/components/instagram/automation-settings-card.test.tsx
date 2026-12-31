// igp-a: the account's automation settings card. Static rendering of the list, and the save step behind the switch.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const authFetch = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch }));
vi.mock('sonner', () => ({ toast }));

import {
  AutomationSettingsCard, AutomationSettingsList, limitChanges, limitDraft, MinWordings, saveIgnoreReplies, saveLimits, SendingLimitsList, toggleIgnoreReplies,
} from './automation-settings-card';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const list = (ignoreThreadReplies: boolean, disabled: boolean) =>
  render(<AutomationSettingsList accountId="acc-1" settings={{ ignoreThreadReplies }} disabled={disabled} onToggle={() => {}} />);
const switchTag = (html: string) => /<[a-z]+[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? '';

beforeEach(() => { authFetch.mockReset(); toast.success.mockReset(); toast.error.mockReset(); });

it('shows the loaded state, its label and its help', () => {
  expect(list(true, false)).toContain('Ignore replies under comments');
  expect(list(true, false)).toContain('Comments you write yourself are always ignored.');
  expect(switchTag(list(true, false))).toContain('aria-checked="true"');
  expect(switchTag(list(false, false))).toContain('aria-checked="false"');
});

it('is read-only when disabled (a member, or while saving)', () => {
  expect(switchTag(list(true, true))).toContain('data-disabled');
  expect(switchTag(list(true, false))).not.toContain('data-disabled');
});

it('shows a loading state first', () => {
  const html = render(<AutomationSettingsCard accountId="acc-1" canEdit />);
  expect(html).toContain('data-support-area="instagram.comments.settings"');
  expect(switchTag(html)).toBe('');
});

it('shows the new value at once and saves it with PATCH', async () => {
  authFetch.mockResolvedValue(Response.json({ settings: { instagramAccountId: 'acc-1', ignoreThreadReplies: false } }));
  const show = vi.fn();
  const saving = saveIgnoreReplies('acc-1', false, show);
  expect(show).toHaveBeenCalledWith({ ignoreThreadReplies: false });
  expect(await saving).toBe(true);
  const [url, init] = authFetch.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('/api/instagram/accounts/acc-1/settings');
  expect(init.method).toBe('PATCH');
  expect(JSON.parse(String(init.body))).toEqual({ ignore_thread_replies: false });
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ ignoreThreadReplies: false }));
});

it('puts the old value back when the save is refused or the network fails', async () => {
  for (const answer of [async () => Response.json({ error: 'forbidden' }, { status: 403 }), async () => { throw new Error('offline'); }]) {
    authFetch.mockImplementation(answer);
    const show = vi.fn();
    expect(await saveIgnoreReplies('acc-1', false, show)).toBe(false);
    expect(show.mock.calls.map(([value]) => value.ignoreThreadReplies)).toEqual([false, true]);
  }
});

it('says how the save went and always enables the switch again', async () => {
  const flip = async () => {
    const setSaving = vi.fn();
    await toggleIgnoreReplies('acc-1', false, { show: vi.fn(), setSaving, savedText: 'Saved', failedText: 'Not saved' });
    expect(setSaving.mock.calls).toEqual([[true], [false]]);
  };
  authFetch.mockRejectedValue(new Error('offline'));
  await flip();
  expect(toast.error).toHaveBeenCalledWith('Not saved');
  expect(toast.success).not.toHaveBeenCalled();
  toast.error.mockReset();
  authFetch.mockResolvedValue(Response.json({ settings: { ignoreThreadReplies: false } }));
  await flip();
  expect(toast.success).toHaveBeenCalledWith('Saved');
  expect(toast.error).not.toHaveBeenCalled();
});

const LIMITS = { dmHourlyLimit: 5, publicReplyHourlyLimit: null, publicReplyPostLimit: 10, publicReplyEveryN: null };
const limitsList = (over: Partial<React.ComponentProps<typeof SendingLimitsList>> = {}) => render(
  <SendingLimitsList accountId="acc-1" draft={limitDraft(LIMITS)} usage={{ dmsLastHour: 3, publicRepliesLastHour: 1 }} invalid={[]} canEdit saving={false} changed
    onChange={() => {}} onSave={() => {}} {...over} />);

it('shows the four limits with the last hour’s counts, and an out-of-range message', () => {
  const html = limitsList();
  for (const text of ['Sending limits', 'Comment DMs per hour', 'Public replies per hour', 'Public replies per post', '3 sent in the last hour', '1 sent in the last hour', 'Save limits'])
    expect(html).toContain(text);
  expect(html.match(/<input[^>]*>/g)?.map((tag) => /value="(\d*)"/.exec(tag)?.[1])).toEqual(['5', '', '10', '']);
  expect(html).not.toContain('role="alert"');
  expect(limitsList({ invalid: ['dmHourlyLimit'] })).toContain('Enter a whole number from 1 to 700');
});

it('is read-only for a member: fields disabled, no Save button', () => {
  const html = limitsList({ canEdit: false });
  expect(html.match(/<input[^>]*>/g)?.every((tag) => /\sdisabled=/.test(tag))).toBe(true);
  expect(html).not.toContain('Save limits');
});

it('sends only the changed limits, null for an emptied field, and nothing out of range', () => {
  const draft = limitDraft(LIMITS);
  expect(limitChanges(LIMITS, draft)).toEqual({ body: {}, invalid: [] });
  expect(limitChanges(LIMITS, { ...draft, dmHourlyLimit: ' ', publicReplyEveryN: '3' })).toEqual({ body: { dm_hourly_limit: null, public_reply_every_n: 3 }, invalid: [] });
  for (const bad of ['0', '701', '1.5', '-1', 'abc', '1e2']) expect(limitChanges(LIMITS, { ...draft, dmHourlyLimit: bad }).invalid).toEqual(['dmHourlyLimit']);
});

it('saves limits with PATCH and reports a refusal or a lost connection', async () => {
  authFetch.mockResolvedValueOnce(Response.json({ settings: { ownerLimits: LIMITS } }));
  expect(await saveLimits('acc-1', { dm_hourly_limit: 5 })).toEqual({ ownerLimits: LIMITS });
  const [url, init] = authFetch.mock.calls[0] as [string, RequestInit];
  expect([url, init.method, JSON.parse(String(init.body))]).toEqual(['/api/instagram/accounts/acc-1/settings', 'PATCH', { dm_hourly_limit: 5 }]);
  authFetch.mockResolvedValueOnce(Response.json({ error: 'forbidden' }, { status: 403 }));
  expect(await saveLimits('acc-1', { dm_hourly_limit: 5 })).toBeNull();
  authFetch.mockRejectedValueOnce(new Error('offline'));
  expect(await saveLimits('acc-1', { dm_hourly_limit: 5 })).toBeNull();
});

it('shows the fewest public reply wordings with its rule, read-only for members (v3.3-a)', () => {
  const html = (canEdit: boolean) => render(<MinWordings accountId="acc-1" value={2} canEdit={canEdit} onSaved={() => {}} />);
  expect(html(true)).toContain('Fewest public reply wordings');
  expect(html(true)).toContain('1 means no rule. Automations that are live keep running.');
  const trigger = (markup: string) => /<button[^>]*id="min-wordings-acc-1"[^>]*>/.exec(markup)?.[0] ?? '';
  expect(trigger(html(true))).toContain('aria-describedby="min-wordings-acc-1-help"');
  expect(trigger(html(true))).not.toContain('data-disabled');
  expect(trigger(html(false))).toContain('data-disabled');
});
