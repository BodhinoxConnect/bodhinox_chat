import { describe, expect, it } from 'vitest';
import { parseWhatsAppText as parse, type TextPart } from './text-format';

const t = (text: string): TextPart => ({ type: 'text', text });
const b = (...children: TextPart[]): TextPart => ({ type: 'bold', children });
const i = (...children: TextPart[]): TextPart => ({ type: 'italic', children });
const s = (...children: TextPart[]): TextPart => ({ type: 'strike', children });
const code = (text: string): TextPart => ({ type: 'code', text });
const block = (text: string): TextPart => ({ type: 'codeblock', text });

describe('parseWhatsAppText', () => {
  it.each<[string, TextPart[]]>([
    ['', []],
    ['plain <b>text</b>', [t('plain <b>text</b>')]],
    ['*Sale* today', [b(t('Sale')), t(' today')]],
    ['_a_ ~b~ `c` ```d```', [i(t('a')), t(' '), s(t('b')), t(' '), code('c'), t(' '), block('d')]],
    ['(*yes*), *no*!', [t('('), b(t('yes')), t('), '), b(t('no')), t('!')]],
    ['*two words* and *more*', [b(t('two words')), t(' and '), b(t('more'))]],
    // nesting, and crossed marks
    ['*a _b_ c*', [b(t('a '), i(t('b')), t(' c'))]],
    ['*_~x~_*', [b(i(s(t('x'))))]],
    ['*a _b* c_', [b(t('a _b')), t(' c_')]],
    // word boundaries, in every script
    ['snake_case_name 2*3*4 a~b~', [t('snake_case_name 2*3*4 a~b~')]],
    ['नमस्ते*जी* *जी*', [t('नमस्ते*जी* '), b(t('जी'))]],
    ['*🎉 offer 🎉*', [b(t('🎉 offer 🎉'))]],
    ['𝒜*x*', [t('𝒜*x*')]],
    // unclosed, spaced, empty and doubled marks
    ['*open', [t('*open')]],
    ['* a* *b *', [t('* a* *b *')]],
    ['** ** *** ____', [t('** ** *** ____')]],
    ['*a _b*', [b(t('a _b'))]],
    ['`open', [t('`open')]],
    ['```open *x*', [t('```open '), b(t('x'))]],
    // one line only, except a code block
    ['*a\nb*', [t('*a\nb*')]],
    ['*a*\n_b_', [b(t('a')), t('\n'), i(t('b'))]],
    ['```\nx *1*\ny```', [block('x *1*\ny')]],
    ['`*a*`', [code('*a*')]],
    ['*see `x*y` now*', [b(t('see '), code('x*y'), t(' now'))]],
    // links and mentions keep their marks
    ['https://x.in/_a_/b_c_?q=*1*', [t('https://x.in/_a_/b_c_?q=*1*')]],
    ['*https://x.in/a*', [b(t('https://x.in/a'))]],
    ['_hi @asha_k_', [i(t('hi @asha_k'))]],
    ['hi @_asha_ *ok*', [t('hi @_asha_ '), b(t('ok'))]],
  ])('%j', (text, parts) => {
    expect(parse(text)).toEqual(parts);
  });

  it('is linear on very long and hostile text', () => {
    const size = 400_000;
    for (const unit of ['*', '_*~', '*a ', '*a* ', '`', '```', '```a', '` ', '@_', '@a.', 'www.*', 'https://*_', '*a _b ~c ', ' *_~x~_*', '\n*', 'a*'])
      for (const text of [unit.repeat(size / unit.length), `*${unit.repeat(size / unit.length)}`]) {
        const started = performance.now();
        parse(text);
        expect(performance.now() - started, unit).toBeLessThan(3_000);
      }
  });
});
