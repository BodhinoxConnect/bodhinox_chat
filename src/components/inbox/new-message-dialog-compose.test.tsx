import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));

import { NewMessageSearchField } from './new-message-dialog';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const render = (props: { search: string; notice?: string }) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <NewMessageSearchField searching={false} onChange={() => {}} {...props} />
  </NextIntlClientProvider>);

describe('New message opened from an /inbox/open link (v2.1-k)', () => {
  it('shows the number in the search and the notice above it', () => {
    const html = render({ search: '919876543210', notice: messages.Inbox.newMessage.noChatYet });
    expect(html).toContain('value="919876543210"');
    expect(html.indexOf('No chat yet with this number.')).toBeLessThan(html.indexOf('<input'));
  });
  it('shows no notice without one', () => {
    expect(render({ search: '' })).not.toContain('No chat yet');
  });
  it('the dialog starts its search from initialSearch', () => {
    const source = readFileSync('src/components/inbox/new-message-dialog.tsx', 'utf8');
    expect(source).toContain('useState(initialSearch ?? "")');
    expect(source).toMatch(/if \(open && initialSearch\) setSearch\(initialSearch\)/);
  });
});
