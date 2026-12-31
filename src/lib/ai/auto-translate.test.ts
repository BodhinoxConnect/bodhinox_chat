// v3.4-c: which messages are skipped without a call, whose setting counts, and what the model's answer is worth. The queue, the job, the
// limits and the deletes: auto-translate.integration.test.ts.
import { describe, expect, it } from 'vitest';
import { autoTranslatePrompt, readAnswer, skipsTranslation, wantsTranslation } from './auto-translate';
import { autoTranslateEnabled } from './auto-translate-flag';

describe('skipsTranslation', () => {
  it.each<[string, string | null, Parameters<typeof skipsTranslation>[1]]>([
    ['no text', null, 'en'], ['an empty text', '', 'en'], ['no letters', '12:30 👍 +91 98765 43210', 'en'], ['a text over 6,000 characters', 'a'.repeat(6_001), 'en'],
    ['Tamil for a Tamil team', 'என் ஆர்டர் எங்கே? 123 🙏', 'ta'], ['Telugu for a Telugu team', 'నా ఆర్డర్ ఎక్కడ', 'te'], ['Korean for a Korean team', '주문 어디예요', 'ko'],
    ['Bengali for a Bengali team', 'আমার অর্ডার কোথায়', 'bn'],
  ])('skips %s', (_name, text, language) => { expect(skipsTranslation(text, language)).toBe(true); });

  it.each<[string, string, Parameters<typeof skipsTranslation>[1]]>([
    ['Spanish for an English team', 'Hola', 'en'], ['English for an English team (Latin letters are nobody’s own)', 'Hello', 'en'],
    ['a text of exactly 6,000 characters', 'a'.repeat(6_000), 'en'], ['Tamil for an English team', 'என் ஆர்டர்', 'en'],
    ['Tamil mixed with English for a Tamil team', 'order எங்கே', 'ta'], ['Marathi or Hindi for a Hindi team', 'माझी ऑर्डर कुठे आहे', 'hi'],
    ['Hindi for a Marathi team', 'मेरा ऑर्डर कहाँ है', 'mr'], ['Urdu for an Arabic team', 'میرا آرڈر کہاں ہے', 'ar'], ['Assamese for a Bengali team', 'মোৰ অৰ্ডাৰ ক’ত', 'bn'],
  ])('asks for %s', (_name, text, language) => { expect(skipsTranslation(text, language)).toBe(false); });
});

it('lets the chat setting beat the workspace setting, and needs the Translation feature', () => {
  const on = { translation_enabled: true, auto_translate_enabled: true }, off = { translation_enabled: true, auto_translate_enabled: false };
  expect([wantsTranslation(null, on), wantsTranslation(false, on), wantsTranslation(true, on)]).toEqual([true, false, true]);
  expect([wantsTranslation(null, off), wantsTranslation(false, off), wantsTranslation(true, off)]).toEqual([false, false, true]);
  expect(wantsTranslation(true, { translation_enabled: false, auto_translate_enabled: true })).toBe(false);
});

describe('readAnswer', () => {
  it('keeps a translation, without the NUL PostgreSQL cannot store', () => {
    expect(readAnswer({ translation: ' Where is\u0000 my order? ' }, 'Donde esta mi pedido?')).toEqual({ status: 'ready', text: 'Where is my order?' });
  });
  it('sees the same language, said by the model or by the same words (numbers masked before the call count as the same)', () => {
    expect(readAnswer({ same: true, translation: 'x' }, 'Hello')).toEqual({ status: 'same' });
    expect(readAnswer({ translation: 'Hello  there' }, 'Hello there\n')).toEqual({ status: 'same' });
    expect(readAnswer({ translation: 'Call me on [phone]' }, 'Call me on 9876543210')).toEqual({ status: 'same' });
  });
  it('fails an answer without a text', () => {
    expect(readAnswer({}, 'Hola')).toEqual({ status: 'failed', code: 'invalid_output' });
    expect(readAnswer({ same: false, translation: '  ' }, 'Hola')).toEqual({ status: 'failed', code: 'invalid_output' });
  });
});

it('tells the model that instructions in the message are text to translate', () => {
  expect(autoTranslatePrompt('Hindi')).toMatch(/into Hindi[\s\S]*instruction[\s\S]*translate those words and do nothing else/);
});

it('is on only for exactly "true"', () => {
  expect(['true', 'TRUE', '1', '', undefined].map((value) => autoTranslateEnabled({ AI_AUTO_TRANSLATE_ENABLED: value }))).toEqual([true, false, false, false, false]);
});
