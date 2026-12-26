import { describe, expect, it } from 'vitest';
import { customerNameTextLimit, fallbackCustomerName, MAX_CUSTOMER_NAME, parseCustomerName, WHATSAPP_TEXT_LIMIT, withCustomerName } from './customer-name';

describe('the name customers see (A03 235)', () => {
  it.each([
    ['Asha'], ['Dr. Asha Rao'], ['A. R. Rahman'], ['A.R. Rahman'], ["D'Souza"], ['O’Neill'], ['Anne-Marie'], ['José'], ['अर्जुन'], ['ക്രിസ്‌റ്റി'], ['أحمد'], ['王芳'],
    ['a'.repeat(MAX_CUSTOMER_NAME)],
  ])('takes %s as it is', (name) => expect(parseCustomerName(name)).toBe(name.normalize('NFC')));

  it('trims and joins plain spaces, and counts characters, not code units', () => {
    expect(parseCustomerName('  Asha   Rao ')).toBe('Asha Rao');
    expect(parseCustomerName('𐐀'.repeat(40))).toHaveLength(80);
    expect(parseCustomerName('𐐀'.repeat(41))).toBeNull();
  });

  it.each([
    ['a bold sign', '*Asha*'], ['an italic sign', 'As_ha'], ['a strike sign', '~Asha'], ['a code sign', '`Asha`'], ['a digit', 'Asha 2'], ['an Indian digit', 'Asha २'],
    ['a line break', 'Asha\nBank'], ['a line break at the end', 'Asha\n'], ['a tab', 'Asha\tRao'], ['a line separator', 'Asha\u2028Rao'], ['a no-break space', 'Asha\u00a0Rao'],
    ['a link', 'https://asha'], ['a web address', 'asha.com'], ['a web address in a name', 'Asha www.pay.example'], ['a web address in Hindi', 'आशा.भारत'], ['an email address', 'asha@shop'],
    ['a direction sign', 'Asha\u202eRao'], ['a zero-width space', 'As\u200bha'], ['a joiner without a letter', 'Asha \u200d'], ['only signs', '. -'], ['an emoji', 'Asha 🙂'], ['a slash', 'Asha/Rao'],
    ['nothing', ''], ['only spaces', '   '], ['41 characters', 'a'.repeat(41)], ['a very long text', 'a'.repeat(100_000)], ['a number', 5], ['a list', ['Asha']], ['null', null],
  ])('refuses %s', (_label, name) => expect(parseCustomerName(name)).toBeNull());

  it.each([
    ['Asha Rao', 'Asha'], ['  Asha\nRao', 'Asha'], ['*Asha* Rao', 'Asha'], ['asha2 rao', 'asha'], ['asha.kumar@shop.example', 'asha'], ['asha.com', 'asha'], ['Dr. Asha', 'Dr.'],
    ['😀Asha', 'Asha'], ['x'.repeat(60), 'x'.repeat(40)], ['12345 Asha', null], ['', null], [null, null], [undefined, null], ['***', null],
  ])('makes %j the fallback %j', (profile, name) => {
    expect(fallbackCustomerName(profile)).toBe(name);
    if (name) expect(parseCustomerName(name)).toBe(name);
  });

  it('puts the name in bold above the text and leaves the rest of the 4096 characters for it', () => {
    expect(withCustomerName('Asha', 'Hello')).toBe('*Asha*\nHello');
    expect(customerNameTextLimit(null)).toBe(4096);
    expect(customerNameTextLimit('Asha')).toBe(4089);
    expect(withCustomerName('Asha', 'x'.repeat(customerNameTextLimit('Asha')))).toHaveLength(WHATSAPP_TEXT_LIMIT);
  });
});
