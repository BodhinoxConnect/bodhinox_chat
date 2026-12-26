import { describe, expect, it } from 'vitest';
import { ALL_LOCALES } from '@/lib/i18n/locales';
import { inviteEmail } from './email-content';
import { inviteEmailEnabled, parseInviteAddress, plainWorkspaceName, shortInviteAddress } from './invite-email';

describe('invite by email (A03 202)', () => {
  it('is on only for exactly true', () => {
    for (const value of [undefined, '', '1', 'TRUE', ' true']) expect(inviteEmailEnabled({ INVITE_EMAIL_ENABLED: value })).toBe(false);
    expect(inviteEmailEnabled({ INVITE_EMAIL_ENABLED: 'true' })).toBe(true);
  });

  it.each([['ravi@shop.example', 'ravi@shop.example'], ['  Ravi.K+team@mail.shop.co.in ', 'Ravi.K+team@mail.shop.co.in'], ["o'neill@x-y.example", "o'neill@x-y.example"], ['a@xn--p1b6ci4b4b3a.xn--11b5bs3a9aj6g', 'a@xn--p1b6ci4b4b3a.xn--11b5bs3a9aj6g']])(
    'takes %j', (value, address) => expect(parseInviteAddress(value)).toBe(address));

  it.each([
    ['two addresses', 'a@x.example,b@x.example'], ['two with a semicolon', 'a@x.example;b@x.example'], ['two with a space', 'a@x.example b@x.example'], ['a display name', 'Ravi <a@x.example>'], ['a comment', 'a(b)@x.example'],
    ['a quoted part', '"a,b"@x.example'], ['a header line', 'a@x.example\nBcc: b@x.example'], ['a carriage return', 'a@x.example\rb'], ['a null byte', 'a\0@x.example'], ['no domain', 'a@'], ['no dot', 'a@localhost'], ['an IP address', 'a@127.0.0.1'],
    ['an address literal', 'a@[127.0.0.1]'], ['two at signs', 'a@b@x.example'], ['a dash first', 'a@-x.example'], ['a long local part', `${'a'.repeat(65)}@x.example`], ['a long address', `a@${'abc.'.repeat(70)}example`],
    ['a huge text', 'a'.repeat(1_000_000)], ['a list', ['a@x.example']], ['an object', { address: 'a@x.example' }], ['a number', 5], ['null', null],
  ])('refuses %s', (_label, value) => expect(parseInviteAddress(value)).toBeNull());

  it.each([
    ['Asha Store', 'Asha Store'], ['Dr. Rao & Sons 2.0 (24/7)', 'Dr. Rao & Sons 2.0 (24/7)'], ['ക്രിസ്‌റ്റി', 'ക്രിസ്‌റ്റി'],
    ['Win now https://evil.example/path', 'Win now https evil. example/path'], ['www.evil.example', 'www. evil. example'], ['evil．example', 'evil． example'], ['pay@evil.example', 'pay@ evil. example'],
    ['Shop\r\nBcc: x\u2028y\u202ez\u200b', 'Shop Bcc: x y z'], ['  ', 'Bodhinox Connect'], ['x'.repeat(300), 'x'.repeat(80)],
  ])('writes the workspace name %j as %j', (name, plain) => expect(plainWorkspaceName(name)).toBe(plain));

  it('shortens an address for the list', () => {
    expect(shortInviteAddress('asha.rao@example.com')).toBe('a•••@example.com');
    expect(shortInviteAddress('a@example.com')).toBe('a•••@example.com');
  });

  it('has its own text in every language, with every value and nothing else', () => {
    const seen = new Set<string>();
    for (const locale of ALL_LOCALES) {
      const mail = inviteEmail({ workspace: '<b>Shop</b> {x}', role: 'agent', link: 'https://app.example/join/T', expiresAt: new Date('2027-01-05T20:00:00Z'), timeZone: 'Asia/Kolkata' }, locale);
      expect(mail.subject, locale).toContain('<b>Shop</b> {x}');
      for (const part of ['<b>Shop</b> {x}', 'https://app.example/join/T', '2027']) expect(mail.text, locale).toContain(part);
      // The day in the workspace's time zone, in Latin digits.
      expect(mail.text, locale).toMatch(/\b0?6\b|6일|6日/);
      expect(mail.text, locale).not.toMatch(/AuthEmails|Sidebar|\{(role|until|link|workspace)\}/);
      seen.add(mail.text);
    }
    expect([ALL_LOCALES.length, seen.size]).toEqual([17, 17]);
  });
});
