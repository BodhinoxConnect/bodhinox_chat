import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ limited: false, roleFor: () => 'admin', isOpen: () => true }) }));

import { USERNAME_ERRORS, type UsernameView } from '@/lib/whatsapp/username';
import { confirmBody, failureOf, UsernameBody } from './username-dialog';

const t = messages.whatsappNumbers.username;
const escaped = (s: string) => s.replaceAll('&', '&amp;').replaceAll('>', '&gt;').replaceAll("'", '&#x27;');
const now = (extra: Partial<UsernameView> = {}): UsernameView => ({ username: null, state: 'none', managed_in_app: false, suggestions: [], ...extra });
const body = (view: UsernameView, props: Partial<React.ComponentProps<typeof UsernameBody>> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages}>
    <UsernameBody view={view} canEdit saving={false} error={null} onSave={async () => true} {...props} />
  </NextIntlClientProvider>);

describe('UsernameBody', () => {
  it('shows the name and its state', () => {
    expect(body(now())).toContain(t.none);
    const reserved = body(now({ username: 'my.shop', state: 'reserved' }));
    expect(reserved).toContain('@my.shop');
    expect(reserved).toContain(t.reservedHint);
    expect(body(now({ username: 'my.shop', state: 'active' }))).toContain(t.activeHint);
    // A state we do not know: the name alone, no claim about who sees it.
    const unknown = body(now({ username: 'my.shop', state: null }));
    expect(unknown).toContain('@my.shop');
    for (const text of [t.reservedHint, t.activeHint, t.none]) expect(unknown).not.toContain(text);
  });

  it('puts the suggestions of WhatsApp before the field', () => {
    const html = body(now({ suggestions: ['my.shop', 'my_shop'] }));
    expect(html.indexOf('@my_shop')).toBeGreaterThan(0);
    expect(html.indexOf('@my_shop')).toBeLessThan(html.indexOf('<input'));
    expect(body(now())).not.toContain(t.suggested);
  });

  it('a member reads, without a form', () => {
    const html = body(now({ username: 'my.shop', state: 'active' }), { canEdit: false });
    expect(html).toContain('@my.shop');
    expect(html).toContain(t.adminsOnly);
    expect(html).not.toContain('<form');
  });

  it('a number in the phone app shows only the hint', () => {
    const html = body(now({ managed_in_app: true, state: null }));
    expect(html.split(/<[^>]+>/).join('')).toBe(t.phoneApp);
  });

  it('every refusal has its own text', () => {
    const shown = USERNAME_ERRORS.map((error) => {
      const text = error === 'phone_app' ? t.phoneApp : t.errors[error];
      expect(body(now(), { error }), error).toContain(escaped(text));
      return text;
    });
    expect(new Set(shown).size).toBe(USERNAME_ERRORS.length);
    expect(Object.keys(t.errors).sort()).toEqual(USERNAME_ERRORS.filter((e) => e !== 'phone_app').sort());
  });
});

describe('failureOf', () => {
  it('knows the codes, and calls everything else unknown', () => {
    expect(failureOf(422, { code: 'taken' })).toBe('taken');
    expect(failureOf(429, { error: 'Too many' })).toBe('busy');
    expect(failureOf(403, { error: 'x' })).toBe('forbidden');
    expect(failureOf(404, { code: 'not_available' })).toBe('not_found');
    // Our own refusals never name WhatsApp and never read the name again.
    expect(failureOf(401, { error: 'x' })).toBe('signed_out');
    expect(failureOf(402, { error: 'x' })).toBe('plan');
    expect(failureOf(500, { error: 'x' })).toBe('failed');
    expect(failureOf(400, { code: 'invalid_request' })).toBe('failed');
    for (const code of ['signed_out', 'plan', 'failed'] as const) expect(t.errors[code]).not.toMatch(/WhatsApp/);
    // Nobody knows whether these reached Meta.
    for (const status of [408, 502, 503, 504]) expect(failureOf(status, null), String(status)).toBeNull();
    expect(failureOf(422, { code: 'constructor' })).toBe('failed');
  });
});

it('the question names the limit of the name the number has now', () => {
  const say = createTranslator({ locale: 'en', messages, namespace: 'whatsappNumbers.username' }) as never;
  expect(confirmBody(say, now())).toBe(t.confirmBody);
  const active = confirmBody(say, now({ username: 'old.shop', state: 'active' }));
  expect(active).toContain(t.confirmBody);
  expect(active).toContain('60 days');
  const reserved = confirmBody(say, now({ username: 'old.shop', state: 'reserved' }));
  expect(reserved).toContain('10 times in 14 days');
  expect(reserved).toContain('@old.shop');
  expect(reserved).not.toMatch(/2 times|60 days/);
});
