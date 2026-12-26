// ca2-d: which names a workspace may list for the hearing and the voice, and what a call gets of a stored list.
import { describe, expect, it } from 'vitest';

import { VOICE_LANGUAGES, VOICE_WORDS_MAX } from './config';
import { voiceNotice } from './session';
import { checkWords, storedWords } from './words';

const code = (word: unknown, say: unknown = {}) => {
  const { words, problems } = checkWords([{ word, say }]);
  return words.length ? 'ok' : `${problems[0].code} ${problems[0].field}`;
};

describe('one entry', () => {
  it('is tidied, and an empty way to say it is left out', () => {
    expect(checkWords([{ word: '  Asha\u00a0  Traders ', say: { 'hi-IN': ' आशा  ट्रेडर्स ', 'te-IN': '  ', 'en-IN': '' } }]))
      .toEqual({ words: [{ word: 'Asha Traders', say: { 'hi-IN': 'आशा ट्रेडर्स' } }], problems: [] });
  });
  it('counts characters: 40 for the name, 60 for how to say it', () => {
    expect([code('x'.repeat(40)), code('\u{1D54F}'.repeat(40)), code('x'.repeat(41))]).toEqual(['ok', 'ok', 'word_invalid word']);
    expect([code('A', { 'te-IN': 'అ'.repeat(60) }), code('A', { 'te-IN': 'అ'.repeat(61) })]).toEqual(['ok', 'say_invalid te-IN']);
  });
  it.each([['nothing', ''], ['spaces', '  '], ['no letter', '24/7'], ['two lines', 'Asha\nTraders'], ['a control character', 'Asha\u0007'], ['a NUL', 'A\0'],
    ['a hidden direction mark', 'Asha\u202e'], ['half a character', 'A\ud800'], ['a number', 7], ['null', null]])('a name refuses %s', (_name, word) => {
    expect(code(word)).toBe('word_invalid word');
  });
  it('takes digits and signs in the name, and letters, marks, spaces and joiners in how to say it', () => {
    for (const word of ['Bodhinox 360', 'M&M\'s', 'క్షేత్ర\u200cపాల్']) expect(code(word, { 'te-IN': 'నా\u200cపేరు', 'hi-IN': 'ज़ाकिर' })).toBe('ok');
    for (const say of ['five 5', '५', '₹', 'a-b', 'a, b', 'a\nb', '\u0947', 5, null]) expect(code('Asha', { 'hi-IN': say }), String(say)).toBe('say_invalid hi-IN');
  });
  it('refuses what the masking for AI providers would change', () => {
    for (const word of ['Ravi 98765 43210', 'asha@example.com', 'ravi@okaxis', 'PAN ABCDE1234F', 'pin 500081']) expect(code(word), word).toBe('word_private word');
  });
  it('refuses the words of the honest opening, alone or inside a name', () => {
    for (const word of ['AI', 'ai', 'A.I.', 'Asha AI', 'ＡＩ', 'an assistant', 'Human', 'ROBOT', 'recorded', 'call recording', 'एआई', 'ए आई', 'सहायक', 'सहायकों', 'रिकॉर्ड', 'इंसान',
      'रोबोट', 'ఏఐ', 'ఏ\u200cఐ', 'సహాయకుడితో', 'రికార్డ్', 'మనిషి', 'రోబోట్']) expect(code(word), word).toBe('word_protected word');
    // The opening itself, word by word: whatever names what the caller speaks with, or that the call is recorded, is refused.
    const refused = VOICE_LANGUAGES.flatMap((language) => Object.values(voiceNotice(language, null)).flatMap((text) => text.replace(/[.।]/g, '').split(' ')).filter((word) => code(word) !== 'ok'));
    expect(refused).toEqual(['एआई', 'सहायक', 'रिकॉर्ड', 'AI', 'assistant', 'recorded', 'ఏఐ', 'సహాయకుడితో', 'రికార్డ్']);
  });
  it('refuses 112, the emergency number, in the digits of any script', () => {
    for (const word of ['Call 112', 'Dial112', '११२ पर कॉल', 'కాల్ ౧౧౨', 'Call １１２', 'Call ١١٢', 'Call ১১২', '1१౨ help', '1\u200d12 a']) expect(code(word, { 'en-IN': 'Call us' }), word).toBe('word_protected word');
    for (const word of ['Shop 121', 'Gate 11 2', '२११ नगर', 'Bodhinox 360']) expect(code(word), word).toBe('ok');
  });
  it('takes ordinary names that only look like them', () => {
    for (const word of ['Aishwarya', 'Sai Traders', 'Chennai', 'Humana', 'Assist Plus', 'आइसक्रीम', 'सहारा', 'సహారా', 'మణి', 'ఐశ్వర్య']) expect(code(word), word).toBe('ok');
  });
});

describe('a list', () => {
  it('names the place of a double, also with other case, joiners, nukta or width', () => {
    for (const [one, two] of [['Asha', 'ASHA'], ['ज़ाकिर', 'जाकिर'], ['క్షేత్ర\u200cపాల్', 'క్షేత్రపాల్'], ['Asha', 'Ａsha'], ['Shop 24', 'Shop २४']])
      expect(checkWords([{ word: 'Ravi', say: {} }, { word: one, say: {} }, { word: two, say: {} }]).problems).toEqual([{ code: 'word_double', index: 2, field: 'word' }]);
  });
  it('for a call drops one bad entry alone and an unreadable value whole, and never throws', () => {
    const good = { word: 'Asha', say: { 'hi-IN': 'आशा' } };
    expect(storedWords([null, 'x', { word: 'AI', say: {} }, { word: 'Ravi', say: { 'hi-IN': '5' } }, [], good, { word: 'Mira' }, { word: 'Tara', say: { 'ta-IN': 'தாரா' } }]))
      .toEqual([good, { word: 'Mira', say: {} }, { word: 'Tara', say: {} }]);
    for (const value of [null, undefined, 'x', 7, {}, { length: 2 }]) expect(storedWords(value)).toEqual([]);
  });
  it('is at most 30 names, which always fit the 32 KB of the column', () => {
    const words = storedWords(Array.from({ length: 40 }, (_, i) => ({ word: `${'\u{1D54F}'.repeat(38)}${i + 10}`, say: Object.fromEntries(VOICE_LANGUAGES.map((l) => [l, '\u{1D54F}'.repeat(60)])) })));
    expect(words).toHaveLength(VOICE_WORDS_MAX);
    expect(Buffer.byteLength(JSON.stringify(words, null, 1), 'utf8')).toBeLessThan(32 * 1024);
  });
});
