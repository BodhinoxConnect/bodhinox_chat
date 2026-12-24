import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';

import enMessages from '../../messages/en.json';
import { coverage, HI_KEEP_ENGLISH, keysUnder, leaves, PART1_HI } from '@/lib/i18n/coverage';
import { mergeMessages } from '@/lib/i18n/fallback';
import { APP_LOCALES } from '@/lib/i18n/locales';

// Locale dictionaries are hand-maintained. English is the source of
// truth. The core languages are loaded as they are (src/i18n/request.ts
// merges English into the extra ones only), so a key that lands in en.json
// and not in es, ko or pt renders as a raw keypath for users on that locale.
// This guards the parity. Three groups:
//   core (es, ko, pt)        every English key, strictly
//   complete extra (hi)      every English key outside HI_KEEP_ENGLISH, and none
//                            inside it: a pull request that adds an English key
//                            adds its Hindi text too
//   partial extra (the rest) may miss keys, which show in English; only a floor
//                            on the daily screens
// No language may add a key or change the placeholders.

const MESSAGES_DIR = join(process.cwd(), 'messages');
const SOURCE_LOCALE = 'en';
const TRANSLATED_LOCALES = ['ko', 'pt', 'es'];
/** Extra languages that are complete: they fail on a missing key as the core ones do, except for text that stays in English. */
const STRICT_EXTRA_LOCALES = ['hi'];
const PARTIAL_LOCALES = readdirSync(MESSAGES_DIR)
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.slice(0, -'.json'.length))
  .filter((locale) => !(APP_LOCALES as readonly string[]).includes(locale));

type Catalogue = Record<string, unknown>;

function loadCatalogue(locale: string): Catalogue {
  return JSON.parse(readFileSync(join(MESSAGES_DIR, `${locale}.json`), 'utf8'));
}

function loadLeaves(locale: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (node: unknown, path: string) => {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      for (const [k, v] of Object.entries(node)) {
        walk(v, path ? `${path}.${k}` : k);
      }
      return;
    }
    out.set(path, typeof node === 'string' ? node : String(node));
  };
  walk(loadCatalogue(locale), '');
  return out;
}

function missingOutsideKeepEnglish(en: Catalogue, translated: Catalogue): string[] {
  return coverage(en, translated, Object.keys(en), HI_KEEP_ENGLISH).flatMap((part) => part.missing);
}

function loadKeys(locale: string): Set<string> {
  return new Set(loadLeaves(locale).keys());
}

// ---------------------------------------------------------------------------
// Placeholder signature
//
// A translation that keeps every key but renames `{count}` to `{contagem}`,
// drops a `<strong>` tag, or loses the `other` plural branch passes the key
// parity check and still breaks at runtime (MISSING_VALUE / INVALID_MESSAGE,
// which next-intl reports to onError and then renders the keypath). The
// signature below is what must be identical between en and a translation:
//
//   args  — every ICU argument name the call site must supply (`count`,
//           `date`, …). Only the name: plural/select categories are
//           language-specific (ko has no plural and renders `{count}` alone,
//           a Slavic locale would add `few`/`many`), and a number/date style
//           is a presentation choice — neither changes the values contract.
//   tags  — every rich-text tag name, e.g. `strong`, `link`
//
// It is a deliberately small ICU MessageFormat tokenizer rather than a
// dependency: @formatjs/icu-messageformat-parser is only a transitive
// dependency of next-intl and is not declared in package.json. Its
// agreement with next-intl's own parser is asserted in a test below, so
// drift between the two would fail loudly instead of silently accepting.
// ---------------------------------------------------------------------------

type Signature = { args: string[]; tags: string[] };

class IcuParseError extends Error {}

