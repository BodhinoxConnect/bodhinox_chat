import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));

import en from '../../../messages/en.json';
import type { Conversation } from '@/types';
import { ConversationItem, rowName } from './conversation-list';

const conversation = {
  id: 'c1', contact_id: 'p1', status: 'open', unread_count: 0, last_message_text: 'Hello', last_message_at: '2026-01-01T12:00:00Z',
  contact: { id: 'p1', name: 'Asha\u202Egpj', phone: '+971500000000' },
} as unknown as Conversation;

function Row({ name = conversation.contact!.name }: { name?: string }) {
  return (
    <ConversationItem conversation={{ ...conversation, contact: { ...conversation.contact!, name } }} isActive={false} onSelect={() => {}} t={useTranslations('Inbox.conversationList')}
      tl={useTranslations('InboxLifecycle')} now={Date.parse('2026-01-01T12:05:00Z')} numbers={[]} igAccounts={[]} />
  );
}

it('a contact name cannot reverse the row around it', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}><Row /></NextIntlClientProvider>,
  );
  expect(html).toMatch(/<bdi[^>]*>Ashagpj<\/bdi>/);
  expect(html).not.toContain('\u202E');
});

it('the name in the row\'s selection label is cleaned too', () => {
  expect(rowName(conversation, (key) => key)).toBe('Ashagpj');
});

it('a name that starts with a direction character still gives a visible initial', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}>
      <Row name={'\u202EAsha Rao'} />
    </NextIntlClientProvider>,
  );
  expect(html).toContain('>AR<');
});
