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
  it('takes digits joined to letters for a phone number only in a value the customer chose', () => {
    const template = { body: '{#var#} {#var#}', variables: [{ name: 'name', tag: 'alphanumeric' as const }, { name: 'order', tag: 'alphanumeric' as const }], url_host: null };
    const send = (name: string, order: string) => code(() => renderSms(template, { name, order }, ['name']));
    for (const name of ['Raju9876543210', 'Raju-9876543210', 'R_919876543210', 'Raju९८७६५४३२१०']) {
      expect(send(name, 'ORD8123456789'), name).toBe('contact_details_in_value');
      expect(code(() => renderSms(template, { name: 'x', order: 'x' })), name).toBe('sent');
    }
    expect(send('Raju', 'ORD8123456789')).toBe('sent');
    expect(send('Asha 2', 'ORD-8123456789')).toBe('sent');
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
    ['url', 'javascript:alert(1)', 'link_not_allowed'], ['urlott', 'https://other.example.com/', 'link_not_allowed'], ['url', 'HTTPS://shop.example.com', 'sent'],
    ...['https:\\\\shop.example.com\\a', 'https:/\\shop.example.com/', 'https://shop.example.com\\@evil.com', 'https:shop.example.com/a', 'https:/shop.example.com/a', 'https:///shop.example.com/a',
      'https://shop.exam\u200dple.com/a', 'shop.example.com/a'].map((value): [SmsTag, string, string] => ['url', value, 'link_not_allowed']),
    ['cbn', '+911800123456', 'sent'], ['cbn', 'call', 'invalid_phone_value'], ['email', 'a@b.co', 'sent'], ['email', 'http://a@b.co', 'invalid_email_value'],
    ...['ORD8123456789', 'ORD-8123456789', 'Ref AB-919876543210', '9-1-2027 10.30', '09/01/27 10.30', '2027-01-09 9.15', 'B.Com', 'M.Tech, B.Com', 'Dr.Me', 'Flat.No/12']
      .map((value): [SmsTag, string, string] => ['alphanumeric', value, value === 'Dr.Me' ? 'contact_details_in_value' : 'sent']),
    ...['98765/43210', '98765-43210', '9876543210', '+91 98765 43210', 'No.9876543210', 'ORD-98765 43210', '9876-5-4-32-10', '9-1-2027 9876543210', '1800 123 456',
      'evil.website/a', 'evil.cloud', 'evil.x.com', 't.co/a', 't.me/a', 'bit.ly/a', 'x://y'].map((value): [SmsTag, string, string] => ['alphanumeric', value, 'contact_details_in_value']),
  ])('%s %s -> %s', (tag, value, expected) => { expect(code(() => one(tag, value))).toBe(expected); });
  it.each([
    // Phone numbers: a call word, another script or an invisible character does not hide them, nor does what stands between the digits.
    'Call-9876543210', 'Call9876543210', 'WhatsApp-919876543210', 'WhatsAppNo9876543210', 'Call us-9876543210', 'Ph-9876543210', 'Mob9876543210', 'TEL-9876543210', 'कॉल-9876543210',
    'கால்-9876543210', '98765,43210', '98765_43210', '98765–43210', '98765—43210', '98765:43210', '98765*43210', '98765 | 43210', '९८७६५४३२१०', '૯૮૭૬૫ ૪૩૨૧૦', '௯௮௭௬௫௪௩௨௧௦', '٩٨٧٦٥٤٣٢١٠',
    '９８７６５４３２１０', '98765\u200d43210', '98765\u200c43210', '98765\u034f43210', '9\ufe0f\u20e38\ufe0f\u20e37654 3210', '+91 (0) 98765 43210', '9876543210 24x7', '9876543210 / 9123456789', '12, 98765 43210',
    '98.76 54.32 10', '98.76.54.32.10', '98765 43210.00',
    // Links.
    'x.com/a', 'g.co/x', 'is.gd/abc', 'rb.gy/abc', 'linktr.ee/x', 'evil.ru/x', 'evil.cn/login', 'evil.win', '1.2.3.4/login', 'evil。com', 'evil．com', 'evil.c\u200dom', 'ev\u200cil.com',
    'evil.zz/x', 's.id/x', 'sub.evil.zz/x', 'evil.zz:8080/x', 'दुकान.com', 'evil.xn--p1ai/x', 'X.Com/a', 'T.me', 'J.P.Store.in', 'evil.in',
  ])('refuses %s', (value) => { expect(code(() => one('alphanumeric', value))).toBe('contact_details_in_value'); });
  it.each([
    // Names and shops.
    'Asha Verma', 'Dr.Rao/Mrs.Rao', 'S.Sharma/A.Verma', 'S.Sharma/Flat 2', 'J.P.Tech', 'A.K.Store', 'B.Com/M.Com', 'B.Sc/1st year', 'Md.Irfan', 'M/s Gupta & Sons', 'आशा वर्मा', 'श्री.राम/मोहन', 'அருண் குமார்', 'మీ ఆర్డర్', 'ക്\u200dഷ',
    // Amounts.
    '700.00 800.00', '700.50 800.75', '₹7,000.00 - ₹8,500.00', 'Rs.850.00 12345', '75,000-99,999', '₹8,50,00,000.00', '₹899, ₹1,299, ₹999', 'Rs.500/-', '₹७,०००', '₹૭૦૦.૦૦ ૮૦૦.૦૦',
    // Dates and times.
    '26/12/2026', '26-12-2026 7:30-8:30', '२६-१२-२०२६ १०:३०', '9:30-10:30 27.12.26', 'Ready.In 2 days', '10.30am/11.00am', '7 to 10 January',
    // Ids.
    'ORD-8123456789', 'ORD_8123456789', 'order8123456789', 'Ref AB-919876543210', 'iPhone ORD8123456789', '#45210', 'INV/2026-27/0042', 'AWB 123456789012',
    // Addresses.
    'Flat 7012 560034', 'H.No 7012, 560034', 'फ्लैट 7012 560034', 'फ्लॅट ७०१२ ५६००३४', 'Flat.No/12', 'H.No/12-3-456', 'Opp.Temple/Main Rd', 'St.Marys/Block 2', '12/7, MG Road 560034', 'மனை 12, சென்னை 600001',
  ])('allows %s', (value) => { expect(code(() => one('alphanumeric', value))).toBe('sent'); });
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