function icuSignature(message: string): Signature {
  const args = new Set<string>();
  const tags = new Set<string>();
  let i = 0;
  const len = message.length;

  const fail = (why: string): never => {
    throw new IcuParseError(`${why} at offset ${i} in ${JSON.stringify(message)}`);
  };
  const peek = () => message[i];
  const skipWs = () => {
    while (i < len && /\s/.test(message[i])) i++;
  };
  const readIdent = () => {
    const m = /^[A-Za-z0-9_]+/.exec(message.slice(i));
    if (!m) return '';
    i += m[0].length;
    return m[0];
  };

  // Parses literal text and nested elements until an unmatched `}` (left
  // unconsumed) or end of input. `inPlural` makes `#` quotable, as in ICU.
  const parseMessage = (depth: number, inPlural: boolean) => {
    while (i < len) {
      const ch = peek();
      if (ch === "'") {
        const next = message[i + 1];
        if (next === "'") {
          i += 2;
          continue;
        }
        // An apostrophe only starts a quoted literal when it precedes a
        // syntax character; otherwise it's just an apostrophe (can't, it's).
        if (next === '{' || next === '}' || next === '<' || next === '>' || (inPlural && next === '#')) {
          i++;
          while (i < len) {
            if (peek() === "'") {
              if (message[i + 1] === "'") {
                i += 2;
                continue;
              }
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        i++;
        continue;
      }
      if (ch === '{') {
        i++;
        parseArgument(depth, inPlural);
        continue;
      }
      if (ch === '}') {
        if (depth === 0) fail('unmatched }');
        return;
      }
      if (ch === '<' && /[A-Za-z/]/.test(message[i + 1] ?? '')) {
        parseTag(depth, inPlural);
        continue;
      }
      i++;
    }
  };

  const parseArgument = (depth: number, inPlural: boolean) => {
    skipWs();
    const name = readIdent();
    if (!name) fail('expected argument name');
    skipWs();
    if (peek() === '}') {
      i++;
      args.add(name);
      return;
    }
    if (peek() !== ',') fail('expected , or } after argument name');
    i++;
    skipWs();
    const type = readIdent();
    if (!type) fail('expected argument type');
    skipWs();
    if (peek() === '}') {
      i++;
      args.add(name);
      return;
    }
    if (peek() !== ',') fail('expected , or } after argument type');
    i++;
    skipWs();

    if (type === 'plural' || type === 'selectordinal' || type === 'select') {
      if (message.startsWith('offset:', i)) {
        i += 'offset:'.length;
        skipWs();
        if (!readIdent()) fail('expected offset value');
        skipWs();
      }
      const options: string[] = [];
      while (i < len && peek() !== '}') {
        const m = /^[^\s{}]+/.exec(message.slice(i));
        if (!m) return fail('expected plural/select option selector');
        i += m[0].length;
        skipWs();
        if (peek() !== '{') fail('expected { after option selector');
        i++;
        parseMessage(depth + 1, inPlural || type !== 'select');
        if (peek() !== '}') fail('unterminated option');
        i++;
        skipWs();
        options.push(m[0]);
      }
      if (i >= len) fail('unterminated plural/select');
      i++;
      if (options.length === 0) fail('plural/select without options');
      args.add(name);
      return;
    }

    // number/date/time with a style or skeleton: opaque up to the closing brace.
    while (i < len && peek() !== '}') i++;
    if (i >= len) fail('unterminated argument style');
    i++;
    args.add(name);
  };

  const parseTag = (depth: number, inPlural: boolean) => {
    i++; // <
    if (peek() === '/') {
      // Closing tag: the opening tag already recorded the name.
      const end = message.indexOf('>', i);
      if (end === -1) fail('unterminated closing tag');
      i = end + 1;
      return;
    }
    const name = /^[A-Za-z][\w-]*/.exec(message.slice(i));
    if (!name) return fail('expected tag name');
    i += name[0].length;
    if (message.startsWith('/>', i)) {
      i += 2;
      tags.add(name[0]);
      return;
    }
    // next-intl / formatjs tags carry no attributes — `<strong class="x">`
    // is INVALID_TAG there too, and such strings go through t.raw().
    if (peek() !== '>') fail('tag attributes are not ICU');
    i++;
    tags.add(name[0]);
    parseMessage(depth, inPlural);
    // Children stop at an unmatched `}` (our caller's) or end of input;
    // the closing tag itself is consumed by the loop above when reached.
  };

  parseMessage(0, false);
  return { args: [...args].sort(), tags: [...tags].sort() };
}

function tryIcuSignature(message: string): Signature | null {
  try {
    return icuSignature(message);
  } catch (err) {
    if (err instanceof IcuParseError) return null;
    throw err;
  }
}

/** Signature for strings next-intl cannot parse (WhatsApp `{{1}}`, raw HTML). */
function rawSignature(message: string): Signature {
  const curly = [...message.matchAll(/\{\{\s*[^{}]*?\s*\}\}/g)].map((m) => m[0].replace(/\s+/g, ''));
  const html = [...message.matchAll(/<([A-Za-z][\w-]*)/g)].map((m) => m[1]);
  return { args: [...new Set(curly)].sort(), tags: [...new Set(html)].sort() };
}

/** Does next-intl's own parser accept this string? Mirrors icu-safety.test.ts. */
function nextIntlParses(message: string): boolean {
  let code = '';
  const t = createTranslator({
    locale: 'en',
    messages: { probe: message },
    onError: (err) => {
      code = err.code;
    },
  });
  t('probe' as never);
  return code !== 'INVALID_MESSAGE';
}

describe('message catalogue parity', () => {
  const source = loadKeys(SOURCE_LOCALE);

  it.each(TRANSLATED_LOCALES)('%s.json covers every en.json key', (locale) => {
    const translated = loadKeys(locale);
    const missing = [...source].filter((k) => !translated.has(k)).sort();
    expect(missing, `${locale}.json is missing these keys`).toEqual([]);
  });

  it.each([...TRANSLATED_LOCALES, ...PARTIAL_LOCALES])('%s.json has no orphaned keys', (locale) => {
    const translated = loadKeys(locale);
    const orphaned = [...translated].filter((k) => !source.has(k)).sort();
    expect(orphaned, `${locale}.json has keys absent from en.json`).toEqual([]);
  });

  it.each(PARTIAL_LOCALES)('%s.json holds non-empty strings only', (locale) => {
    const bad: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (node && typeof node === 'object' && !Array.isArray(node)) for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
      else if (typeof node !== 'string' || !node) bad.push(path);
    };
    walk(loadCatalogue(locale), locale);
    expect(bad).toEqual([]);
  });

  it.each(STRICT_EXTRA_LOCALES)('%s.json covers every en.json key outside HI_KEEP_ENGLISH', (locale) => {
    expect(PARTIAL_LOCALES).toContain(locale);
    expect(
      missingOutsideKeepEnglish(loadCatalogue(SOURCE_LOCALE), loadCatalogue(locale)),
      `${locale}.json is missing these keys: translate them, or add a text that customers receive to HI_KEEP_ENGLISH`,
    ).toEqual([]);
  });

  it('the strict rule reports a new English key, and not one that stays in English', () => {
    const en = { Inbox: { title: 'Inbox', added: 'New' }, AiHolding: { default: 'One moment' } };
    expect(missingOutsideKeepEnglish(en, { Inbox: { title: 'इनबॉक्स' } })).toEqual(['Inbox.added']);
    expect(missingOutsideKeepEnglish(en, { Inbox: { title: 'इनबॉक्स', added: 'नया' } })).toEqual([]);
  });

  // A floor, not 100%: batches that add English keys to these screens need not add the partial languages.
  // `npm run i18n:coverage -- <locale> --check` is the exact check.
  it.each(['de', 'fr', 'zh', 'ar'])('%s.json covers at least 95%% of the daily screens', (locale) => {
    expect(PARTIAL_LOCALES).toContain(locale);
    const parts = coverage(loadCatalogue(SOURCE_LOCALE), loadCatalogue(locale), PART1_HI);
    const sum = (key: 'done' | 'total') => parts.reduce((n, part) => n + part[key], 0);
    expect(sum('done') / sum('total')).toBeGreaterThanOrEqual(0.95);
  });
});

describe('message placeholder parity', () => {
  const sourceLeaves = loadLeaves(SOURCE_LOCALE);

  it('the signature tokenizer agrees with next-intl on which en strings are ICU', () => {
    // Guard the guard: if our tokenizer accepted something next-intl
    // rejects (or vice versa) the parity check below would be comparing
    // the wrong thing. Both must classify every en string identically.
    const disagreements = [...sourceLeaves]
      .filter(([, value]) => (tryIcuSignature(value) !== null) !== nextIntlParses(value))
      .map(([key, value]) => `${key}: ${value}`);
    expect(disagreements).toEqual([]);
    // …and there must be ICU strings with arguments at all, or the
    // check is vacuous.
    const withArgs = [...sourceLeaves.values()].filter((v) => (tryIcuSignature(v)?.args.length ?? 0) > 0);
    expect(withArgs.length).toBeGreaterThan(100);
  });

  it.each([...TRANSLATED_LOCALES, ...PARTIAL_LOCALES])(
    '%s.json keeps every {argument}, plural branch and <tag> of en.json',
    (locale) => {
      const translated = loadLeaves(locale);
      const mismatches: string[] = [];

      for (const [key, en] of sourceLeaves) {
        const tr = translated.get(key);
        if (tr === undefined) continue; // reported by the key-parity test

        const enSig = tryIcuSignature(en);
        if (enSig) {
          const trSig = tryIcuSignature(tr);
          if (!trSig) {
            mismatches.push(`${key}: translation is not valid ICU\n    en: ${en}\n    ${locale}: ${tr}`);
          } else if (JSON.stringify(trSig) !== JSON.stringify(enSig)) {
            mismatches.push(
              `${key}: placeholders differ\n    en: ${JSON.stringify(enSig)}\n    ${locale}: ${JSON.stringify(trSig)}`,
            );
          }
        } else {
          // en is ICU-hostile on purpose (read via t.raw()); the translation
          // must carry the same literal {{n}} tokens and raw tags, and must
          // stay hostile — a translation that suddenly parses would be
          // rendered differently by the same call site.
          const a = rawSignature(en);
          const b = rawSignature(tr);
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            mismatches.push(`${key}: raw placeholders differ\n    en: ${en}\n    ${locale}: ${tr}`);
          }
          if (nextIntlParses(tr)) {
            mismatches.push(`${key}: en is ICU-hostile but the ${locale} string parses as ICU\n    ${tr}`);
          }
        }
      }

      expect(mismatches, `${locale}.json placeholder mismatches`).toEqual([]);
    },
  );
});

describe('Arabic', () => {
  it('ar.json leaves text that is sent to customers or saved alone', () => {
    expect(keysUnder(loadCatalogue('ar'), HI_KEEP_ENGLISH)).toEqual([]);
  });
});

describe('Hindi and text that customers receive', () => {
  const en = loadCatalogue(SOURCE_LOCALE);
  const hi = loadCatalogue('hi');

  it('hi.json leaves text that is sent to customers or saved alone', () => {
    expect(keysUnder(hi, HI_KEEP_ENGLISH)).toEqual([]);
  });

  // An English copy in hi.json looks untranslated to a reviewer, who would then translate a text customers receive.
  it('hi.json holds no English sentence: it is translated, or left out through HI_KEEP_ENGLISH', () => {
    const allowed = ['AiStudio.editor.keywordsPlaceholder', 'WebchatWidget.poweredBy'];
    const source = leaves(en);
    const copies = [...leaves(hi)].filter(([key, value]) => typeof value === 'string' && value === source.get(key)
      && value.replace(/\{[^}]*\}/g, '').split(/\s+/).filter((word) => /[a-z]{2}/.test(word)).length > 3);
    expect(copies.map(([key]) => key).filter((key) => !allowed.includes(key))).toEqual([]);
  });

  it('a Hindi screen still hands customers the English defaults', () => {
    const merged = mergeMessages(en, hi) as typeof enMessages;
    const defaults = (m: typeof enMessages) => [
      m.Interactive.defaultListButton, m.Flows.editorState.defaultYes, m.Flows.editorState.defaultListButton,
      m.Flows.builder.appointment.noSlots, m.AiHolding.default, m.AgentSetup.business.types.healthcare,
      m.StarterAutomations, m.Flows.builder.appointment.staffAny, m.AiStudio.editor.sentence.name,
      m.Commerce.documents.print.taxInvoice, m.Commerce.documents.print.gstin, m.Commerce.documents.print.total,
      m.Commerce.storefrontLink.defaultMessage, m.Calls.permission.defaultBody, m.Calls.recording.settings.noticeDefault,
      m.Webchat.settings.form.consentDefault, m.ShopMarketing.orderEmail.subject, m.OrderNotices.dispatched,
      m.Validation.forms.defaults, m.Api.formsEndpoint, m.Inbox.sendPaymentLink.defaultMessage,
      m.SettingsRedesign.consentKeywords.suggestedOptOut, m.SettingsRedesign.consentKeywords.suggestedOptIn,
    ];
    expect(defaults(merged)).toEqual(defaults(enMessages));
    // The suggested agent name carries its own role word, so the translated role labels cannot reach it.
    expect(createTranslator({ locale: 'hi', messages: merged, namespace: 'AiStudio' })('editor.sentence.name', { role: 'sales' })).toBe('Sales assistant');
  });
});
