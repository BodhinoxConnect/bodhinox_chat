import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { composeTarget, OpenByPhoneFailed, rememberComposeDigits, requestOpenPath } from './open-by-phone';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('/inbox/open in the browser (v2.1-k)', () => {
  it('asks with POST, the number in the body only, and follows the answer', async () => {
    const send = vi.fn().mockResolvedValue(json(200, { path: '/whatsapp/inbox?c=1' }));
    expect(await requestOpenPath(send, '+91 98765 43210')).toBe('/whatsapp/inbox?c=1');
    expect(send).toHaveBeenCalledWith('/api/inbox/open', expect.objectContaining({ method: 'POST', body: JSON.stringify({ phone: '+91 98765 43210' }) }));
  });
  it('follows nothing but an in-app path', async () => {
    for (const reply of [json(401, { error: 'x' }), json(200, { path: '//evil.test' }), json(200, { path: 'https://evil.test' }), json(200, {}), new Response('oops')])
      expect(await requestOpenPath(async () => reply, '1')).toBeNull();
  });
  it('the failure state links to the inbox', () => {
    const html = renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><OpenByPhoneFailed /></NextIntlClientProvider>);
    expect(html).toContain('href="/inbox"');
    expect(html).toContain('This chat could not be opened.');
  });
  it('?compose=1 gives the remembered digits once and a URL without it; the digits never sit in a URL', () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
    rememberComposeDigits('/inbox?compose=1', '+91 98765 43210', store);
    expect(composeTarget(new URLSearchParams('compose=1&filter=open'), '/whatsapp/inbox', store)).toEqual({ digits: '919876543210', path: '/whatsapp/inbox?filter=open' });
    expect(composeTarget(new URLSearchParams('compose=1'), '/inbox', store)).toEqual({ digits: null, path: '/inbox' });
    // Only for the compose answer, and only an E.164-like number.
    rememberComposeDigits('/whatsapp/inbox?c=x', '919876543210', store);
    rememberComposeDigits('/inbox?compose=1', '0123456789', store);
    expect(data.size).toBe(0);
    // A number in the URL is ignored.
    data.set('bodhinox.inbox.compose', '919876543210');
    expect(composeTarget(new URLSearchParams('compose=919876543210'), '/inbox', store).digits).toBeNull();
    expect(composeTarget(new URLSearchParams('compose=1'), '/inbox', null)).toEqual({ digits: null, path: '/inbox' });
  });
});
