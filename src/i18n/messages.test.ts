import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';

import enMessages from '../../messages/en.json';
import { coverage, HI_KEEP_ENGLISH, keysUnder, leaves, PART1_HI } from '@/lib/i18n/coverage';
import { mergeMessages } from '@/lib/i18n/fallback';
import { nextIntlParses, rawSignature, tryIcuSignature } from '@/lib/i18n/icu-signature';
import { APP_LOCALES, DAILY_INDIC, FULL_INDIC } from '@/lib/i18n/locales';
import { checkTranslation, isSentence } from '@/lib/i18n/script-check';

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
//                            on the daily screens, and on the whole catalogue
//                            for FULL_INDIC (the eight of i18n:fill)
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

// The eight files that scripts/i18n-fill.ts writes. A pull request that adds English keys leaves them alone (the catch-up
// after each wave fills them), so these are floors too; `i18n:coverage -- <locale> --check` is the exact check.
describe('the eight Indian languages of i18n:fill', () => {
  const en = loadCatalogue(SOURCE_LOCALE);
  const source = loadLeaves(SOURCE_LOCALE);
  const hindi = loadLeaves('hi');
  const share = (locale: string, prefixes: readonly string[]) => {
    const parts = coverage(en, loadCatalogue(locale), prefixes, HI_KEEP_ENGLISH);
    return parts.reduce((n, part) => n + part.done, 0) / parts.reduce((n, part) => n + part.total, 0);
  };

  it.each(FULL_INDIC)('%s.json covers at least 90%% of the catalogue outside HI_KEEP_ENGLISH', (locale) => {
    expect(share(locale, Object.keys(en))).toBeGreaterThanOrEqual(0.9);
  });

  it.each([...FULL_INDIC, ...DAILY_INDIC])('%s.json covers at least 95%% of the daily screens', (locale) => {
    expect(share(locale, PART1_HI)).toBeGreaterThanOrEqual(0.95);
  });

  describe.each([...FULL_INDIC, ...DAILY_INDIC])('%s.json', (locale) => {
    it('leaves text that is sent to customers or saved alone', () => {
      expect(keysUnder(loadCatalogue(locale), HI_KEEP_ENGLISH)).toEqual([]);
    });

    it('passes every check of the pipeline, and keeps no English sentence', () => {
      const bad: string[] = [];
      for (const [key, text] of loadLeaves(locale)) {
        const english = source.get(key);
        if (english === undefined) continue; // reported by the orphan test
        // The English itself is kept for a name or a code, never for a sentence (unless Hindi keeps the same one).
        const reasons = text !== english ? checkTranslation(locale, english, text)
          : isSentence(english) && hindi.get(key) !== english ? ['english-sentence'] : [];
        if (reasons.length) bad.push(`${key}: ${reasons.join(' ')}`);
      }
      expect(bad, 'after an edit to en.json, run: npm run i18n:fill -- prune').toEqual([]);
    }, 60_000); // 21,000 texts take about 4 seconds, and more on a busy machine

    // smsConsentTimes (src/lib/contacts/import.ts) reads only the English words, so a translated "no" would lose an opt-out.
    it('names the words the contact import accepts for SMS consent', () => {
      const key = 'Contacts.redesign.importMap.targets.smsConsent';
      expect(loadLeaves(locale).get(key) ?? source.get(key)).toContain('yes / no');
    });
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
      && isSentence(value));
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

it('ko uses the particles that follow a final consonant after 고객', () => {
  const wrong = [...leaves(loadCatalogue('ko'))].map((leaf) => JSON.stringify(leaf)).filter((text) => /고객(로|를|가|는|와)(?![가-힣])/.test(text));
  expect(wrong).toEqual([]);
});
