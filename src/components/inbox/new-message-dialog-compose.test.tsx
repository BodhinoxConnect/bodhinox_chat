import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));

import { compileSelect } from '@/lib/repositories/query';
import { applyContactSearch, contactPhoneTerm, NewMessageSearchField } from './new-message-dialog';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const render = (props: { search: string; notice?: string }) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <NewMessageSearchField searching={false} onChange={() => {}} {...props} />
  </NextIntlClientProvider>);

describe('New message to a typed number (ie-c)', () => {
  const source = readFileSync('src/components/inbox/new-message-dialog.tsx', 'utf8');
  it('offers the new row only when the server allows it, on WhatsApp, for the search that answered', () => {
    expect(source).toContain('const newAvailable = newAllowed && channels.includes("whatsapp") && listedFor === search;');
    expect(source).toContain('[newAllowed, setNewAllowed] = useState(false)');
  });
  it('has no way to send but a template, through sendFirstTemplate', () => {
    expect(source.match(/sendFirstTemplate\(/g)).toHaveLength(1);
    expect(source).not.toContain('/api/whatsapp/send"');
    expect(source).not.toMatch(/message_type/);
  });
});

describe('New message after a first template that failed (ie-c)', () => {
  const source = readFileSync('src/components/inbox/new-message-dialog.tsx', 'utf8');
  it('keeps the try and asks afterFailedTry before the picker', () => {
    expect(source).toContain('if (sent.attempt) setFailedTry(sent.attempt);');
    expect(source.indexOf('await afterFailedTry(attempt')).toBeLessThan(source.indexOf('if (pickedNew) {'));
  });
  it('a failed chat lookup is an error, never "no chat yet"', () => {
    expect(source).toContain('if (failure) throw new Error(');
  });
});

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
  it('a whole phone number is searched exactly by its digits; a name or a part of a number is not', () => {
    expect(contactPhoneTerm('919876543210')).toBe('919876543210');
    expect(contactPhoneTerm(' +91 98765-43210 ')).toBe('919876543210');
    for (const raw of ['', 'Asha', '98765', '09876543210', '91987654321012345', 'Asha 919876543210']) expect(contactPhoneTerm(raw), raw).toBeNull();
  });

  describe('the contact search', () => {
    type Spec = { ilike?: [string, string]; or?: string };
    const builder = () => {
      const spec: Spec = {};
      const q = { spec, ilike: (field: string, pattern: string) => { spec.ilike = [field, pattern]; return q; }, or: (e: string) => { spec.or = e; return q; } };
      return q;
    };
    const ctx = (maskPhones: boolean) => ({ accountId: '00000000-0000-0000-0000-000000000001', userId: '00000000-0000-0000-0000-000000000002',
      role: 'agent', maskPhones }) as never;
    const sql = (spec: Spec, maskPhones: boolean) => compileSelect({ resource: 'contacts', operation: 'select', select: 'id,name', filters: [],
      ...(spec.ilike ? { filters: [{ field: spec.ilike[0], op: 'ilike', value: spec.ilike[1] }] } : {}), ...(spec.or ? { or: [spec.or] } : {}) } as never,
    ctx(maskPhones), true);

    it('searches a name as before, and a whole number by the name or the exact stored number', () => {
      expect(applyContactSearch(builder(), ' Asha ').spec).toEqual({ ilike: ['name', '%Asha%'] });
      expect(applyContactSearch(builder(), '').spec).toEqual({});
      expect(applyContactSearch(builder(), '919876543210').spec).toEqual({ or: 'name.ilike.*919876543210*,phone_normalized.eq.919876543210' });
    });

    it('finds a name with the digits in it, and the exact number only for a member who is not masked', () => {
      const spec = applyContactSearch(builder(), '+91 98765-43210').spec;
      const open = sql(spec, false);
      expect(open.text).toMatch(/name.* ILIKE .* OR .*phone_normalized.* = /);
      expect(open.values).toEqual(expect.arrayContaining(['%+91 98765-43210%', '919876543210']));
      // Masked: the number comparison is FALSE, so only the name search remains, exactly as before v2.1-k.
      const masked = sql(spec, true);
      expect(masked.text).toMatch(/ILIKE \$\d+ OR FALSE/);
      expect(masked.values).not.toContain('919876543210');
    });
  });
});
