// Backlog 180 on screen: the figures of a form's report, and what it says it does not know.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import en from '../../../messages/en.json';
import type { FormReport } from '@/lib/whatsapp/forms/report';
import { FormReportView } from './form-report';

const base: FormReport & { segments: boolean } = { sent: 8, delivered: 7, read: 5, completed: 2, failed: 0, statusUnknown: 0, people: 6, peopleCompleted: 2,
  medianSeconds: 192, screens: null, unlinked: 0, limited: false, segments: true };
const view = (over: Partial<typeof base> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><FormReportView report={{ ...base, ...over }} onMessage={() => {}} /></NextIntlClientProvider>)
  .split(/<[^>]+>/).filter(Boolean).join(' ').replaceAll('&#x27;', "'");

it('shows sent, delivered, read and completed with their share, the median and the people', () => {
  const out = view();
  for (const part of ['Sent 8', '100%', 'Completed 2', '25%', '3m 12s', '2 of 6 completed it',
    'not limited to this period', 'only if they got it after this report was turned on', 'Forms sent by sequences and automations never count', 'did not complete it']) expect(out).toContain(part);
  expect(out).toContain('but not whether the form was opened or on which screen someone stopped');
  expect(out).not.toMatch(/not delivered and|not counted|only the forms sent in chats/);
});

it('names the screens we know and says so for one we do not', () => {
  const out = view({ screens: [{ title: 'Contact', answered: 4 }, { title: 'Notes', answered: null }] });
  expect(out).toContain('1. Contact 4');
  expect(out).toContain('2. Notes not known');
});

it('says what is left out, and offers no message to a limited member', () => {
  const out = view({ failed: 1, statusUnknown: 2, unlinked: 3, limited: true, segments: false });
  for (const part of ['1 form was not delivered and is not in the figures', '2 forms have no chat message', '3 forms are not counted', 'only the forms sent in chats you have access to']) expect(out).toContain(part);
  expect(out).not.toContain('Message these people');
});

it('shows no rates and no time without a sent form', () => {
  const out = view({ sent: 0, delivered: 0, read: 0, completed: 0, people: 0, peopleCompleted: 0, medianSeconds: null });
  expect(out).toContain('No form sent in this period');
  expect(out).not.toContain('%');
});
