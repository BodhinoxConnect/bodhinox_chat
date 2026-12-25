import { describe, expect, it } from 'vitest';

import { checkTranslation, hasWord, maxLength, type IndicLocale } from './script-check';

describe('checkTranslation accepts', () => {
  it.each<[IndicLocale, string, string]>([
    ['te', 'Save', 'సేవ్ చేయండి'],
    ['ta', 'Contacts', 'தொடர்புகள்'],
    ['kn', 'Save', 'ಉಳಿಸಿ'],
    ['ml', 'Inbox', 'ഇൻബോക്സ്'],
    ['mr', 'Save changes to {name}', '{name} मधील बदल सेव्ह करा'],
    ['bn', 'Saved.', 'সেভ হয়েছে।'],
    ['gu', 'Save', 'સાચવો'],
    ['pa', 'Saved.', 'ਸੇਵ ਹੋ ਗਿਆ।'],
    ['te', '{count, plural, one {# chat} other {# chats}} on WhatsApp', 'WhatsAppలో {count, plural, one {# చాట్} other {# చాట్‌లు}}'],
    ['te', 'Enter a link that starts with https://.', 'https:// తో మొదలయ్యే లింక్ ఇవ్వండి.'],
    ['te', 'See https://wa.me/123 or mail a@b.in', 'https://wa.me/123 చూడండి లేదా a@b.in కు మెయిల్ చేయండి'],
    ['te', 'Sample value for {{1}}', '{{1}} కోసం నమూనా విలువ'],
    ['te', 'Zoom in', 'జూమ్ చేయండి'],
    ['ta', 'Telugu (తెలుగు)', 'தெலுங்கு (తెలుగు)'],
    ['te', 'WhatsApp API', 'WhatsApp API'],
    ['te', 'Revenue', 'ఆ'],
    ['te', 'Delete "{name}"?', '"{name}" తొలగించాలా?'],
    ['te', 'Folder C:\\Users', 'C:\\Users ఫోల్డర్'],
  ])('%s %s', (code, en, text) => expect(checkTranslation(code, en, text)).toEqual([]));
});

describe('checkTranslation refuses', () => {
  it.each<[string, string, string, string]>([
    ['empty', 'Save', ' ', 'nothing'],
    ['edge-spaces', 'Save ', 'సేవ్', 'a lost trailing space'],
    ['line-breaks', 'Save\nnow', 'సేవ్ ఇప్పుడు', 'a lost line break'],
    ['placeholders', 'Hi {name}, welcome', 'స్వాగతం, నమస్కారం', 'a dropped placeholder'],
    ['placeholders', 'Hi {name}, welcome', '{పేరు} {name2} స్వాగతం'.replace('{పేరు} ', ''), 'a renamed placeholder'],
    ['placeholders', 'Hi <b>there</b>', 'నమస్కారం అండి', 'a dropped tag'],
    ['placeholders', 'Sample value for {{1}}', '{{2}} కోసం నమూనా విలువ', 'another template token'],
    ['must-stay-raw', 'Sample value for {{1}}', 'ఒకటి కోసం నమూనా విలువ', 'a raw text that became a message'],
    ['not-parsable', 'Hi {name}, welcome', '{name స్వాగతం', 'a broken brace'],
    ['branches', '{n, plural, one {# chat} other {# chats}}', '{n, plural, other {# చాట్‌లు}}', 'a lost plural branch'],
    ['links', 'Read the help page first', 'https://evil.example/x సహాయ పేజీ చదవండి', 'an added link'],
    ['links', 'Read the help page first', 'evil.com సహాయ పేజీ చదవండి', 'an added bare domain'],
    ['links', 'Mail a@b.in', 'c@d.in కు మెయిల్', 'another address'],
    ['tags', 'Copy <strong class="a">this</strong>', '<strong onclick="x()">ఇది</strong> కాపీ', 'changed tag attributes'],
    ['latin-terms', 'Open WhatsApp', 'వాట్సాప్ తెరవండి', 'a transliterated brand'],
    ['no-native-letter', 'Save', 'Save', 'the English again'],
    ['other-script', 'Save', 'సేవ్ சேமி', 'Tamil in Telugu'],
    ['other-script', 'Save', 'సేవ్ 保存', 'Chinese in Telugu'],
    ['native-digits', '24 hours', '౨౪ గంటలు', 'native digits'],
    ['escapes', 'Delete "{name}"?', '\\"{name}\\" తొలగించాలా?', 'quotes escaped twice'],
    ['too-short', 'This contact has no messages yet', 'లేదు', 'a cut text'],
    ['too-long', 'Save', 'దయచేసి ఈ మార్పులను ఇప్పుడే సేవ్ చేయండి', 'an over-long label'],
  ])('%s: %s -> %s (%s)', (reason, en, text) => expect(checkTranslation('te', en, text)).toContain(reason));
});

it('knows when there is nothing to translate', () => {
  for (const en of ['{count}', 'WhatsApp API', '{{1}}', 'https://example.com/a', '24', '{n, plural, one {#} other {#}}']) expect(hasWord(en), en).toBe(false);
  for (const en of ['Save', '{n, plural, one {# chat} other {# chats}}', 'WhatsApp number']) expect(hasWord(en), en).toBe(true);
});

it('gives short labels less room', () => {
  expect(maxLength('Save')).toBe(18);
  expect(maxLength('x'.repeat(30))).toBe(120);
});
