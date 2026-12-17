import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import type { Message } from '@/types';
import { claimSendAgain } from '@/lib/inbox/message-failure';
import { newTempMessageId } from '@/lib/inbox/optimistic-messages';
import en from '../../../messages/en.json';
import { MessageBubble } from './message-bubble';
import { MessageFailure } from './message-failure';

const base: Message = {
  id: 'm', conversation_id: 'c', sender_type: 'agent', content_type: 'text', content_text: 'Hi', status: 'failed',
  created_at: '2026-01-01T12:00:00Z',
};
const inProvider = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const render = (patch: Partial<Message>, channel: 'whatsapp' | 'instagram' = 'whatsapp') =>
  inProvider(<MessageFailure message={{ ...base, ...patch }} channel={channel} onSendTemplate={vi.fn()} onRetry={vi.fn()} />);

it('shows the plain reason, advice and Send a template, with Meta text only under Details', () => {
  const html = render({ error_code: 131047, error_title: 'Re-engagement message', error_details: 'More than 24 hours' });
  expect(html).toContain('Not delivered: 24-hour reply window closed');
  expect(html).toContain('Send an approved template');
  expect(html).toMatch(/<button[^>]*>Send a template<\/button>/);
  expect(html).not.toContain('Send again');
  const [plain, details] = html.split('<details');
  expect(plain).not.toContain('Re-engagement');
  expect(details).toContain('Meta code 131047');
  expect(details).toContain('Re-engagement message — More than 24 hours');
});

it('opens Meta billing from the fixed link in a new tab', () => {
  expect(render({ error_code: 131042 })).toMatch(
    /<a href="https:\/\/business\.facebook\.com\/latest\/billing_hub\/" target="_blank" rel="noopener noreferrer"/);
});

it('offers Send again for a definite refusal, and shows it used once it was pressed', () => {
  const html = render({ id: 'again', error_code: 130429 });
  expect(html).toMatch(/<button[^>]*>Send again<\/button>/);
  claimSendAgain('again');
  const used = render({ id: 'again', error_code: 130429 });
  expect(used).toMatch(/<button[^>]*disabled=""[^>]*>Sent again<\/button>/);
  expect(used).not.toContain('>Send again<');
});

it('does not offer Send again when the chat already holds a newer copy', () => {
  const bubble = (resent: boolean) => inProvider(
    <MessageBubble message={{ ...base, id: 'resent', error_code: 130429 }} channel="whatsapp" onRetry={vi.fn()} resent={resent} />);
  expect(bubble(false)).toContain('>Send again<');
  expect(bubble(true)).toMatch(/<button[^>]*disabled=""[^>]*>Sent again<\/button>/);
  expect(bubble(true)).not.toContain('>Send again<');
});

it('never offers Send again, nor says "Not delivered", when the message may have gone out', () => {
  for (const failure_reason of ['connection_lost', 'outcome_unclear'] as const) {
    const html = render({ failure_reason });
    expect(html).toContain(`data-failure-reason="${failure_reason}"`);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('Not delivered');
  }
  expect(render({ failure_reason: 'outcome_unclear' })).toContain('may have been sent');
  expect(render({ status: 'unknown', error_code: 130429 })).toBe('');
});

it('hides the advice without a code, and renders nothing for a delivered message', () => {
  const html = render({});
  expect(html).toContain('Not delivered: No reason recorded');
  expect(html).not.toContain('Open the chat');
  expect(html).not.toContain('<button');
  expect(html).not.toContain('<details');
  expect(render({ status: 'delivered' })).toBe('');
  expect(render({ error_code: 130429 }, 'instagram')).not.toContain('<button');
});

it("shows the route's own words on a send refused just now without a catalogue reason", () => {
  const html = render({ id: newTempMessageId(), error_title: 'Too many requests' });
  expect(html).toContain('Not delivered: Too many requests');
  expect(html).not.toContain('No reason recorded');
  expect(html).not.toContain('<details');
});

it('both bubble layouts show the reason for our failed message only, and keep the uncertain line', () => {
  for (const channel of ['whatsapp', 'instagram'] as const) {
    const bubble = (patch: Partial<Message>) => inProvider(<MessageBubble message={{ ...base, ...patch }} channel={channel} />);
    expect(bubble({ error_code: 131047 })).toContain('data-failure-reason=');
    expect(bubble({ sender_type: 'customer' })).not.toContain('data-failure-reason');
    const unknown = bubble({ status: 'unknown' });
    expect(unknown).toContain('data-delivery-uncertain');
    expect(unknown).not.toContain('data-failure-reason');
  }
});
