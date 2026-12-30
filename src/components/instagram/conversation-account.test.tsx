import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { ConversationAccountBadge, conversationAccountLabel, effectiveAccountFilter, inboxFilterAccounts, InstagramAccountFilter, NO_ACCOUNT } from './conversation-account';
import type { InstagramAccountOption } from './use-instagram-accounts';

const messages = {
  Instagram: { accountPicker: { noAccount: 'No account', onAccount: 'On {name}', disconnectedSuffix: '{name} (disconnected)' } },
};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>{node}</NextIntlClientProvider>);
const account = (id: string, username: string, status = 'connected'): InstagramAccountOption =>
  ({ id, username, status, label: `@${username}` });
const shop = account('a1', 'shop');
const studio = account('a2', 'studio');
const chat = { channel: 'instagram', instagram_account_id: 'a2' };

describe('ConversationAccountBadge', () => {
  it('shows nothing with no account or one account', () => {
    expect(render(<ConversationAccountBadge conversation={chat} accounts={[]} />)).toBe('');
    expect(render(<ConversationAccountBadge conversation={chat} accounts={[studio]} />)).toBe('');
  });

  it('names the account with two or more, and "No account" when it has none', () => {
    const html = render(<ConversationAccountBadge conversation={chat} accounts={[shop, studio]} />);
    expect(html).toContain('@studio');
    expect(html).toContain('title="On @studio"');
    expect(render(<ConversationAccountBadge conversation={{ channel: 'instagram', instagram_account_id: null }} accounts={[shop, studio]} />))
      .toContain('No account');
  });

  it('never marks a WhatsApp conversation', () => {
    expect(conversationAccountLabel({ channel: 'whatsapp' }, [shop, studio], 'No account')).toBeNull();
    expect(render(<ConversationAccountBadge conversation={{ channel: 'whatsapp' }} accounts={[shop, studio]} />)).toBe('');
  });
});

describe('inboxFilterAccounts', () => {
  it('offers a disconnected account only while listed chats are on it, or it is the current filter', () => {
    const gone = account('a3', 'old', 'disconnected');
    const quiet = account('a4', 'quiet', 'disconnected');
    const accounts = [shop, gone, quiet];
    expect(inboxFilterAccounts(accounts, [], null)).toEqual([shop]);
    expect(inboxFilterAccounts(accounts, [{ instagram_account_id: 'a3' }], null)).toEqual([shop, gone]);
    expect(inboxFilterAccounts(accounts, [], 'a4')).toEqual([shop, quiet]);
    expect(NO_ACCOUNT).toBe('none');
  });
});

describe('page account filter (Home, Insights, Default reply)', () => {
  it('applies a choice only with two or more accounts and while the choice is one of them', () => {
    expect(effectiveAccountFilter([], 'a1')).toBeNull();
    expect(effectiveAccountFilter([shop], 'a1')).toBeNull();
    expect(effectiveAccountFilter([shop, studio], 'a2')).toBe('a2');
    expect(effectiveAccountFilter([shop, studio], 'gone')).toBeNull();
    expect(effectiveAccountFilter([shop, studio], null)).toBeNull();
  });

  it('renders nothing with zero or one account', () => {
    expect(render(<InstagramAccountFilter accounts={[]} value={null} onChange={() => {}} />)).toBe('');
    expect(render(<InstagramAccountFilter accounts={[shop]} value={null} onChange={() => {}} />)).toBe('');
  });

  it('offers the accounts the member may use', () => {
    const not = { accessible: false as const };
    expect(render(<InstagramAccountFilter accounts={[{ ...shop, ...not }, studio]} value={null} onChange={() => {}} />)).not.toBe('');
    expect(render(<InstagramAccountFilter accounts={[{ ...shop, ...not }, { ...studio, ...not }]} value={null} onChange={() => {}} />)).toBe('');
  });
});
