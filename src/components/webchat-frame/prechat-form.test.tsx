// v1.2-w5: the pre-chat form, starters, files and the attach button in the chat frame (static markup;
// the decisions and the request body are pure functions in prechat-view.ts).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { DEFAULT_APPEARANCE, publicAppearance } from '@/lib/webchat/appearance';
import { offForm, publicPrechat, type PublicPrechat } from '@/lib/webchat/prechat';
import type { ChatItem } from './chat-state';
import { PrechatForm } from './prechat-form';
import { detailsBody, detailsErrors, prechatView } from './prechat-view';
import { ChatView, WebchatFrame } from './webchat-frame';

const t = en.WebchatWidget;
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);
const OFF = publicPrechat(offForm());
const form = (over: Partial<PublicPrechat> = {}): PublicPrechat => ({
  mode: 'before', fields: { name: 'required', email: 'optional', phone: 'optional' },
  questions: [{ id: 'q1', label: 'Which <b>product</b>?', required: true }],
  consent: { enabled: true, text: 'I agree <script>', policy_url: 'https://example.com/privacy', version: 'v1' },
  whatsapp_opt_in: { enabled: true, text: 'Send me offers' }, starters: ['Where is my order?', 'Prices?'], ...over,
});
const tag = (html: string, id: string) => html.match(new RegExp(`<input[^>]*id="webchat-details-${id}"[^>]*>`))?.[0] ?? '';

describe('prechatView', () => {
  const view = (over: Partial<Parameters<typeof prechatView>[0]>) =>
    prechatView({ prechat: form(), hasChat: false, done: false, dismissed: false, sentNow: false, items: 0, ...over });

  it('before: the form replaces the chat until it is sent, waits for the session, and never blocks a chat that exists', () => {
    expect(view({})).toEqual({ gate: 'form', card: false, starters: false });
    expect(view({ hasChat: null }).gate).toBe('wait');
    expect(view({ hasChat: true }).gate).toBeNull();
    expect(view({ done: true })).toEqual({ gate: null, card: false, starters: true });
  });

  it('after: a card only once a message went out, until sent or put away', () => {
    const prechat = form({ mode: 'after' });
    expect(view({ prechat })).toEqual({ gate: null, card: false, starters: true });
    expect(view({ prechat, sentNow: true, items: 1 })).toEqual({ gate: null, card: true, starters: false });
    expect(view({ prechat, sentNow: true, dismissed: true }).card).toBe(false);
    expect(view({ prechat, sentNow: true, done: true }).card).toBe(false);
  });

  it('off: nothing but the starters on an empty new chat', () => {
    expect(view({ prechat: OFF })).toEqual({ gate: null, card: false, starters: false });
    const prechat = { ...OFF, starters: ['Hi'] };
    expect(view({ prechat }).starters).toBe(true);
    for (const over of [{ hasChat: null }, { hasChat: true }, { items: 1 }]) expect(view({ prechat, ...over }).starters).toBe(false);
  });
});

describe('detailsErrors and detailsBody', () => {
  it('names each problem, the consent box included', () => {
    expect(detailsErrors(form(), { email: 'x', phone: '98765' }, false)).toEqual({
      name: 'fieldRequired', email: 'emailInvalid', phone: 'phoneInvalid', q1: 'fieldRequired', consent: 'consentRequired' });
    expect(detailsErrors(form(), { name: 'A', q1: 'x' }, true)).toEqual({});
  });

  it('sends only what is asked and filled, with the version of the wording shown', () => {
    expect(detailsBody(form(), { name: ' A ', email: '', q1: 'x' }, true, false, '')).toEqual({
      website: '', name: 'A', answers: { q1: 'x' }, consent: true, consent_version: 'v1' });
    expect(detailsBody({ ...OFF, fields: { ...OFF.fields, phone: 'optional' } }, { name: 'A', phone: '+911' }, true, true, 'bot')).toEqual({ website: 'bot', phone: '+911' });
    expect(detailsBody(form(), {}, false, true, '')).toEqual({ website: '', whatsapp_opt_in: true });
  });
});

