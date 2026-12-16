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

import { AutomationSettingsCard, AutomationSettingsList, saveIgnoreReplies, toggleIgnoreReplies } from './automation-settings-card';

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
