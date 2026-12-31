import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ limited: false, roleFor: () => 'admin', isOpen: () => true }) }));

import { USERNAME_ERRORS, type UsernameView } from '@/lib/whatsapp/username';
import { failureOf, UsernameBody } from './username-dialog';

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
    expect(failureOf(500, { error: 'x' })).toBeNull();
    expect(failureOf(502, null)).toBeNull();
    expect(failureOf(422, { code: 'constructor' })).toBeNull();
  });
});
