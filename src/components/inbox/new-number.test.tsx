import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import { loadNewNumberAvailable, newNumberTerm, newNumberToOffer, NewNumberRow, requestNewNumberContact, sendFirstTemplate } from './new-number';

type Send = (url: string, init: RequestInit) => Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('the typed number (ie-c)', () => {
  it('needs + and a country code, unless it is the number an /inbox/open link carried', () => {
    expect(newNumberTerm(' +91 98765-43210 ', null)).toBe('919876543210');
    expect(newNumberTerm('9876543210', null)).toBeNull();
    expect(newNumberTerm('919876543210', '919876543210')).toBe('919876543210');
    expect(newNumberTerm('919876543210', '919876543211')).toBeNull();
    for (const raw of ['', '+1234567', '+0919876543210', '+91 Asha', 'Asha']) expect(newNumberTerm(raw, null), raw).toBeNull();
  });
  it('is not offered when a listed contact has it', () => {
    expect(newNumberToOffer('+919876543210', null, [{ phone: '+91 98765 43210' }])).toBeNull();
    expect(newNumberToOffer('+919876543210', null, [{ phone: '919876543211' }, { phone: null }])).toBe('919876543210');
  });
  it('shows the number and says a template starts the chat', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en as never} timeZone="UTC">
        <NewNumberRow digits="919876543210" selected onSelect={() => {}} onStart={() => {}} />
      </NextIntlClientProvider>);
    expect(html).toContain('Message +919876543210');
    expect(html).toContain('approved template');
    expect(html).toContain('aria-selected="true"');
  });
});

describe('the requests (ie-c)', () => {
  it('is available only when the server says exactly so', async () => {
    expect(await loadNewNumberAvailable(async () => json({ available: true }))).toBe(true);
    expect(await loadNewNumberAvailable(async () => json({ available: false }))).toBe(false);
    expect(await loadNewNumberAvailable(async () => json({ available: true }, 500))).toBe(false);
    expect(await loadNewNumberAvailable(async () => { throw new Error('offline'); })).toBe(false);
  });
  it('posts the number in the body with +, and gives back the server text on a refusal', async () => {
    const send = vi.fn<Send>(async () => json({ contact_id: 'c1', created: true }));
    expect(await requestNewNumberContact(send, '919876543210')).toEqual({ contactId: 'c1' });
    expect(send.mock.calls[0][0]).toBe('/api/inbox/new-number');
    expect(JSON.parse(String(send.mock.calls[0][1].body))).toEqual({ phone: '+919876543210' });
    expect(await requestNewNumberContact(async () => json({ error: 'This number is blocked.' }, 409), '919876543210')).toEqual({ error: 'This number is blocked.' });
    expect(await requestNewNumberContact(async () => new Response('x', { status: 502 }), '919876543210')).toEqual({ error: 'HTTP 502' });
  });
  it('saves the contact first, then sends a template to it', async () => {
    const send = vi.fn<Send>(async (url) => (url === '/api/inbox/new-number' ? json({ contact_id: 'c1' }) : json({ ok: true })));
    expect(await sendFirstTemplate(send, { digits: '919876543210' }, { template_name: 'hello' })).toEqual({ contactId: 'c1' });
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/inbox/new-number', '/api/whatsapp/send']);
    expect(JSON.parse(String(send.mock.calls[1][1].body))).toEqual({ contact_id: 'c1', message_type: 'template', template_name: 'hello' });
  });
  it.each([403, 409])('sends nothing when saving is refused with %i', async (status) => {
    const send = vi.fn(async () => json({ error: 'No' }, status));
    expect(await sendFirstTemplate(send, { digits: '919876543210' }, {})).toEqual({ error: 'No' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('sends to a saved contact without the extra request, and reports a failed send', async () => {
    const send = vi.fn<Send>(async () => json({ error: 'Template paused' }, 400));
    expect(await sendFirstTemplate(send, { contactId: 'c2' }, {})).toEqual({ error: 'Template paused' });
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/whatsapp/send']);
  });
});
