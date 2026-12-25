import { describe, expect, it } from 'vitest';
import { smsParts } from './parts';
import { indianMobile, renderSms, templateMarks } from './render';
import type { SmsTag } from './types';

const one = (tag: SmsTag, value: unknown, url_host: string | null = 'shop.example.com') =>
  renderSms({ body: `Hi {#${tag}#}.`, variables: [{ name: 'x', tag }], url_host }, value === undefined ? {} : { x: value });
const code = (work: () => unknown) => { try { work(); return 'sent'; } catch (error) { return (error as { code?: string }).code; } };

describe('renderSms', () => {
  it('fills the marks in order and leaves the approved text as it is', () => {
    expect(renderSms({ body: 'Order {#numeric#} for {#var#}: $& done', variables: [{ name: 'no', tag: 'numeric' }, { name: 'who', tag: 'alphanumeric' }], url_host: null },
      { no: '42', who: ' $1 Asha ' })).toBe('Order 42 for $1 Asha: $& done');
  });
  it('refuses a missing value, also one only an object prototype has', () => {
    for (const value of [undefined, '', '  ', 5, null]) expect(code(() => one('alphanumeric', value))).toBe('missing_value');
    expect(code(() => renderSms({ body: '{#var#}', variables: [{ name: 'constructor', tag: 'alphanumeric' }], url_host: null }, {}))).toBe('missing_value');
  });
  it.each<[SmsTag, string, string]>([
    ['numeric', '12a', 'invalid_number_value'], ['numeric', '9876543210', 'sent'], ['numeric', '482913', 'sent'],
    ['numeric', '1'.repeat(40), 'sent'], ['numeric', '1'.repeat(41), 'value_too_long'],
    ['alphanumeric', 'a'.repeat(41), 'value_too_long'], ['alphanumeric', 'see evil.com', 'contact_details_in_value'], ['alphanumeric', 'www.x', 'contact_details_in_value'],
    ['alphanumeric', 'call 98765 43210', 'contact_details_in_value'], ['alphanumeric', 'Dr.Rao A-12/7', 'sent'], ['alphanumeric', 'a\nb', 'invalid_value'], ['alphanumeric', 'आशा', 'sent'],
    ['url', 'https://shop.example.com/o/1', 'sent'], ['url', 'https://shop.example.com.evil.com/', 'link_not_allowed'], ['url', 'https://shop.example.com@evil.com/', 'link_not_allowed'],
    ['url', 'javascript:alert(1)', 'link_not_allowed'], ['urlott', 'https://other.example.com/', 'link_not_allowed'],
    ['cbn', '+911800123456', 'sent'], ['cbn', 'call', 'invalid_phone_value'], ['email', 'a@b.co', 'sent'], ['email', 'http://a@b.co', 'invalid_email_value'],
    ...['ORD8123456789', 'ORD-8123456789', 'Ref AB-919876543210', '9-1-2027 10.30', '09/01/27 10.30', '2027-01-09 9.15', 'B.Com', 'M.Tech, B.Com', 'Dr.Me', 'Flat.No/12']
      .map((value): [SmsTag, string, string] => ['alphanumeric', value, value === 'Dr.Me' ? 'contact_details_in_value' : 'sent']),
    ...['98765/43210', '98765-43210', '9876543210', '+91 98765 43210', 'No.9876543210', 'ORD-98765 43210', '9876-5-4-32-10', '9-1-2027 9876543210', '1800 123 456',
      'evil.website/a', 'evil.cloud', 'evil.x.com', 't.co/a', 't.me/a', 'bit.ly/a', 'x://y'].map((value): [SmsTag, string, string] => ['alphanumeric', value, 'contact_details_in_value']),
  ])('%s %s -> %s', (tag, value, expected) => { expect(code(() => one(tag, value))).toBe(expected); });
  it('refuses a link when the template names no host, and a text whose marks changed', () => {
    expect(code(() => one('url', 'https://shop.example.com/', null))).toBe('link_not_allowed');
    expect(code(() => renderSms({ body: 'No mark', variables: [{ name: 'x', tag: 'numeric' }], url_host: null }, { x: '1' }))).toBe('invalid_value');
    expect(templateMarks('Hi {#var#} {#wrong#}')).toBeNull();
    expect(templateMarks('Hi {#var')).toBeNull();
  });
  it('takes Indian mobile numbers only', () => {
    for (const ok of ['9876543210', '+91 98765-43210', '09876543210', '919876543210']) expect(indianMobile(ok)).toBe('919876543210');
    for (const bad of ['1234567890', '+14155550100', '98765', '98765432101', 'x9876543210', null]) expect(indianMobile(bad)).toBeNull();
  });
});

describe('smsParts', () => {
  it.each<[string, string, boolean, number]>([
    ['160 plain', 'a'.repeat(160), false, 1], ['161 plain', 'a'.repeat(161), false, 2], ['306 plain', 'a'.repeat(306), false, 2], ['307 plain', 'a'.repeat(307), false, 3],
    ['the euro sign takes two', '€'.repeat(81), false, 2], ['70 Hindi', 'क'.repeat(70), true, 1], ['71 Hindi', 'क'.repeat(71), true, 2], ['135 Hindi', 'क'.repeat(135), true, 3],
    ['an emoji is never split', `${'a'.repeat(66)}😀${'a'.repeat(66)}`, true, 3], ['nothing', '', false, 0],
  ])('%s', (_name, text, unicode, parts) => { expect(smsParts(text)).toMatchObject({ unicode, parts }); });
});
