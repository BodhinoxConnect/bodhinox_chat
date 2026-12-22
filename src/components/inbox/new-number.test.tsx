import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import { afterFailedTry, loadNewNumberAvailable, newNumberTerm, newNumberToOffer, NewNumberRow, requestNewNumberContact, sendFirstTemplate } from './new-number';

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
    expect(await requestNewNumberContact(send, '919876543210')).toEqual({ contactId: 'c1', created: true, phone: '919876543210' });
    expect(send.mock.calls[0][0]).toBe('/api/inbox/new-number');
    expect(JSON.parse(String(send.mock.calls[0][1].body))).toEqual({ phone: '+919876543210' });
    expect(await requestNewNumberContact(async () => json({ error: 'This number is blocked.' }, 409), '919876543210')).toEqual({ error: 'This number is blocked.' });
    expect(await requestNewNumberContact(async () => new Response('x', { status: 502 }), '919876543210')).toEqual({ error: 'HTTP 502' });
  });
  const noChat = async () => null;
  const NEW = { digits: '919876543210' };
  /** The two endpoints: the contact step answers `contact`, /send answers `sent` (or throws it). */
  const server = (contact: Response, sent: () => Response) => vi.fn<Send>(async (url) => (url === '/api/inbox/new-number' ? contact : sent()));
  const urls = (send: ReturnType<typeof server>) => send.mock.calls.map(([url]) => url);

  it('saves the contact first, then sends a template to it', async () => {
    const send = server(json({ contact_id: 'c1', created: true }), () => json({ ok: true }));
    const findChat = vi.fn(noChat);
    expect(await sendFirstTemplate(send, NEW, { template_name: 'hello' }, findChat)).toEqual({ contactId: 'c1' });
    expect(urls(send)).toEqual(['/api/inbox/new-number', '/api/whatsapp/send']);
    expect(JSON.parse(String(send.mock.calls[1][1].body))).toEqual({ contact_id: 'c1', message_type: 'template', template_name: 'hello' });
    expect(findChat).not.toHaveBeenCalled();
  });
  it.each([403, 409])('sends nothing when saving is refused with %i', async (status) => {
    const send = vi.fn(async () => json({ error: 'No' }, status));
    expect(await sendFirstTemplate(send, NEW, {}, noChat)).toEqual({ error: 'No' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('sends to a saved contact without the extra request, and reports a failed send', async () => {
    const send = vi.fn<Send>(async () => json({ error: 'Template paused' }, 400));
    expect(await sendFirstTemplate(send, { contactId: 'c2' }, {}, noChat)).toEqual({ error: 'Template paused' });
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/whatsapp/send']);
  });

  it('a number saved meanwhile that has a chat: gives back the chat and sends nothing', async () => {
    const send = server(json({ contact_id: 'c1', created: false, phone: '919876543210' }), () => json({ ok: true }));
    expect(await sendFirstTemplate(send, NEW, {}, async (id) => ({ of: id }))).toEqual({ chat: { of: 'c1' } });
    expect(urls(send)).toEqual(['/api/inbox/new-number']);
  });
  it('a number saved meanwhile whose chat cannot be looked up sends nothing', async () => {
    const send = server(json({ contact_id: 'c1', created: false, phone: '919876543210' }), () => json({ ok: true }));
    await expect(sendFirstTemplate(send, NEW, {}, async () => { throw new Error('lookup'); })).rejects.toThrow('lookup');
    expect(urls(send)).toEqual(['/api/inbox/new-number']);
  });
  it('a number saved without a chat gets the template', async () => {
    const send = server(json({ contact_id: 'c1', created: false, phone: '919876543210' }), () => json({ ok: true }));
    expect(await sendFirstTemplate(send, NEW, {}, noChat)).toEqual({ contactId: 'c1' });
  });
  it('a number saved with a trunk zero is shown instead of messaged under the typed one', async () => {
    const send = server(json({ contact_id: 'c1', created: false, phone: '370063949836' }), () => json({ ok: true }));
    expect(await sendFirstTemplate(send, { digits: '37063949836' }, {}, noChat)).toEqual({ savedAs: '370063949836', contactId: 'c1' });
    expect(urls(send)).toEqual(['/api/inbox/new-number']);
  });

  it('a saved contact keeps the server’s own words when the template may have been sent', async () => {
    const send = vi.fn(async () => json({ error: 'It may have been sent.', code: 'send_uncertain' }, 409));
    expect(await sendFirstTemplate(send, { contactId: 'c1' }, {}, noChat)).toEqual({ error: 'It may have been sent.', uncertain: true });
  });

  const offline = () => { throw new Error('offline'); };
  it.each<[string, () => Response, boolean]>([
    ['409 send_uncertain', () => json({ error: 'x', code: 'send_uncertain' }, 409), true],
    ['a request that fails', offline, true],
    ['a server error', () => new Response('x', { status: 502 }), true],
    ["Meta's lost answer", () => json({ error: 'x', code: 'meta_error' }, 502), true],
    ["Meta's refusal", () => json({ error: 'x', code: 'meta_error', meta_code: 132001 }, 502), false],
    ['our refusal', () => json({ error: 'x', code: 'workspace_manual_blocked' }, 403), false],
  ])('after %s the next Start opens the chat, with no second send', async (_name, answer, unclear) => {
    const send = server(json({ contact_id: 'c1', created: true }), answer);
    const first = await sendFirstTemplate(send, NEW, {}, noChat);
    if (!('error' in first) || !first.attempt) throw new Error('expected a failed try');
    expect(first.attempt).toEqual({ digits: NEW.digits, contactId: 'c1', unclear });
    expect(await afterFailedTry(first.attempt, async (id) => ({ of: id }))).toEqual({ chat: { of: 'c1' } });
    // No chat to show: a clear refusal may choose a template again, an unclear one may not.
    expect(await afterFailedTry(first.attempt, noChat)).toBe(unclear ? 'unclear' : 'template');
    expect(urls(send).filter((url) => url === '/api/whatsapp/send')).toHaveLength(1);
  });
});
