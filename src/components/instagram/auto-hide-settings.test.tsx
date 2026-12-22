// igp-e: the "Hide comments automatically" section. Static rendering of the form, and the steps behind Save.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));

import { autoHideChanges, autoHideDraft, AutoHideList, AutoHideSettings, saveAutoHide, wordsFromText } from './auto-hide-settings';

const saved = { links: true, words: ['spam', 'bad word'], aiSpam: false, hiddenLastDay: 2, hourlyLimit: 200, hiddenLastHour: 3 };
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const list = (over: Partial<React.ComponentProps<typeof AutoHideList>> = {}) => render(
  <AutoHideList accountId="acc-1" draft={autoHideDraft(saved)} hiddenLastDay={2} hiddenLastHour={3} wordsInvalid={false} limitInvalid={false} canEdit saving={false} changed onChange={() => {}} onSave={() => {}} {...over} />);

beforeEach(() => { authFetch.mockReset(); });

it('reads one word or phrase per line', () => {
  expect(wordsFromText(' spam \r\n\n bad word\n')).toEqual(['spam', 'bad word']);
});

it('sends only what changed, with the words as they are stored', () => {
  const draft = autoHideDraft(saved);
  expect(autoHideChanges(saved, draft)).toEqual({});
  expect(autoHideChanges(saved, { ...draft, words: 'SPAM\nspam\nBad  word' })).toEqual({});
  expect(autoHideChanges(saved, { ...draft, words: 'Scam' })).toEqual({ auto_hide_words: ['scam'] });
  expect(autoHideChanges(saved, { ...draft, links: false, words: '', aiSpam: true })).toEqual({ auto_hide_links: false, auto_hide_words: [], auto_hide_ai_spam: true });
});

it('refuses a word that is too short or too long, and too many words', () => {
  for (const words of ['a', 'x'.repeat(41), Array.from({ length: 101 }, (_, i) => `word${i}`).join('\n')])
    expect(autoHideChanges(saved, { ...autoHideDraft(saved), words })).toBeNull();
  expect(list({ wordsInvalid: true }).match(/role="alert"/g)).toHaveLength(1);
  expect(list({ wordsInvalid: true })).toContain('Use 2 to 40 characters per line, and at most 100 lines.');
  expect(list()).not.toContain('role="alert"');
});

it('sends a changed hourly limit and refuses one that is not a whole number from 1 to 1000', () => {
  const draft = autoHideDraft(saved);
  expect(draft.hourlyLimit).toBe('200');
  expect(autoHideChanges(saved, { ...draft, hourlyLimit: ' 50 ' })).toEqual({ auto_hide_hourly_limit: 50 });
  for (const hourlyLimit of ['', 'abc', '0', '1001', '1.5', '-1', '1e2']) expect(autoHideChanges(saved, { ...draft, hourlyLimit })).toBeNull();
  const invalid = list({ limitInvalid: true });
  expect(invalid.match(/role="alert"/g)).toHaveLength(1);
  expect(invalid).toContain('Enter a whole number from 1 to 1000.');
});

it('shows the stored rules and the count; a member sees them read-only', () => {
  const html = render(<AutoHideSettings accountId="acc-1" autoHide={saved} canEdit onSaved={() => {}} />);
  expect(html).toContain('spam\nbad word');
  expect(html).toContain('2 comments hidden automatically in the last 24 hours');
  expect(html).toMatch(/<input[^>]*id="auto-hide-limit-acc-1"[^>]*value="200"/);
  expect(html).toContain('3 hidden in the last hour');
  expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  expect(html).toContain('Save hiding rules');
  const member = list({ canEdit: false });
  expect(member).not.toContain('Save hiding rules');
  expect(member).toMatch(/<textarea[^>]*disabled=""/);
  expect(member.match(/<input[^>]*id="auto-hide-limit-acc-1"[^>]*>/)?.[0]).toContain('disabled=""');
  const switches = member.match(/<[a-z]+[^>]*role="switch"[^>]*>/g)!;
  expect(switches).toHaveLength(2);
  expect(switches.every((tag) => tag.includes('data-disabled'))).toBe(true);
});

it('saves with PATCH and answers null when it was refused or the network failed', async () => {
  authFetch.mockResolvedValueOnce(Response.json({ settings: { instagramAccountId: 'acc-1', autoHide: saved } }));
  expect(await saveAutoHide('acc-1', { auto_hide_links: true })).toEqual(saved);
  const [url, init] = authFetch.mock.calls[0] as [string, RequestInit];
  expect([url, init.method, JSON.parse(String(init.body))]).toEqual(['/api/instagram/accounts/acc-1/settings', 'PATCH', { auto_hide_links: true }]);
  authFetch.mockResolvedValueOnce(Response.json({ error: 'forbidden' }, { status: 403 }));
  expect(await saveAutoHide('acc-1', {})).toBeNull();
  authFetch.mockRejectedValueOnce(new Error('offline'));
  expect(await saveAutoHide('acc-1', {})).toBeNull();
});
