import { describe, expect, it } from 'vitest';
import { contactCardsText, isContactCards, metaContacts, parseContactCardInputs, receivedContactCards } from './contact-cards';

const ID = '00000000-0000-4000-8000-0000000000A1';

describe('cards the browser asks for', () => {
  it('takes saved contacts and cards typed by hand, with the number in one form', () => {
    expect(parseContactCardInputs([{ contact_id: ID }, { name: ' Asha ', phone: '+91 98765-43210', company: 'Asha Stores', email: 'asha@example.com' },
      { name: 'Mail only', email: 'a@b.co' }])).toEqual([
      { contact_id: ID.toLowerCase() },
      { card: { name: 'Asha', company: 'Asha Stores', phones: [{ phone: '+919876543210' }], emails: ['asha@example.com'] } },
      { card: { name: 'Mail only', phones: [], emails: ['a@b.co'] } },
    ]);
  });

  it('refuses the whole request when one card is not right, and never cuts silently', () => {
    const card = { name: 'Asha', phone: '+919876543210' };
    for (const bad of [undefined, null, 'x', {}, [], Array(6).fill(card), [{ contact_id: 'x' }], [{ contact_id: null }], [card, {}], [null], [[]],
      [{ ...card, name: '' }], [{ ...card, name: 'x'.repeat(101) }], [{ ...card, name: 7 }], [{ name: 'No way to reach' }], [{ ...card, phone: '9876543210' }],
      [{ ...card, phone: 919876543210 }], [{ ...card, email: 'nope' }], [{ ...card, company: 'x'.repeat(101) }]])
      expect(parseContactCardInputs(bad), JSON.stringify(bad)?.slice(0, 60)).toBeNull();
    expect(parseContactCardInputs(Array(5).fill(card))).toHaveLength(5);
  });

  it("takes no wa_id from the browser: the customer's Message button must not open another number", () => {
    expect(parseContactCardInputs([{ name: 'Asha', phone: '+919876543210', wa_id: '15550001111' }]))
      .toEqual([{ card: { name: 'Asha', phones: [{ phone: '+919876543210' }] } }]);
  });
});

describe('received cards', () => {
  it('keeps name, company, numbers and emails, and nothing else', () => {
    expect(receivedContactCards([{ name: { formatted_name: 'Ravi Kumar', first_name: 'Ravi' }, org: { company: 'Kumar & Sons', title: 'x' },
      phones: [{ phone: '+91 98765 43210', wa_id: '919876543210', type: 'CELL' }, { phone: '022 1234' }], emails: [{ email: 'ravi@example.com' }],
      birthday: '1990-01-01', urls: [{ url: 'https://evil.example' }], addresses: [{ street: 'x' }] }])).toEqual([
      { name: 'Ravi Kumar', company: 'Kumar & Sons', phones: [{ phone: '+91 98765 43210', wa_id: '919876543210' }, { phone: '022 1234' }], emails: ['ravi@example.com'] }]);
  });

  it('survives missing and wrong fields', () => {
    expect(receivedContactCards(undefined)).toEqual([]);
    expect(receivedContactCards({ name: 'x' })).toEqual([]);
    expect(receivedContactCards([null, 'x', {}, { name: null, phones: 'x', emails: {} }])).toEqual([]);
    expect(receivedContactCards([{ name: { first_name: 'Ravi', last_name: 5 } }, { org: { company: 'Only a company' } },
      { phones: [{ wa_id: '919876543210' }, { wa_id: 'javascript:1' }, null] }])).toEqual([
      { name: 'Ravi', phones: [] }, { name: '', company: 'Only a company', phones: [] }, { name: '', phones: [{ phone: '+919876543210', wa_id: '919876543210' }] }]);
  });

  it('cuts long texts and long lists, and drops what a database or a screen cannot take', () => {
    const cards = receivedContactCards(Array(50).fill({ name: { formatted_name: '\u{1F600}'.repeat(5000) }, phones: Array(50).fill({ phone: '1'.repeat(5000) }) }));
    expect(cards).toHaveLength(10);
    expect(cards[0].phones).toHaveLength(5);
    expect(cards[0].phones[0].phone).toHaveLength(40);
    expect(cards[0].name.length).toBeLessThanOrEqual(100);
    expect(cards[0].name).toBe('\u{1F600}'.repeat(50));
    // A NUL and half a character are refused by jsonb; a direction override makes a name read as another.
    expect(receivedContactCards([{ name: { formatted_name: 'A\u0000b\u202Egnp.exe\uD83D\nc' } }])[0].name).toBe('A bgnp.exe c');
    // One character cut in the middle leaves nothing broken behind.
    expect(receivedContactCards([{ name: { formatted_name: `x${'\u{1F600}'.repeat(80)}` } }])[0].name).toBe(`x${'\u{1F600}'.repeat(49)}`);
  });
});

it('names the cards for the chat list and the message text', () => {
  expect(contactCardsText([{ name: 'Asha', phones: [] }, { name: '', company: 'Shop', phones: [] }, { name: '', phones: [] }])).toBe('Asha, Shop');
  expect(contactCardsText([{ name: '', phones: [{ phone: '+1' }] }])).toBeNull();
  expect(contactCardsText([])).toBeNull();
  // A contact without a name goes out under its number, which must not get into texts that are never masked.
  expect(contactCardsText([{ name: '+919876543210', phones: [] }])).toBeNull();
  expect(contactCardsText([{ name: '+91 98765-43210', company: 'Shop', phones: [] }, { name: 'Route 66', phones: [] }])).toBe('Shop, Route 66');
  expect(contactCardsText([{ name: '+91 98765\u201143210', phones: [] }])).toBeNull();
  // A number inside a name is masked in the text; the card keeps it.
  for (const number of ['+919876543210', '+91 98765-43210', '+91 98765\u201143210'])
    expect(contactCardsText([{ name: `Asha ${number}`, phones: [] }, { name: 'Ravi', phones: [] }])).toBe('Asha +91 98•••••210, Ravi');
  const [marked] = receivedContactCards([{ name: { formatted_name: 'Asha \u200E+91 98765\u200F43210' } }]);
  expect(marked.name).toBe('Asha +91 9876543210');
  expect(contactCardsText([marked])).toBe('Asha +91 98•••••210');
});

it('tells cards from other payloads', () => {
  expect(isContactCards({ contacts: [] })).toBe(true);
  for (const other of [null, undefined, 'contacts', [], {}, { location: {} }, { contacts: 'x' }]) expect(isContactCards(other)).toBe(false);
});

it("builds Meta's contacts with only the fields a card has", () => {
  expect(metaContacts([{ name: 'Asha', company: 'Asha Stores', phones: [{ phone: '+919876543210', wa_id: '919876543210' }], emails: ['a@b.co'] }, { name: 'Ravi', phones: [] }])).toEqual([
    { name: { formatted_name: 'Asha', first_name: 'Asha' }, org: { company: 'Asha Stores' }, phones: [{ phone: '+919876543210', wa_id: '919876543210' }], emails: [{ email: 'a@b.co' }] },
    { name: { formatted_name: 'Ravi', first_name: 'Ravi' } }]);
});