describe('PrechatForm', () => {
  const html = render(<PrechatForm prechat={form()} prefill={{ name: 'Asha "A"', email: null, phone: '+919876543210' }} onSubmit={async () => 'ok'} />);

  it('labels every input, marks required ones and keeps the boxes empty', () => {
    for (const id of ['name', 'email', 'phone', 'q1', 'consent', 'offers']) {
      expect(tag(html, id), id).not.toBe('');
      expect(html).toContain(`for="webchat-details-${id}"`);
    }
    expect(tag(html, 'name')).toContain('aria-required="true"');
    expect(tag(html, 'email')).not.toContain('aria-required');
    expect(tag(html, 'consent')).not.toContain('checked');
    expect(tag(html, 'offers')).not.toContain('checked');
    expect(tag(html, 'phone')).toContain('aria-describedby="webchat-details-phone-hint"');
  });

  it('only prefills from identify, and shows the owner texts as text', () => {
    expect(tag(html, 'name')).toContain('value="Asha &quot;A&quot;"');
    expect(tag(html, 'phone')).toContain('value="+919876543210"');
    expect(html).toContain('Which &lt;b&gt;product&lt;/b&gt;?');
    expect(html).toContain('I agree &lt;script&gt;');
    expect(html).toContain('href="https://example.com/privacy" target="_blank" rel="noopener noreferrer nofollow"');
  });

  it('drops a policy link that is not https, hides what is off, and offers Not now only when it can be put away', () => {
    const bad = render(<PrechatForm prechat={form({ consent: { enabled: true, text: 'x', policy_url: 'javascript:alert(1)', version: 'v1' } })} onSubmit={async () => 'ok'} />);
    expect(bad).not.toContain('javascript:');
    expect(html).not.toContain(t.notNow);
    const small = render(<PrechatForm prechat={{ ...OFF, mode: 'after', fields: { name: 'optional', email: 'off', phone: 'off' } }}
      onSubmit={async () => 'ok'} onDismiss={() => {}} />);
    expect(small).toContain(t.notNow);
    expect(small).not.toContain('webchat-details-email');
    expect(small).not.toContain('type="checkbox"');
  });
});

describe('the frame', () => {
  const look = publicAppearance(DEFAULT_APPEARANCE, { key: 'wk_abcdefghijklmnopqrstuvwx', unbranded: false, locale: 'en' });
  const frame = (prechat: PublicPrechat, uploads = false) => render(<WebchatFrame widgetKey="wk_abcdefghijklmnopqrstuvwx" maxLength={4000}
    pollOpenMs={3000} pollClosedMs={20000} away={false} allowedDomains={['shop.example.com']} prechat={prechat} uploads={uploads} appearance={look} preview />);

  it('previews a before form without the message box, and starters as buttons', () => {
    const gated = frame(form());
    expect(gated).toContain('data-testid="webchat-details"');
    expect(gated).not.toContain('webchat-composer');
    const starters = frame({ ...OFF, starters: ['Where is my order?'] });
    expect(starters).toContain('data-testid="webchat-starters"');
    expect(starters).toContain('Where is my order?</button>');
    expect(starters).toContain('webchat-composer');
  });

  it('with the form off and uploads off it has neither form, starters nor attach button', () => {
    const plain = frame(OFF);
    for (const id of ['webchat-details', 'webchat-starters', 'webchat-attach', 'webchat-file-input']) expect(plain).not.toContain(id);
  });

  it('shows the attach button only while uploads are on', () => {
    const html = frame(OFF, true);
    expect(html).toContain(`aria-label="${t.attach}"`);
    expect(html).toContain('accept="image/png,image/jpeg,image/webp,image/gif,application/pdf"');
  });

  const LINK = 'https://app.test/api/public/webchat/wk_abcdefghijklmnopqrstuvwx/media/33333333-3333-4333-8333-333333333333?e=1800000900&s=x';
  const item = (over: Partial<ChatItem>): ChatItem => ({ id: 'a', clientId: null, from: 'team', text: 'x', at: '1', state: 'sent', ...over });
  const chat = (items: ChatItem[]) => render(<ChatView items={items} look={look} away={false} maxLength={4000} onSend={() => {}} notice="Careful" />);

  it('shows a photo with alternative text and a PDF as a named link, both in a new tab', () => {
    const photo = chat([item({ text: 'The blue one', file: { url: LINK, name: 'image.png', mime: 'image/png' } })]);
    const img = photo.match(/<img[^>]*>/)?.[0] ?? '';
    expect(img).toContain('alt="The blue one"');
    expect(img).toContain(LINK.replaceAll('&', '&amp;'));
    expect(photo).toContain('rel="noopener noreferrer nofollow"');
    expect(photo).toContain('>The blue one<');
    const unnamed = chat([item({ text: 'image.png', file: { url: LINK, name: 'image.png', mime: 'image/png' } })]);
    expect(unnamed).toContain(`alt="${t.photo}"`);
    expect(unnamed).not.toContain('>image.png<');
    const pdf = chat([item({ text: 'price list.pdf', file: { url: LINK, name: 'price list.pdf', mime: 'application/pdf' } })]);
    expect(pdf).not.toContain('<img');
    expect(pdf.match(/price list\.pdf/g)).toHaveLength(1);
    expect(pdf).toContain(t.linkNewTab);
    expect(pdf).toContain('role="alert"');
  });

  it('shows only the name of a file that is still being sent', () => {
    const html = chat([item({ id: null, clientId: 'c1', from: 'visitor', text: 'a.png', state: 'sending', file: { url: null, name: 'a.png', mime: 'image/png' } })]);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('data-testid="webchat-file"');
    expect(html.match(/a\.png/g)).toHaveLength(1);
  });
});
