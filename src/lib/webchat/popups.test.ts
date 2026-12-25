// v2.2-f: the pop-up shapes and the code in a visitor's WhatsApp message.
import { describe, expect, it } from 'vitest';
import { CHAT_LINK_MESSAGE_MAX } from '@/lib/whatsapp/chat-link';
import {
  parsePopupCodeMessage, parsePopupInput, parsePopupPatch, parsePopupRow, parsePublicPopups, popupCodeMessage, popupHere, popupTrigger, publicPopup,
  withinDays, type PopupInput,
} from './popups';

const ID = '33333333-3333-4333-8333-333333333333';
const NUMBER = '44444444-4444-4444-8444-444444444444';
const input = (over: Partial<PopupInput> = {}): PopupInput => ({
  name: 'Offer', kind: 'coupon', enabled: true, whatsapp_config_id: NUMBER,
  content: { headline: '10% off', body: 'Line one\nLine two', button_label: '', badge: '10% OFF', fine_print: '', collect_phone: true },
  rules: { pages: { mode: 'only', patterns: ['/shop/*'] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: 7 },
  message_text: 'Hi, my coupon please', reply_text: 'Here it is: SAVE10', ...over,
});
const content = (over: object) => input({ content: { ...input().content, ...over } });
const rules = (over: object) => input({ rules: { ...input().rules, ...over } });

describe('parsePopupInput', () => {
  it('accepts a whole pop-up, trimmed', () => {
    expect(parsePopupInput({ ...input(), name: '  Offer ' })).toEqual(input());
  });

  it.each<[string, unknown]>([
    ['an unknown key', { ...input(), phone: '1' }], ['a missing key', { ...input(), reply_text: undefined }], ['not an object', []],
    ['an unknown content key', content({ html: 'x' })], ['an unknown rule', rules({ country: 'IN' })],
    ['a long name', input({ name: 'x'.repeat(81) })], ['no headline', content({ headline: ' ' })], ['a long headline', content({ headline: 'x'.repeat(81) })],
    ['a long body', content({ body: 'x'.repeat(301) })], ['a long button', content({ button_label: 'x'.repeat(41) })], ['a long badge', content({ badge: 'x'.repeat(25) })],
    ['a long message', input({ message_text: 'x'.repeat(201) })], ['a message of two lines', input({ message_text: 'a\nb' })], ['a long reply', input({ reply_text: 'x'.repeat(1001) })],
    ['a control character', content({ headline: 'a\u0000b' })],
    ['a bad kind', input({ kind: 'spin' as never })], ['a bad number', input({ whatsapp_config_id: '+919800000000' })],
    ['a bad pattern', rules({ pages: { mode: 'only', patterns: ['no slash here'] } })], ['a bad device', rules({ devices: 'tv' })],
    ['0 seconds', rules({ after_seconds: 0 })], ['601 seconds', rules({ after_seconds: 601 })], ['101 percent', rules({ scroll_percent: 101 })],
    ['0 days', rules({ repeat_days: 0 })], ['91 days', rules({ repeat_days: 91 })], ['half a day', rules({ repeat_days: 1.5 })],
  ])('refuses %s', (_name, body) => {
    expect(parsePopupInput(body)).toBeNull();
  });

  it('a patch needs at least one known field', () => {
    expect(parsePopupPatch({ enabled: false })).toEqual({ enabled: false });
    expect(parsePopupPatch({ position: 9 })).toEqual({ position: 9 });
    for (const body of [{}, { position: 10 }, { enabled: 'true' }, { id: ID }, { constructor: 1 }, null]) expect(parsePopupPatch(body)).toBeNull();
  });
});

describe('stored and public shapes', () => {
  it('each malformed stored field falls back alone', () => {
    const row = parsePopupRow({ ...input(), id: ID, position: 3, kind: 'nope', content: { headline: 'Kept', body: 5 }, rules: { repeat_days: 400, devices: 'mobile' } });
    expect(row).toMatchObject({ id: ID, position: 3, kind: 'timed', content: { headline: 'Kept', body: '', collect_phone: false },
      rules: { devices: 'mobile', repeat_days: 7, after_seconds: null } });
    expect(() => parsePopupRow({})).not.toThrow();
  });

  it('round-trips to the page without the number, the name, the message or the reply', () => {
    const shown = publicPopup({ ...input(), id: ID, position: 0 }, 'Get it on WhatsApp');
    const text = JSON.stringify([shown]);
    expect(parsePublicPopups(JSON.parse(text))).toEqual([shown]);
    expect(shown.button).toBe('Get it on WhatsApp');
    for (const secret of [NUMBER, 'SAVE10', 'my coupon please', '"Offer"']) expect(text).not.toContain(secret);
    expect(publicPopup({ ...input({ kind: 'timed' }), id: ID, position: 0 }, 'b').badge).toBe('');
  });

  it('drops what it cannot use', () => {
    for (const raw of [null, {}, 'x', [null], [{ id: 'x', kind: 'timed', headline: 'a', button: 'b' }], [{ id: ID, kind: 'spin', headline: 'a', button: 'b' }]])
      expect(parsePublicPopups(raw)).toEqual([]);
  });
});

describe('when it shows', () => {
  it('by page and device; leaving the page is never for phones', () => {
    const popup = publicPopup({ ...input(), id: ID, position: 0 }, 'b');
    expect(popupHere(popup, { path: '/shop/a', mobile: true })).toBe(true);
    expect(popupHere(popup, { path: '/cart', mobile: false })).toBe(false);
    expect(popupHere({ ...popup, devices: 'desktop' }, { path: '/shop/a', mobile: true })).toBe(false);
    expect(popupHere({ ...popup, kind: 'exit_intent' }, { path: '/shop/a', mobile: true })).toBe(false);
    expect(popupHere({ ...popup, kind: 'exit_intent' }, { path: '/shop/a', mobile: false })).toBe(true);
  });

  it('has a trigger for every kind', () => {
    expect(popupTrigger({ kind: 'welcome', seconds: 30, scroll: 50 })).toEqual({ seconds: 1, scroll: null, exit: false });
    expect(popupTrigger({ kind: 'timed', seconds: null, scroll: null })).toEqual({ seconds: 5, scroll: null, exit: false });
    expect(popupTrigger({ kind: 'coupon', seconds: null, scroll: 40 })).toEqual({ seconds: null, scroll: 40, exit: false });
    expect(popupTrigger({ kind: 'exit_intent', seconds: 3, scroll: 40 })).toEqual({ seconds: null, scroll: null, exit: true });
  });

  it('stays away for its days', () => {
    expect(withinDays('2027-01-01', '2027-01-07', 7)).toBe(true);
    expect(withinDays('2027-01-01', '2027-01-08', 7)).toBe(false);
    expect(withinDays(null, '2027-01-08', 7)).toBe(false);
    expect(withinDays('rubbish', '2027-01-08', 7)).toBe(false);
  });
});

describe('the code', () => {
  it('is read only at the end of the message, in any case and spacing', () => {
    expect(parsePopupCodeMessage('Hi, offers please CODE ABCD2345')).toBe('ABCD2345');
    expect(parsePopupCodeMessage('  hi   code   abcd2345 \n')).toBe('ABCD2345');
    expect(parsePopupCodeMessage('CODE ABCD2345')).toBe('ABCD2345');
    for (const text of ['CODE ABCD2345 thanks', 'CODE ABCD23', 'CODE ABCD23456', 'BARCODE ABCD2345', 'ABCD2345', 'CODE ABCDI345', 'CODE ABCDO345', 'CODE ABCD0345',
      'CODE ABCD1345', '', null, undefined, `${'x'.repeat(2000)} CODE ABCD2345`]) expect(parsePopupCodeMessage(text), String(text)).toBeNull();
  });

  it('the longest message still fits a wa.me link and is read back', () => {
    const message = popupCodeMessage('x'.repeat(200), 'ABCD2345');
    expect(message.length).toBeLessThanOrEqual(CHAT_LINK_MESSAGE_MAX);
    expect(parsePopupCodeMessage(message)).toBe('ABCD2345');
  });
});
